import { expect, it, vi } from "vitest";
import { nodeBackendAvailable } from "./backend-available";
import { createOfflineNodeCacophony } from "./node";
import { cacophony } from "./setupTests";

it("releases playing and paused synth voices and listeners on repeated cleanup", () => {
  const synth = cacophony.createOscillator({ frequency: 440, type: "sine" }, "stereo");
  const [first] = synth.play();
  const [second] = synth.play();
  second.pause();
  const changed = vi.fn();
  synth.on("volumeChange", changed);
  synth.cleanup();
  synth.cleanup();
  expect(synth.playbacks).toHaveLength(0);
  expect(first.source).toBeUndefined();
  expect(second.source).toBeUndefined();
  synth.volume = 0.5;
  expect(changed).not.toHaveBeenCalled();
});

it.skipIf(!nodeBackendAvailable)("renders silence after synth cleanup", async () => {
  const { cacophony: engine, context } = await createOfflineNodeCacophony({
    sampleRate: 48000,
    length: 60000,
    quiet: true,
  });
  const synth = engine.createOscillator({ frequency: 440, type: "sine" }, "stereo");
  try {
    const [voice] = synth.play();
    synth.cleanup();
    const audio = await context.startRendering();
    expect(audio.getChannelData(0).every((sample) => sample === 0)).toBe(true);
    expect(synth.isPlaying).toBe(false);
    expect(voice.state).toBe("stopped");
  } finally {
    synth.stop();
    engine.dispose();
  }
});
