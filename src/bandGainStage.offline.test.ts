import { describe, expect, it } from "vitest";
import { nodeBackendAvailable } from "./backend-available";
import { OCTAVE_BAND_CENTERS } from "./bandGains";
import { createOfflineNodeCacophony } from "./node";

const dbToGain = (db: number) => 10 ** (db / 20);

/** Render a sine through one voice with optional band gains; returns the steady-state samples. */
async function render(sampleRate: number, frequency: number, gains?: number[], reset = false) {
  const length = Math.round(sampleRate / 4);
  const { cacophony, context } = await createOfflineNodeCacophony({
    length,
    numberOfChannels: 1,
    sampleRate,
    quiet: true,
  });
  const buffer = context.createBuffer(1, length, sampleRate);
  const input = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) input[i] = 0.25 * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  const sound = await cacophony.createSound(buffer, "buffer", "stereo");
  const [voice] = sound.preplay();
  if (gains) voice.setBandGains(gains, 0);
  if (reset) voice.setBandGains(new Array(8).fill(1), 0);
  voice.play();
  const result = await context.startRendering();
  sound.cleanup();
  return result.getChannelData(0).slice(Math.round(sampleRate / 10));
}

function rms(samples: Float32Array): number {
  return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
}

const TARGETS_DB: Record<string, number[]> = {
  "air, moderate": [0, 0, 0, -0.5, -1, -3, -10.6, -36.5],
  "air, steep": [0, -0.1, -0.4, -0.9, -2, -6, -21, -73],
  "door, flat -25 dB": new Array(8).fill(-25),
  "flat -60 dB": new Array(8).fill(-60),
};

describe.skipIf(!nodeBackendAvailable)("band gains native rendering", () => {
  for (const sampleRate of [44_100, 48_000]) {
    for (const [name, targetDb] of Object.entries(TARGETS_DB)) {
      it(`renders ${name} within 1 dB at band centers above -30 dB at ${sampleRate} Hz`, async () => {
        const gains = targetDb.map(dbToGain);
        for (const [band, frequency] of OCTAVE_BAND_CENTERS.entries()) {
          const dry = rms(await render(sampleRate, frequency));
          const wet = rms(await render(sampleRate, frequency, gains));
          const measured = 20 * Math.log10(wet / dry);
          if (targetDb[band] > -30) {
            expect(Math.abs(measured - targetDb[band]), `${frequency} Hz`).toBeLessThanOrEqual(1);
          } else {
            expect(measured, `${frequency} Hz`).toBeLessThanOrEqual(-30);
          }
        }
      });
    }
  }

  it.each([
    32_000, 44_100, 48_000, 96_000,
  ])("is transparent after returning to all ones at %i Hz", async (sampleRate) => {
    const gains = TARGETS_DB["air, steep"].map(dbToGain);
    for (const frequency of [200, 4_000, sampleRate * 0.45]) {
      const dry = await render(sampleRate, frequency);
      const reset = await render(sampleRate, frequency, gains, true);
      expect(Math.max(...reset.map((value, i) => Math.abs(value - dry[i]!)))).toBeLessThan(1e-6);
    }
  });
});
