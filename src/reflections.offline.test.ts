import { describe, expect, it } from "vitest";
import { nodeBackendAvailable } from "./backend-available";
import { OCTAVE_BAND_CENTERS } from "./bandGains";
import { createOfflineNodeCacophony } from "./node";
import type { ReflectionImage } from "./reflections";

const SAMPLE_RATE = 48_000;
const ONES = new Array(8).fill(1);
const ZEROS = new Array(8).fill(0);

async function render(signal: (i: number) => number, setup?: (voice: import("./playback").Playback) => void) {
  const length = SAMPLE_RATE / 4;
  const { cacophony, context } = await createOfflineNodeCacophony({
    length,
    numberOfChannels: 2,
    sampleRate: SAMPLE_RATE,
    quiet: true,
  });
  const buffer = context.createBuffer(1, length, SAMPLE_RATE);
  const input = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) input[i] = signal(i);
  const sound = await cacophony.createSound(buffer, "buffer", "HRTF");
  const [voice] = sound.preplay();
  voice.threeDOptions = { panningModel: "equalpower" };
  voice.position = [0, 0, -1];
  setup?.(voice);
  voice.play();
  const result = await context.startRendering();
  sound.cleanup();
  return result.getChannelData(0);
}

function rms(samples: Float32Array): number {
  return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
}

describe.skipIf(!nodeBackendAvailable)("early reflections native rendering", () => {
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
});
