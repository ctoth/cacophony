import { describe, expect, it } from "vitest";
import { nodeBackendAvailable } from "./backend-available";
import { createOfflineNodeCacophony } from "./node";

describe.skipIf(!nodeBackendAvailable)("offline fade stops", () => {
  it("keeps an oscillator connected until its scheduled stop", async () => {
    const { cacophony, context } = await createOfflineNodeCacophony({ sampleRate: 48000, length: 24000, quiet: true });
    const synth = cacophony.createOscillator({ frequency: 440 }, "stereo");
    try {
      const [voice] = synth.play();
      const stopped = new Promise<void>((resolve) => voice.on("stop", () => resolve()));
      await synth.stopWithFade(250);
      const audio = await context.startRendering();
      const samples = new Float32Array(audio.length);
      audio.copyFromChannel(samples, 0);
      expect(samples.slice(0, 6000).some((v) => Math.abs(v) > 0.3)).toBe(true);
      expect(samples.slice(12000).every((v) => v === 0)).toBe(true);
      await stopped;
    } finally {
      synth.stop();
      cacophony.dispose();
    }
  });

  it.each(["voice", "sound"])("renders the entire ramp before stopping the %s", async (kind) => {
    const { cacophony, context } = await createOfflineNodeCacophony({ sampleRate: 48000, length: 60000, quiet: true });
    const buffer = context.createBuffer(1, 48000, 48000);
    buffer.copyToChannel(new Float32Array(48000).fill(0.5), 0);
    const sound = await cacophony.createSound(buffer, "buffer", "stereo");
    try {
      const [voice] = sound.play();
      const ended = new Promise<void>((resolve) => voice.on("stop", () => resolve()));
      await (kind === "voice" ? voice : sound).stopWithFade(250);
      const result = await context.startRendering();
      const samples = new Float32Array(result.length);
      result.copyFromChannel(samples, 0);
      expect(samples[0]).toBeCloseTo(Math.SQRT1_2 / 2, 5);
      expect(samples[6000]).toBeCloseTo(samples[0] / 2, 5);
      expect(samples[11999]).toBeGreaterThan(0);
      expect(samples.slice(12000).every((v) => v === 0)).toBe(true);
      await ended;
      expect(voice.state).toBe("stopped");
    } finally {
      sound.cleanup();
      cacophony.dispose();
    }
  });
});
