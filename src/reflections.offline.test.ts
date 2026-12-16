import { describe, expect, it } from "vitest";
import { nodeBackendAvailable } from "./backend-available";
import { OCTAVE_BAND_CENTERS } from "./bandGains";
import { createOfflineNodeCacophony } from "./node";
import type { ReflectionImage } from "./reflections";

const SAMPLE_RATE = 48_000;
const ONES = new Array(8).fill(1);
const ZEROS = new Array(8).fill(0);

// Own the samples across teardown and subsequent renders. The Node backend
// documents getChannelData() views as unreliable for this use.
async function renderLeft(context: Awaited<ReturnType<typeof createOfflineNodeCacophony>>["context"]) {
  const result = await context.startRendering();
  const samples = new Float32Array(result.length);
  result.copyFromChannel(samples, 0);
  return samples;
}

async function render(signal: (i: number) => number, setup?: (voice: import("./playback").Playback) => void) {
  const length = SAMPLE_RATE / 4;
  const { cacophony, context } = await createOfflineNodeCacophony({
    length,
    numberOfChannels: 2,
    sampleRate: SAMPLE_RATE,
    quiet: true,
  });
  const buffer = context.createBuffer(1, length, SAMPLE_RATE);
  const input = new Float32Array(length);
  for (let i = 0; i < length; i++) input[i] = signal(i);
  buffer.copyToChannel(input, 0);
  const sound = await cacophony.createSound(buffer, "buffer", "HRTF");
  const [voice] = sound.preplay();
  voice.threeDOptions = { panningModel: "equalpower" };
  voice.position = [0, 0, -1];
  setup?.(voice);
  voice.play();
  const samples = await renderLeft(context);
  sound.cleanup();
  return samples;
}

function rms(samples: Float32Array): number {
  return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
}

describe.skipIf(!nodeBackendAvailable)("early reflections native rendering", () => {
  it("keeps the delayed impulse and level when all eight wall bands are equal", async () => {
    const wall = Math.sqrt(0.7);
    const image: ReflectionImage = { position: [0, 0, -1], delay: 0.01, gain: 0.25, bandGains: ONES.map(() => wall) };
    const out = await render(
      (i) => (i === 0 ? 1 : 0),
      (voice) => {
        voice.setBandGains(new Array(8).fill(0.5), 0);
        voice.setReflections([image], 0);
      },
    );
    expect(Math.abs(out[0])).toBeGreaterThan(0.1);
    expect(out[SAMPLE_RATE / 100] / out[0]).toBeCloseTo((0.25 * wall) / 0.5, 5);
  });

  it("delays an image by its delay and scales it by its gain only, with no distance attenuation", async () => {
    const image: ReflectionImage = { position: [0, 0, -10], delay: 0.01, gain: 0.5, bandGains: ONES };
    const out = await render(
      (i) => (i === 0 ? 1 : 0),
      (voice) => voice.setReflections([image], 0),
    );
    const direct = out[0];
    const delayed = out[Math.round(0.01 * SAMPLE_RATE)];
    expect(Math.abs(direct)).toBeGreaterThan(0.1);
    expect(delayed / direct).toBeCloseTo(0.5, 3);
    const quiet = out.slice(1, Math.round(0.01 * SAMPLE_RATE) - 1);
    expect(Math.max(...quiet.map(Math.abs))).toBeLessThan(1e-6);
  });

  it("renders an image's band gains within 2 dB at band centers above -30 dB", async () => {
    const targetDb = [0, -1, -2, -3, -5, -8, -14, -36.5];
    const image: ReflectionImage = {
      position: [0, 0, -1],
      delay: 0,
      gain: 1,
      bandGains: targetDb.map((db) => 10 ** (db / 20)),
    };
    for (const [band, frequency] of OCTAVE_BAND_CENTERS.entries()) {
      const sine = (i: number) => 0.25 * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
      const dry = rms((await render(sine)).slice(SAMPLE_RATE / 10));
      // Silence the direct path through its band stage; the image taps before it.
      const wet = rms(
        (
          await render(sine, (voice) => {
            voice.setBandGains(ZEROS, 0);
            voice.setReflections([image], 0);
          })
        ).slice(SAMPLE_RATE / 10),
      );
      const measured = 20 * Math.log10(wet / dry);
      if (targetDb[band] > -30) expect(Math.abs(measured - targetDb[band]), `${frequency} Hz`).toBeLessThanOrEqual(2);
      else expect(measured, `${frequency} Hz`).toBeLessThanOrEqual(-30);
    }
  });

  it("feeds an aux send the direct path with volume applied and without the images", async () => {
    const delaySamples = Math.round(0.01 * SAMPLE_RATE);
    const image: ReflectionImage = { position: [0, 0, -1], delay: 0.01, gain: 0.5, bandGains: ONES };
    async function renderSend(viaSend: boolean) {
      const length = SAMPLE_RATE / 10;
      const { cacophony, context } = await createOfflineNodeCacophony({
        length,
        numberOfChannels: 2,
        sampleRate: SAMPLE_RATE,
        quiet: true,
      });
      const buffer = context.createBuffer(1, length, SAMPLE_RATE);
      buffer.copyToChannel(Float32Array.of(1), 0);
      const sound = await cacophony.createSound(buffer, "buffer", "HRTF");
      if (viaSend) {
        // Silence the primary route; only the send reaches the destination.
        const dry = cacophony.createBus();
        dry.disconnect(cacophony.master);
        sound.routeTo(dry);
        sound.routeTo(cacophony.createBus(), 1);
      }
      const [voice] = sound.preplay();
      voice.threeDOptions = { panningModel: "equalpower" };
      voice.position = [0, 0, -1];
      voice.volume = 0.5;
      voice.setReflections([image], 0);
      voice.play();
      const out = await renderLeft(context);
      sound.cleanup();
      return out;
    }
    const primary = await renderSend(false);
    const send = await renderSend(true);
    // The primary output carries the direct sound and the image, both at the voice volume.
    expect(Math.abs(primary[0]!)).toBeGreaterThan(0.1);
    expect(primary[delaySamples]! / primary[0]!).toBeCloseTo(0.5, 3);
    // The send carries the same direct sound and nothing at the image's delay.
    expect(send[0]!).toBeCloseTo(primary[0]!, 6);
    expect(Math.max(...send.slice(1).map(Math.abs))).toBeLessThan(1e-6);
  });
});
