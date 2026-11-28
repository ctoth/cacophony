import { describe, expect, it } from "vitest";
import { nodeBackendAvailable } from "./backend-available";
import { createOfflineNodeCacophony } from "./node";

describe.skipIf(!nodeBackendAvailable)("ramped playback rate native rendering", () => {
  it("advances the source by the integral of a linear rate ramp, matching currentTime", async () => {
    const sampleRate = 8_000;
    const length = sampleRate * 2;
    const { cacophony, context } = await createOfflineNodeCacophony({
      length,
      numberOfChannels: 1,
      sampleRate,
      quiet: true,
    });
    // Each sample holds its own source time in seconds (scaled), so the output reads the position.
    const buffer = context.createBuffer(1, sampleRate * 8, sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = i / sampleRate / 8;
    const sound = await cacophony.createSound(buffer, "buffer", "stereo");
    const [voice] = sound.preplay();
    voice.play();
    voice.setPlaybackRate(2, 1000);
    const out = (await context.startRendering()).getChannelData(0);
    // The stereo panner's centre gain for a mono input is cos(pi/4).
    const position = (t: number) => (out[Math.round(t * sampleRate)] / Math.SQRT1_2) * 8;
    // ∫0^t (1 + s) ds for t <= 1, then 1.5 + 2 (t - 1). Playback rate is k-rate
    // (one value per 128-frame quantum), so allow a quantum's worth of drift.
    expect(Math.abs(position(0.5) - 0.625)).toBeLessThan(0.02);
    expect(Math.abs(position(1) - 1.5)).toBeLessThan(0.02);
    expect(Math.abs(position(1.5) - 2.5)).toBeLessThan(0.02);
    sound.cleanup();
  });
});
