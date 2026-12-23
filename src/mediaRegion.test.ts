import { AudioBuffer } from "standardized-audio-context-mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Playback } from "./playback";
import { cacophony } from "./setupTests";

/** A media element whose cursor moves only when the test says so. */
function mediaElement(duration: number) {
  return {
    src: "",
    crossOrigin: null,
    preload: "auto",
    error: null,
    currentTime: 0,
    duration,
    loop: false,
    playbackRate: 1,
    onended: null as (() => void) | null,
    seekable: { length: 1, start: () => 0, end: () => duration },
    load: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === "loadedmetadata") queueMicrotask(listener);
    }),
    removeEventListener: vi.fn(),
  };
}

async function createVoice(duration = 60) {
  const element = mediaElement(duration);
  vi.mocked(global.Audio).mockImplementationOnce(function MockAudio() {
    return element as unknown as HTMLAudioElement;
  });
  const sound = await cacophony.createSound("https://example.com/song.mp3", "html");
  const [voice] = sound.preplay();
  const ended = vi.fn();
  voice.on("ended", ended);
  const start = async (options?: Parameters<Playback["play"]>[0]) => {
    voice.play(options);
    await vi.advanceTimersByTimeAsync(0);
  };
  /** Run the wall clock in small steps, with the cursor keeping up unless the stream is stalled. */
  const advance = async (seconds: number, { stalled = false } = {}) => {
    for (let i = 0; i < Math.round(seconds * 100); i++) {
      if (!stalled && voice.isPlaying) element.currentTime += 0.01 * element.playbackRate;
      await vi.advanceTimersByTimeAsync(10);
    }
  };
  return { element, voice, ended, start, advance };
}

const rampCount = (voice: Playback): number =>
  (voice._endGain?.gain.linearRampToValueAtTime as unknown as { callCount: number } | undefined)?.callCount ?? 0;

describe("media element end", () => {
  afterEach(() => vi.restoreAllMocks());

  it("fades before the end of the file and stops at it, not a fade later", async () => {
    const { element, voice, ended, start, advance } = await createVoice(10);
    await start({ fadeOut: 2000 });
    await advance(6.9);
    expect(rampCount(voice)).toBe(0);
    await advance(0.3);
    expect(rampCount(voice)).toBeGreaterThan(0);
    await advance(2.8);
    element.onended?.();
    expect(ended).toHaveBeenCalledOnce();
    expect(voice.isPlaying).toBe(false);
  });

  it("ends at the region end, once", async () => {
    const { voice, ended, start, advance } = await createVoice();
    voice.setMediaRegion(10, 15);
    voice.seek(10);
    await start();
    await advance(4.9);
    expect(voice.isPlaying).toBe(true);
    await advance(0.2);
    expect(ended).toHaveBeenCalledOnce();
    expect(voice.isPlaying).toBe(false);
    await advance(20);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("does not spend short repeats while the cursor is stalled", async () => {
    const { element, voice, ended, start, advance } = await createVoice();
    voice.setMediaRegion(0, 0.005);
    voice.loop(1);
    await start();
    await advance(0.1, { stalled: true });
    expect(element.play).toHaveBeenCalledOnce();
    expect(ended).not.toHaveBeenCalled();
    await advance(0.01);
    expect(element.play).toHaveBeenCalledTimes(2);
    await advance(0.01);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("keeps the final pass when a loopEnd listener reads the loop count", async () => {
    const { voice, ended, start, advance } = await createVoice();
    voice.setMediaRegion(0, 1);
    voice.loop(1);
    const counts: unknown[] = [];
    voice.origin.on("loopEnd", () => counts.push(voice.loop()));
    await start();
    await advance(1.1);
    expect(counts).toEqual([1]);
    expect(ended).not.toHaveBeenCalled();
    await advance(1);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("replaces a scheduled fade even when the file end stays the same", async () => {
    const { voice, start } = await createVoice(2);
    await start({ fadeOut: 1000 });
    expect(rampCount(voice)).toBe(1);
    voice.configureFadeOut(2000);
    expect(rampCount(voice)).toBe(2);
    voice.pause();
    expect(voice._mediaFadeEnd).toBeUndefined();
    await start();
    expect(rampCount(voice)).toBe(3);
    voice.stop();
    expect(voice._mediaFadeEnd).toBeUndefined();
  });

  it("plays a stalled stream through to its region end", async () => {
    const { voice, start, advance } = await createVoice();
    voice.setMediaRegion(0, 5);
    await start({ fadeOut: 1000 });
    await advance(30, { stalled: true });
    expect(voice.isPlaying).toBe(true);
    expect(rampCount(voice)).toBe(0);
    await advance(4.9);
    expect(voice.isPlaying).toBe(true);
    await advance(0.2);
    expect(voice.isPlaying).toBe(false);
  });

  it("repeats from the region start, fading only the last pass", async () => {
    const { element, voice, ended, start, advance } = await createVoice();
    voice.setMediaRegion(10, 14);
    voice.loop(1);
    voice.seek(12);
    await start({ fadeOut: 1000 });
    await advance(1.9);
    expect(rampCount(voice)).toBe(0);
    await advance(0.2);
    expect(voice.isPlaying).toBe(true);
    expect(element.currentTime).toBeLessThan(10.2);
    await advance(3);
    expect(rampCount(voice)).toBeGreaterThan(0);
    await advance(1);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("wraps forever without a native loop or a fade", async () => {
    const { element, voice, ended, start, advance } = await createVoice();
    voice.loop("infinite");
    voice.setMediaRegion(2, 4);
    expect(element.loop).toBe(false);
    voice.loop("infinite");
    expect(element.loop).toBe(false);
    await start({ fadeOut: 1000 });
    await advance(20);
    expect(voice.isPlaying).toBe(true);
    expect(element.currentTime).toBeLessThan(4.1);
    expect(rampCount(voice)).toBe(0);
    expect(ended).not.toHaveBeenCalled();
  });

  it("holds the end while paused", async () => {
    const { voice, ended, start, advance } = await createVoice();
    voice.setMediaRegion(0, 3);
    await start();
    await advance(2);
    voice.pause();
    await advance(10);
    expect(ended).not.toHaveBeenCalled();
    await start();
    await advance(0.9);
    expect(ended).not.toHaveBeenCalled();
    await advance(0.2);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("returns to full level when a seek moves the end away", async () => {
    const { voice, start, advance } = await createVoice();
    voice.setMediaRegion(0, 10);
    await start({ fadeOut: 2000 });
    await advance(9);
    expect(voice._mediaFadeEnd).toBeDefined();
    voice.seek(1);
    await advance(0.1);
    expect(voice._mediaFadeEnd).toBeUndefined();
    await advance(8.5);
    expect(voice._mediaFadeEnd).toBeDefined();
  });

  it("reaches the end sooner at a higher rate", async () => {
    const { voice, ended, start, advance } = await createVoice();
    voice.setMediaRegion(0, 10);
    await start();
    voice.playbackRate = 2;
    await advance(4.9);
    expect(ended).not.toHaveBeenCalled();
    await advance(0.2);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("leaves a live stream alone", async () => {
    const { voice, start, advance } = await createVoice(Number.POSITIVE_INFINITY);
    await start({ fadeOut: 1000 });
    await advance(30);
    expect(voice.isPlaying).toBe(true);
    expect(rampCount(voice)).toBe(0);
  });

  it("rejects bad bounds and decoded buffers", async () => {
    const { voice } = await createVoice();
    for (const [start, end] of [
      [-1, 2],
      [2, 2],
      [3, 2],
      [0, Number.POSITIVE_INFINITY],
    ])
      expect(() => voice.setMediaRegion(start, end)).toThrow(RangeError);
    const decoded = await cacophony.createSound(new AudioBuffer({ length: 100, sampleRate: 44100 }));
    expect(() => decoded.preplay()[0].setMediaRegion(0, 1)).toThrow("media element");
  });
});
