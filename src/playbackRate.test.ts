import { AudioBuffer } from "standardized-audio-context-mock";
import { describe, expect, it, vi } from "vitest";
import type { AudioBufferSourceNode } from "./context";
import { audioContextMock, cacophony } from "./setupTests";

async function prepare() {
  let now = 0;
  vi.spyOn(audioContextMock, "currentTime", "get").mockImplementation(() => now);
  const sound = await cacophony.createSound(
    new AudioBuffer({ length: 44_100 * 20, sampleRate: 44_100 }),
    "buffer",
    "stereo",
  );
  const [voice] = sound.preplay();
  return {
    sound,
    voice,
    at(t: number) {
      now = t;
    },
    source: () => voice.source as AudioBufferSourceNode,
  };
}

describe("ramped playback rate", () => {
  it("ramps the buffer source's rate linearly from its current value", async () => {
    const { sound, voice, at, source } = await prepare();
    voice.play();
    const set = vi.spyOn(source().playbackRate, "setValueAtTime");
    const ramp = vi.spyOn(source().playbackRate, "linearRampToValueAtTime");
    at(0.25);
    voice.setPlaybackRate(2, 1000);
    expect(set).toHaveBeenCalledWith(1, 0.25);
    expect(ramp).toHaveBeenCalledWith(2, 1.25);
    expect(voice.playbackRate).toBe(2);
    sound.cleanup();
  });

  it("integrates the rate over the ramp so the position stays exact", async () => {
    const { sound, voice, at } = await prepare();
    voice.play();
    voice.setPlaybackRate(2, 1000);
    at(0.5);
    // ∫0^0.5 (1 + t) dt
    expect(voice.currentTime).toBeCloseTo(0.625, 12);
    at(1);
    expect(voice.currentTime).toBeCloseTo(1.5, 12);
    at(2);
    expect(voice.currentTime).toBeCloseTo(3.5, 12);
    sound.cleanup();
  });

  it("re-anchors an interrupted ramp at the rate reached and keeps integrating", async () => {
    const { sound, voice, at, source } = await prepare();
    voice.play();
    voice.setPlaybackRate(2, 1000);
    at(0.5);
    const set = vi.spyOn(source().playbackRate, "setValueAtTime");
    const ramp = vi.spyOn(source().playbackRate, "linearRampToValueAtTime");
    voice.setPlaybackRate(1, 500);
    expect(set).toHaveBeenCalledWith(1.5, 0.5);
    expect(ramp).toHaveBeenCalledWith(1, 1);
    at(1);
    // 0.625 + ∫ from 1.5 down to 1 over 0.5 s
    expect(voice.currentTime).toBeCloseTo(1.25, 12);
    sound.cleanup();
  });

  it("commits the integrated position on pause and continues the remaining ramp on resume", async () => {
    const { sound, voice, at, source } = await prepare();
    voice.play();
    voice.setPlaybackRate(2, 1000);
    at(0.5);
    voice.pause();
    expect(voice.currentTime).toBeCloseTo(0.625, 12);
    at(0.6);
    const startSpy = vi.spyOn(audioContextMock, "createBufferSource");
    voice.play();
    const resumed = startSpy.mock.results[0]!.value as AudioBufferSourceNode;
    expect(source()).toBe(resumed);
    at(1);
    // Resumed at 0.6 with rate 1.6 rising to 2 at 1.0: 0.625 + 0.4 · 1.8
    expect(voice.currentTime).toBeCloseTo(0.625 + 0.72, 12);
    sound.cleanup();
  });

  it("keeps the setter immediate: playbackRate = r equals setPlaybackRate(r, 0)", async () => {
    const { sound, voice, at, source } = await prepare();
    voice.play();
    const ramp = vi.spyOn(source().playbackRate, "linearRampToValueAtTime");
    at(1);
    voice.playbackRate = 3;
    expect(ramp).not.toHaveBeenCalled();
    expect(source().playbackRate.value).toBe(3);
    at(2);
    expect(voice.currentTime).toBeCloseTo(1 + 3, 12);
    sound.cleanup();
  });

  it("rejects non-positive rates and invalid durations", async () => {
    const { sound, voice } = await prepare();
    for (const rate of [0, -1, Number.NaN]) expect(() => voice.setPlaybackRate(rate, 10)).toThrow(/greater than 0/);
    for (const duration of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => voice.setPlaybackRate(2, duration)).toThrow(RangeError);
    }
    expect(voice.playbackRate).toBe(1);
    sound.cleanup();
  });
});
