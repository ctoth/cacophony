import { AudioBuffer, type AudioBufferSourceNode } from "standardized-audio-context-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Playback } from "./playback";
import {
  audioContextMock,
  cacophony,
  expectNotReachable,
  expectPath,
  expectReachable,
  graphSnapshot,
} from "./setupTests";
import { Sound } from "./sound";

describe("Playback class", () => {
  let playback: Playback;
  let buffer: AudioBuffer;
  let source: AudioBufferSourceNode;
  let gainNode: GainNode;
  let destination: (typeof audioContextMock)["destination"];
  let sound: Sound;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    source = audioContextMock.createBufferSource();
    source.buffer = buffer;
    gainNode = audioContextMock.createGain();
    destination = audioContextMock.destination;
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);
    playback = new Playback(sound, source, gainNode);
    playback.outputNode.connect(destination);

    // Mock createBufferSource to return a new source each time
    vi.spyOn(audioContextMock, "createBufferSource").mockImplementation(() => {
      return {
        buffer: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn((when = 0, offset = 0) => {}),
        stop: vi.fn(),
        onended: null,
      };
    });
  });

  afterEach(() => {
    if (playback?.source) {
      playback.cleanup();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("bounds retained playbacks across repeated play/stop calls (#212)", () => {
    vi.mocked(audioContextMock.createBufferSource).mockRestore();
    for (let i = 0; i < 100; i++) {
      const [voice] = sound.play();
      voice.stop();
      expect(sound.playbacks).toHaveLength(1);
    }
  });

  it("reaps only stopped playbacks when preparing another voice (#212)", () => {
    vi.mocked(audioContextMock.createBufferSource).mockRestore();
    const [playing] = sound.play();
    const [paused] = sound.play();
    paused.pause();
    const [stopped] = sound.play();
    stopped.stop();
    const [unplayed] = sound.preplay();
    const [next] = sound.preplay();

    expect(sound.playbacks).toEqual([playing, paused, unplayed, next]);
    sound.cleanup();
  });

  it("replays a reaped playback and restores Sound controls without duplicates (#212)", () => {
    vi.mocked(audioContextMock.createBufferSource).mockRestore();
    const [voice] = sound.play();
    voice.stop();
    const [next] = sound.preplay();
    expect(sound.playbacks).toEqual([next]);

    voice.play();
    voice.play();
    expect(voice.isPlaying).toBe(true);
    expect(voice.currentTime).toBe(0);
    expect(sound.playbacks).toEqual([next, voice]);
    sound.volume = 0.25;
    expect(voice.volume).toBe(0.25);
    sound.stop();
    expect(voice.source).toBeUndefined();
    expect(next.source).toBeUndefined();
  });

  it("can play and stop", () => {
    playback.play();
    expect(playback.isPlaying).toBe(true);
    playback.stop();
    expect(playback.isPlaying).toBe(false);
  });

  it("schedules buffer starts at an absolute context time and pins elapsed time until then", () => {
    let currentTime = 2;
    vi.spyOn(audioContextMock, "currentTime", "get").mockImplementation(() => currentTime);
    playback.seek(0.25);

    playback.play({ at: 5 });
    const scheduledSource = playback.source as ReturnType<typeof audioContextMock.createBufferSource>;

    expect(scheduledSource.start).toHaveBeenCalledWith(5, 0.25);
    expect(playback.isPlaying).toBe(true);
    expect(playback.currentTime).toBe(0.25);

    currentTime = 4;
    playback.pause();
    expect(playback.currentTime).toBe(0.25);
  });

  it("preserves a future start anchor when playback rate changes before the start", () => {
    let currentTime = 2;
    vi.spyOn(audioContextMock, "currentTime", "get").mockImplementation(() => currentTime);
    playback.seek(0.25);
    playback.play({ at: 5 });

    currentTime = 3;
    playback.playbackRate = 2;

    currentTime = 5;
    expect(playback.currentTime).toBe(0.25);
    currentTime = 6;
    expect(playback.currentTime).toBe(2.25);
  });

  it("anchors elapsed time to now when the requested start is already in the past", () => {
    let currentTime = 5;
    vi.spyOn(audioContextMock, "currentTime", "get").mockImplementation(() => currentTime);

    playback.play({ at: 2 });
    expect(playback.currentTime).toBe(0);

    currentTime = 6;
    expect(playback.currentTime).toBe(1);
  });

  it("wires the source through its panner and gain node to the destination", () => {
    expectPath(source, [gainNode, playback.panner!, playback._directOutput, playback.outputNode], destination);
  });

  it("keeps the source wired after changing the pan type (#101)", () => {
    const oldPanner = playback.panner!;
    const filter = audioContextMock.createBiquadFilter();
    playback.addFilter(filter);

    playback.setPanType("stereo", audioContextMock);

    expectPath(source, [filter, gainNode, playback.panner!, playback._directOutput, playback.outputNode], destination);
    expectNotReachable(source, oldPanner);
    expect(graphSnapshot(oldPanner).edges).toEqual([]);
  });

  it("can pause and resume", () => {
    playback.play();
    playback.pause();
    expect(playback.isPlaying).toBe(false);
    playback.play();
    expect(playback.isPlaying).toBe(true);
  });

  it.each(["unplayed", "playing", "paused", "stopped"])("emits one seek after a buffer seek while %s", (state) => {
    if (state !== "unplayed") playback.play();
    if (state === "paused") playback.pause();
    if (state === "stopped") playback.stop();
    const seek = vi.fn(() => {
      expect(playback.currentTime).toBe(0.001);
      expect(playback.isPlaying).toBe(state === "playing");
    });
    playback.on("seek", seek);

    playback.seek(0.001);

    expect(seek).toHaveBeenCalledExactlyOnceWith(0.001);
  });

  it.each([-1, NaN, Infinity])("does not emit seek for invalid time %s", (time) => {
    const seek = vi.fn();
    playback.on("seek", seek);
    expect(() => playback.seek(time)).toThrow("Invalid time value for seek");
    expect(seek).not.toHaveBeenCalled();
  });

  it("does not emit seek when restarting the buffer source throws", () => {
    playback.play();
    const seek = vi.fn();
    playback.on("seek", seek);
    vi.mocked(audioContextMock.createBufferSource).mockImplementationOnce(() => {
      throw new Error("Source creation failed");
    });

    expect(() => playback.seek(0.001)).toThrow("Source creation failed");
    expect(seek).not.toHaveBeenCalled();
  });

  it("handles seeking correctly", () => {
    const seekTime = 5;
    playback.seek(seekTime);
    // We can't directly test the internal state, so we'll check if it's playing
    playback.play();
    expect(playback.isPlaying).toBe(true);
  });

  it("applies volume changes", () => {
    playback.volume = 0.5;
    expect(playback.volume).toBe(0.5);
  });

  it("applies playback rate changes", () => {
    playback.playbackRate = 1.5;
    expect(playback.playbackRate).toBe(1.5);
  });

  it("returns null for stereoPan when playback is not using stereo panning", () => {
    expect(playback.stereoPan).toBeNull();
  });

  it("throws when stereoPan is set outside the supported range", () => {
    playback.setPanType("stereo", audioContextMock);
    expect(() => {
      playback.stereoPan = 1.5;
    }).toThrow("Stereo pan must be between -1 and 1.");
  });

  it("handles cleanup correctly", () => {
    const disconnectSpy = vi.spyOn(playback.source!, "disconnect");
    playback.cleanup();
    expect(disconnectSpy).toHaveBeenCalled();
    expect(playback.source).toBeUndefined();
  });

  it("can stop playbacks directly", () => {
    playback.play();
    expect(playback.isPlaying).toBe(true);
    playback.stop();
    expect(playback.isPlaying).toBe(false);
  });

  it("handles repeated play calls gracefully", () => {
    playback.play(); // First call to play
    expect(playback.isPlaying).toBe(true);

    playback.play(); // Second call without stopping
    // Should still be playing without throwing errors or re-initializing inappropriately
    expect(playback.isPlaying).toBe(true);
  });

  it("stop right after play does not cause errors", () => {
    playback.play();
    expect(playback.isPlaying).toBe(true);
    playback.stop();
    expect(playback.isPlaying).toBe(false);
  });

  it("can play after seeking", () => {
    const seekTime = 2;
    playback.seek(seekTime);
    playback.play();
    expect(playback.isPlaying).toBe(true);
  });

  it("resumes from the correct position after seeking and pausing", () => {
    const initialSeekTime = 2;
    playback.seek(initialSeekTime);
    playback.play();

    // Simulate some time passing
    vi.advanceTimersByTime(1000);

    playback.pause();
    expect(playback.isPlaying).toBe(false);

    playback.play();
    expect(playback.isPlaying).toBe(true);
  });

  it("handles multiple seek operations correctly", () => {
    playback.seek(2);
    playback.seek(4);
    playback.play();
    expect(playback.isPlaying).toBe(true);
  });

  it("resumes from pause position instead of restarting", () => {
    const _startSpy = vi.spyOn(source, "start");

    // Mock the context's currentTime
    let mockCurrentTime = 0;
    vi.spyOn(audioContextMock, "currentTime", "get").mockImplementation(() => mockCurrentTime);

    playback.play();
    expect(playback.isPlaying).toBe(true);

    // Simulate some time passing
    mockCurrentTime = 2;

    playback.pause();
    expect(playback.isPlaying).toBe(false);

    // Clear previous calls to createBufferSource
    vi.mocked(audioContextMock.createBufferSource).mockClear();

    playback.play();
    expect(playback.isPlaying).toBe(true);

    // Check that createBufferSource was called when resuming
    expect(audioContextMock.createBufferSource).toHaveBeenCalledTimes(1);

    // Get the new source created when resuming
    const newSource = vi.mocked(audioContextMock.createBufferSource).mock.results[0].value;

    // Check that start was called on the new source
    expect(newSource.start).toHaveBeenCalledTimes(1);

    // The first argument to start should be 0, the second should be the offset
    expect(newSource.start).toHaveBeenCalledWith(0, expect.any(Number));
    expect(newSource.start.mock.calls[0][1]).toBeGreaterThan(0);
  });
});

describe("Playback cloning", () => {
  let originalPlayback: Playback;
  let buffer: AudioBuffer;
  let source: AudioBufferSourceNode;
  let gainNode: GainNode;
  let destination: (typeof audioContextMock)["destination"];
  let sound: Sound;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    source = audioContextMock.createBufferSource();
    source.buffer = buffer;
    gainNode = audioContextMock.createGain();
    destination = audioContextMock.destination;
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);
    originalPlayback = new Playback(sound, source, gainNode);
    originalPlayback.outputNode.connect(destination);

    originalPlayback.volume = 0.8;
    originalPlayback.playbackRate = 1.5;
    originalPlayback.loop(2);

    const filter = audioContextMock.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 1000;
    originalPlayback.addFilter(filter as unknown as BiquadFilterNode);
  });

  afterEach(() => {
    if (originalPlayback?.source) {
      originalPlayback.cleanup();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("creates a clone with the same properties", () => {
    const clone = originalPlayback.clone();

    expect(clone).not.toBe(originalPlayback);
    expect(clone.volume).toBe(originalPlayback.volume);
    expect(clone.playbackRate).toBe(originalPlayback.playbackRate);
    expect(clone.loopCount).toBe(originalPlayback.loopCount);
    expect(clone.panType).toBe(originalPlayback.panType);
  });

  it("copies fade configuration without sharing references", () => {
    void originalPlayback.fadeIn(500, "exponential", { perLoop: true });
    originalPlayback.configureFadeOut(750, "linear");

    const clone = originalPlayback.clone();

    expect(clone._fadeInConfig).toEqual(originalPlayback._fadeInConfig);
    expect(clone._fadeInConfig).not.toBe(originalPlayback._fadeInConfig);
    expect(clone._fadeOutConfig).toEqual(originalPlayback._fadeOutConfig);
    expect(clone._fadeOutConfig).not.toBe(originalPlayback._fadeOutConfig);
  });

  it("keeps a clone reachable from the destination (#100)", () => {
    const clone = originalPlayback.clone();

    expectReachable(clone.source!, destination);
  });

  it("starts a clone when the original playback is playing", () => {
    vi.spyOn(audioContextMock, "createBufferSource").mockImplementation(
      () =>
        ({
          buffer: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
          onended: null,
        }) as unknown as AudioBufferSourceNode,
    );
    originalPlayback.play();

    const clone = originalPlayback.clone();

    expect(clone.isPlaying).toBe(true);
    expect(clone.source).toBeDefined();
    expect(clone.source && "start" in clone.source ? clone.source.start : undefined).toHaveBeenCalledWith(0, 0);
  });

  it("registers a clone with its origin", () => {
    const clone = originalPlayback.clone();

    expect(sound.playbacks).toContain(clone);

    sound.stop();
    expect(clone.source).toBeUndefined();
  });

  it("creates a clone with independent properties", () => {
    const clone = originalPlayback.clone();

    clone.volume = 0.5;
    clone.playbackRate = 2.0;
    clone.loop(3);

    expect(clone.volume).not.toBe(originalPlayback.volume);
    expect(clone.playbackRate).not.toBe(originalPlayback.playbackRate);
    expect(clone.loopCount).not.toBe(originalPlayback.loopCount);
  });

  it("creates a clone with overridden properties", () => {
    const clone = originalPlayback.clone({ loopCount: 5, panType: "HRTF" });

    expect(clone.loopCount).toBe(5);
    expect(clone.panType).toBe("HRTF");
    expect(clone.volume).toBe(originalPlayback.volume);
    expect(clone.playbackRate).toBe(originalPlayback.playbackRate);
  });

  it("keeps a clone wired when overriding its pan type (#101)", () => {
    const clone = originalPlayback.clone({ panType: "stereo" });

    expectPath(
      clone.source!,
      [clone._filters[0]!, clone.gainNode!, clone.panner!, clone._directOutput, clone.outputNode],
      gainNode,
    );
    expectReachable(clone.source!, destination);
  });

  it("clones filters correctly", () => {
    const clone = originalPlayback.clone();

    expect(clone._filters.length).toBe(originalPlayback._filters.length);
    expect(clone._filters[0].type).toBe(originalPlayback._filters[0].type);
    expect(clone._filters[0].frequency.value).toBe(originalPlayback._filters[0].frequency.value);
  });

  it("creates independent filters for the clone", () => {
    const clone = originalPlayback.clone();

    const newFilter = audioContextMock.createBiquadFilter();
    newFilter.type = "highpass";
    newFilter.frequency.value = 2000;
    clone.addFilter(newFilter as unknown as BiquadFilterNode);

    expect(clone._filters.length).toBe(2);
    expect(originalPlayback._filters.length).toBe(1);
  });
});

describe("Playback cloning for media-element-backed playback", () => {
  let originalPlayback: Playback;
  let originalMediaElement: {
    cloneNode: ReturnType<typeof vi.fn>;
    load: ReturnType<typeof vi.fn>;
    play: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    onended: null | (() => void);
    loop: boolean;
    currentTime: number;
    duration: number;
    playbackRate: number;
    src: string;
  };
  let clonedMediaElement: {
    load: ReturnType<typeof vi.fn>;
    play: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    onended: null | (() => void);
    loop: boolean;
    currentTime: number;
    duration: number;
    playbackRate: number;
    src: string;
  };
  let gainNode: GainNode;
  let sound: Sound;
  let createMediaElementSourceSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clonedMediaElement = {
      load: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      onended: null,
      loop: false,
      currentTime: 0,
      duration: 10,
      playbackRate: 1,
      src: "test-url",
    };
    originalMediaElement = {
      cloneNode: vi.fn(() => clonedMediaElement),
      load: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      onended: null,
      loop: false,
      currentTime: 0,
      duration: 10,
      playbackRate: 1,
      src: "test-url",
    };

    // Mock createMediaElementSource to return a source wrapping whichever
    // element it was given. The first call (constructor) gets the original;
    // the second call (clone) MUST receive the cloned element, not the
    // already-bound original.
    createMediaElementSourceSpy = vi.fn((el: HTMLMediaElement) => ({
      mediaElement: el,
      connect: vi.fn(),
      disconnect: vi.fn(),
    }));
    (audioContextMock as any).createMediaElementSource = createMediaElementSourceSpy;

    const buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    gainNode = audioContextMock.createGain();
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);

    const mediaSource = createMediaElementSourceSpy(originalMediaElement as unknown as HTMLMediaElement);
    originalPlayback = new Playback(sound, mediaSource as any, gainNode);
    // Clear the constructor call so the assertions below only count clone()'s call.
    createMediaElementSourceSpy.mockClear();
  });

  afterEach(() => {
    if (originalPlayback?.source) {
      originalPlayback.cleanup();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("clones the media element rather than re-binding the original (Web Audio invariant)", () => {
    // Before fix: clone() called createMediaElementSource(originalMediaElement)
    // which throws InvalidStateError in real browsers because an HTMLMediaElement
    // can only be wired to a MediaElementAudioSourceNode once.
    const clone = originalPlayback.clone();

    // cloneNode(true) must have been called on the original element.
    expect(originalMediaElement.cloneNode).toHaveBeenCalledWith(true);

    // createMediaElementSource must have been called with the CLONED element,
    // not the original.
    expect(createMediaElementSourceSpy).toHaveBeenCalledTimes(1);
    expect(createMediaElementSourceSpy).toHaveBeenCalledWith(clonedMediaElement);

    // The clone's source must wrap the cloned element, leaving the original
    // playback's source bound to the original element.
    expect((clone.source as any).mediaElement).toBe(clonedMediaElement);
    expect((originalPlayback.source as any).mediaElement).toBe(originalMediaElement);
  });

  it("wires media-element playback filters before the panner", () => {
    const filter = audioContextMock.createBiquadFilter();
    originalPlayback.addFilter(filter);

    expectPath(originalPlayback.source!, [filter, gainNode, originalPlayback.panner!], originalPlayback._directOutput);
  });

  it("rejects scheduled starts for media-element playback", () => {
    expect(() => originalPlayback.play({ at: 1 })).toThrow("Scheduled playback is only supported for buffer sounds");
    expect(originalMediaElement.play).not.toHaveBeenCalled();
  });
});

describe("Playback cleanup functionality", () => {
  it.each([0, 60])("terminates a looping source scheduled at %s before disconnecting", (at) => {
    const buffer = new AudioBuffer({ length: 44100, sampleRate: 44100 });
    const sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
    const [voice] = sound.play({ at, loopCount: "infinite" });
    const source = voice.source as AudioBufferSourceNode;
    const order: string[] = [];
    const stop = vi.spyOn(source, "stop").mockImplementation(() => {
      expect(source.onended).toBeNull();
      order.push("stop");
    });
    vi.spyOn(source, "disconnect").mockImplementation(() => {
      order.push("disconnect");
    });

    voice.cleanup();
    voice.cleanup();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(order.slice(0, 2)).toEqual(["stop", "disconnect"]);
    expect(() => voice.play()).toThrow("cleaned up");
    sound.cleanup();
  });

  it.each([
    "unplayed",
    "paused",
    "stopped",
  ] as const)("cleans a %s voice without stopping its source again", (state) => {
    const buffer = new AudioBuffer({ length: 44100, sampleRate: 44100 });
    const sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
    const [voice] = sound.preplay();
    if (state !== "unplayed") {
      voice.play();
      if (state === "paused") voice.pause();
      else voice.stop();
    }
    const stop = vi.spyOn(voice.source as AudioBufferSourceNode, "stop");

    voice.cleanup();

    expect(stop).not.toHaveBeenCalled();
    expect(voice.source).toBeUndefined();
    sound.cleanup();
  });

  it("preserves sibling voices and the Sound buffer for future playback", () => {
    const buffer = new AudioBuffer({ length: 44100, sampleRate: 44100 });
    const sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
    const [first] = sound.play();
    const [sibling] = sound.play();
    const siblingStop = vi.spyOn(sibling.source as AudioBufferSourceNode, "stop");

    first.cleanup();

    expect(siblingStop).not.toHaveBeenCalled();
    expect(sibling.isPlaying).toBe(true);
    const [next] = sound.play();
    expect((next.source as AudioBufferSourceNode).buffer).toBe(buffer);
    expect(next.isPlaying).toBe(true);
    sound.cleanup();
  });

  let playback: Playback;
  let buffer: AudioBuffer;
  let source: AudioBufferSourceNode;
  let gainNode: GainNode;
  let sound: Sound;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    source = audioContextMock.createBufferSource();
    source.buffer = buffer;
    gainNode = audioContextMock.createGain();
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);
    playback = new Playback(sound, source, gainNode);
  });

  it("disconnects all nodes when cleaned up", () => {
    const sourceSpy = vi.spyOn(source, "disconnect");
    const gainSpy = vi.spyOn(gainNode, "disconnect");

    // Create a properly mocked filter with AudioParams
    const filter = audioContextMock.createBiquadFilter();
    const filterSpy = vi.spyOn(filter, "disconnect");
    vi.spyOn(audioContextMock, "createBiquadFilter").mockReturnValue({
      ...filter,
      disconnect: filterSpy,
      frequency: { value: 350 },
      Q: { value: 1 },
      gain: { value: 0 },
      type: "lowpass",
    });

    playback.addFilter(filter as unknown as BiquadFilterNode);
    playback.cleanup();

    expect(sourceSpy).toHaveBeenCalled();
    expect(gainSpy).toHaveBeenCalled();
    expect(filterSpy).toHaveBeenCalled();
  });

  it("removes all event listeners when cleaned up", () => {
    const removeAllListenersSpy = vi.spyOn(playback.eventEmitter, "removeAllListeners");

    playback.cleanup();

    expect(removeAllListenersSpy).toHaveBeenCalled();
  });

  it("clears internal references when cleaned up", () => {
    playback.cleanup();

    expect(playback.source).toBeUndefined();
    expect(playback.gainNode).toBeUndefined();
    expect(playback._filters).toHaveLength(0);
  });

  it("can be cleaned up multiple times without error", () => {
    playback.cleanup();
    expect(() => playback.cleanup()).not.toThrow();
  });

  it("maintains cleaned up state after multiple operations", () => {
    playback.cleanup();

    // Try cleaning up again
    playback.cleanup();

    // Verify state remains cleaned up
    expect(playback.source).toBeUndefined();
    expect(playback.gainNode).toBeUndefined();
    expect(playback._filters).toHaveLength(0);
  });
});

describe("Playback filters chain", () => {
  let playback: Playback;
  let buffer: AudioBuffer;
  let source: AudioBufferSourceNode;
  let gainNode: GainNode;
  let destination: (typeof audioContextMock)["destination"];
  let sound: Sound;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    source = audioContextMock.createBufferSource();
    source.buffer = buffer;
    gainNode = audioContextMock.createGain();
    destination = audioContextMock.destination;
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);
    playback = new Playback(sound, source, gainNode);
    playback.outputNode.connect(destination);
  });

  afterEach(() => {
    if (playback?.source) {
      playback.cleanup();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("connects multiple filters in order", () => {
    const filter1 = audioContextMock.createBiquadFilter();
    const filter2 = audioContextMock.createBiquadFilter();

    playback.addFilter(filter1);
    playback.addFilter(filter2);

    expect(playback._filters.length).toBe(2);
    expect(playback._filters[0].type).toBe(filter1.type);
    expect(playback._filters[1].type).toBe(filter2.type);
    expectPath(
      source,
      [filter1, filter2, gainNode, playback.panner!, playback._directOutput, playback.outputNode],
      destination,
    );
  });

  it("inherits reorder, bypass, and parameter automation from the effect chain", () => {
    const filter1 = audioContextMock.createBiquadFilter();
    const filter2 = audioContextMock.createBiquadFilter();
    playback.addFilter(filter1);
    playback.addFilter(filter2);

    playback.setFilterOrder([filter2, filter1]);
    playback.setFilterBypassed(filter2, true);
    const setValueAtTime = vi.spyOn(filter1.frequency, "setValueAtTime");
    playback.rampFilterParam(filter1, "frequency", 800);

    expect(playback.filters).toEqual([filter2, filter1]);
    expect(playback.isFilterBypassed(filter2)).toBe(true);
    expectPath(source, [filter1, gainNode, playback.panner!, playback._directOutput, playback.outputNode], destination);
    expect(setValueAtTime).toHaveBeenCalledWith(800, filter1.context.currentTime);
  });
});

describe("Playback error cases", () => {
  let playback: Playback;
  let buffer: AudioBuffer;
  let source: AudioBufferSourceNode;
  let gainNode: GainNode;
  let sound: Sound;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    source = audioContextMock.createBufferSource();
    source.buffer = buffer;
    gainNode = audioContextMock.createGain();
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);
    playback = new Playback(sound, source, gainNode);
  });

  afterEach(() => {
    if (playback?.source) {
      playback.cleanup();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("throws an error when trying to play a cleaned-up sound", () => {
    playback.cleanup();
    expect(() => playback.play()).toThrow("Cannot play a sound that has been cleaned up");
  });

  it("throws an error when seeking to a negative time", () => {
    expect(() => playback.seek(-1)).toThrow("Invalid time value for seek");
  });

  it("throws an error when seeking to NaN", () => {
    expect(() => playback.seek(NaN)).toThrow("Invalid time value for seek");
  });

  it("throws an error when setting an invalid playback rate", () => {
    expect(() => {
      playback.playbackRate = 0;
    }).toThrow("Playback rate must be greater than 0");
    expect(() => {
      playback.playbackRate = -1;
    }).toThrow("Playback rate must be greater than 0");
  });

  it("throws an error when trying to clone a cleaned-up sound", () => {
    playback.cleanup();
    expect(() => playback.clone()).toThrow("Cannot clone a sound that has been cleaned up");
  });

  it("throws an error when trying to add a filter to a cleaned-up sound", () => {
    playback.cleanup();
    const filter = audioContextMock.createBiquadFilter();
    expect(() => playback.addFilter(filter as unknown as BiquadFilterNode)).toThrow(
      "Cannot perform operation on a sound that has been cleaned up",
    );
  });

  it("throws an error when trying to remove a filter from a cleaned-up sound", () => {
    const filter = audioContextMock.createBiquadFilter();
    playback.addFilter(filter as unknown as BiquadFilterNode);
    playback.cleanup();
    expect(() => playback.removeFilter(filter as unknown as BiquadFilterNode)).toThrow(
      "Cannot perform operation on a sound that has been cleaned up",
    );
  });

  it("prevents adding the same filter instance twice", () => {
    const filter = audioContextMock.createBiquadFilter();
    playback.addFilter(filter as unknown as BiquadFilterNode);

    expect(() => playback.addFilter(filter as unknown as BiquadFilterNode)).toThrow(
      "Playback: cannot add the same effect node twice",
    );
  });

  it("throws error when removing non-existent filter", () => {
    const filter1 = audioContextMock.createBiquadFilter();
    const filter2 = audioContextMock.createBiquadFilter();

    playback.addFilter(filter1 as unknown as BiquadFilterNode);

    expect(() => playback.removeFilter(filter2 as unknown as BiquadFilterNode)).toThrow(
      "Playback: cannot remove an effect that was never added",
    );
  });
});

describe("Playback looping and seeking with AudioBufferSourceNode (Bug Catching)", () => {
  let playback: Playback;
  let buffer: AudioBuffer;
  let initialMockSource: AudioBufferSourceNode;
  let gainNode: GainNode;
  let sound: Sound;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    // Initial source created by Playback constructor
    initialMockSource = {
      buffer: buffer,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: null,
      loop: false,
      loopStart: 0,
      loopEnd: 0,
      playbackRate: { value: 1, setValueAtTime: vi.fn() } as any,
    } as unknown as AudioBufferSourceNode;

    // Spy on createBufferSource and control what it returns
    vi.spyOn(audioContextMock, "createBufferSource").mockImplementation(() => {
      const newSource = {
        buffer: null, // Buffer will be assigned by Playback's recreateSource
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        onended: null,
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        playbackRate: { value: 1, setValueAtTime: vi.fn() } as any,
      } as unknown as AudioBufferSourceNode;
      return newSource;
    });

    // The first call to createBufferSource happens inside the Sound constructor if buffer is provided,
    // or preplay, then Playback constructor. For this test, we'll mock it to return our initialMockSource
    // for the very first creation, then subsequent calls will get new mocks.
    vi.mocked(audioContextMock.createBufferSource).mockReturnValueOnce(initialMockSource);

    gainNode = audioContextMock.createGain();
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);
    // Pass the initialMockSource to the Playback constructor
    playback = new Playback(sound, initialMockSource, gainNode);
    // Now, clear the mock calls that happened during setup so we can test specific behaviors
    vi.mocked(audioContextMock.createBufferSource).mockClear();
    vi.mocked(initialMockSource.start).mockClear();
    vi.mocked(initialMockSource.stop).mockClear();
  });

  afterEach(() => {
    if (playback?.source) {
      playback.cleanup();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("looping recreates and starts a new AudioBufferSourceNode", () => {
    playback.loop(1); // Play twice in total
    playback.play();

    const firstSourceInstance = playback.source as any;
    expect(firstSourceInstance.start).toHaveBeenCalledTimes(1);
    expect(firstSourceInstance.start).toHaveBeenCalledWith(0, 0); // Starts from offset 0

    // Clear createBufferSource mock calls before triggering loop
    vi.mocked(audioContextMock.createBufferSource).mockClear();

    // Simulate the first playback ending
    if (playback.source?.onended) {
      playback.source.onended({} as Event); // Trigger loopEnded
    }

    expect(playback.isPlaying).toBe(true); // Should be playing the next loop
    // A new source should have been created for the loop
    expect(vi.mocked(audioContextMock.createBufferSource)).toHaveBeenCalledTimes(1);

    const secondSourceInstance = playback.source as any;
    expect(secondSourceInstance).not.toBe(firstSourceInstance);
    expect(secondSourceInstance.start).toHaveBeenCalledTimes(1);
    expect(secondSourceInstance.start).toHaveBeenCalledWith(0, 0); // Loop starts from offset 0

    // Ensure the original source's start method wasn't called again
    expect(firstSourceInstance.start).toHaveBeenCalledTimes(1);
    // Ensure the original source's stop method was called when it was paused/stopped during seek(0)
    expect(firstSourceInstance.stop).toHaveBeenCalledTimes(1);
  });

  it("seeking while playing recreates and starts a new AudioBufferSourceNode", () => {
    playback.play();
    const firstSourceInstance = playback.source as any;
    expect(firstSourceInstance.start).toHaveBeenCalledTimes(1);

    vi.mocked(audioContextMock.createBufferSource).mockClear();
    vi.mocked(firstSourceInstance.stop).mockClear();

    const seekTime = 0.5;
    playback.seek(seekTime); // Seek while playing

    expect(playback.isPlaying).toBe(true);
    // A new source should have been created due to seek while playing
    expect(vi.mocked(audioContextMock.createBufferSource)).toHaveBeenCalledTimes(1);

    const secondSourceInstance = playback.source as any;
    expect(secondSourceInstance).not.toBe(firstSourceInstance);
    expect(secondSourceInstance.start).toHaveBeenCalledTimes(1);
    // The second argument to start (offset) should be the seekTime
    expect(secondSourceInstance.start).toHaveBeenCalledWith(0, seekTime);

    // Original source should have been stopped, and its start not called again
    expect(firstSourceInstance.start).toHaveBeenCalledTimes(1);
    expect(firstSourceInstance.stop).toHaveBeenCalledTimes(1);
  });

  it("seeking while paused, then playing, recreates and starts a new AudioBufferSourceNode", () => {
    playback.play();
    const firstSourceInstance = playback.source as any;
    expect(firstSourceInstance.start).toHaveBeenCalledTimes(1);

    playback.pause(); // This calls source.stop()
    expect(firstSourceInstance.stop).toHaveBeenCalledTimes(1);

    vi.mocked(audioContextMock.createBufferSource).mockClear();
    vi.mocked(firstSourceInstance.start).mockClear(); // Clear start calls on the first instance

    const seekTime = 0.3;
    playback.seek(seekTime);

    // Seeking while paused should not immediately recreate the source
    expect(vi.mocked(audioContextMock.createBufferSource)).not.toHaveBeenCalled();
    // The source instance should still be the first one (though it's stopped)
    expect(playback.source).toBe(firstSourceInstance);

    playback.play(); // Resume playback

    expect(playback.isPlaying).toBe(true);
    // A new source should have been created on play() after pause+seek
    expect(vi.mocked(audioContextMock.createBufferSource)).toHaveBeenCalledTimes(1);

    const secondSourceInstance = playback.source as any;
    expect(secondSourceInstance).not.toBe(firstSourceInstance);
    expect(secondSourceInstance.start).toHaveBeenCalledTimes(1);
    expect(secondSourceInstance.start).toHaveBeenCalledWith(0, seekTime);

    // Original source's start should not have been called again
    expect(firstSourceInstance.start).not.toHaveBeenCalled();
  });
});

describe("Playback Error Events", () => {
  let playback: Playback;
  let buffer: AudioBuffer;
  let source: AudioBufferSourceNode;
  let gainNode: GainNode;
  let sound: Sound;
  let mockCallbacks: any;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    source = audioContextMock.createBufferSource();
    source.buffer = buffer;
    gainNode = audioContextMock.createGain();
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);
    playback = new Playback(sound, source, gainNode);

    mockCallbacks = {
      onError: vi.fn(),
    };
    vi.restoreAllMocks();
  });

  afterEach(() => {
    if (playback) {
      playback.stop();
    }
  });

  it("should emit error event on source node failure during play", () => {
    // Mock source.start to throw an error
    const sourceError = new Error("AudioBufferSourceNode start failed");

    // Mock createBufferSource to return a source that will throw on start
    vi.spyOn(audioContextMock, "createBufferSource").mockImplementation(() => {
      return {
        buffer: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(() => {
          throw sourceError;
        }),
        stop: vi.fn(),
        onended: null,
        loop: false,
        loopStart: 0,
        loopEnd: 0,
        playbackRate: { value: 1, setValueAtTime: vi.fn() } as any,
      } as unknown as AudioBufferSourceNode;
    });

    // Test that the error is thrown when play() is called
    expect(() => playback.play()).toThrow("AudioBufferSourceNode start failed");
  });

  it("should emit error event on context state issues", async () => {
    // Mock context to be in an error state
    const contextError = new Error("AudioContext suspended");
    Object.defineProperty(audioContextMock, "state", {
      get: () => "suspended",
    });

    playback.on("error", mockCallbacks.onError);

    // Simulate context error during playback
    await playback.emitAsync("error", {
      error: contextError,
      errorType: "context",
      timestamp: Date.now(),
      recoverable: false,
    });

    expect(mockCallbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: contextError,
        errorType: "context",
        timestamp: expect.any(Number),
        recoverable: false,
      }),
    );
  });

  it("should emit error event on decode failures", async () => {
    const decodeError = new Error("Failed to decode audio data");

    playback.on("error", mockCallbacks.onError);

    // Simulate decode error
    await playback.emitAsync("error", {
      error: decodeError,
      errorType: "decode",
      timestamp: Date.now(),
      recoverable: false,
    });

    expect(mockCallbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: decodeError,
        errorType: "decode",
        timestamp: expect.any(Number),
        recoverable: false,
      }),
    );
  });

  it("should emit error event on unknown playback failures", async () => {
    const unknownError = new Error("Unknown playback error");

    playback.on("error", mockCallbacks.onError);

    // Simulate unknown error
    await playback.emitAsync("error", {
      error: unknownError,
      errorType: "unknown",
      timestamp: Date.now(),
      recoverable: true,
    });

    expect(mockCallbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: unknownError,
        errorType: "unknown",
        timestamp: expect.any(Number),
        recoverable: true,
      }),
    );
  });

  it("should handle multiple error listeners correctly", async () => {
    const mockCallback2 = vi.fn();
    const testError = new Error("Test error");

    playback.on("error", mockCallbacks.onError);
    playback.on("error", mockCallback2);

    // Emit error
    await playback.emitAsync("error", {
      error: testError,
      errorType: "source",
      timestamp: Date.now(),
      recoverable: true,
    });

    expect(mockCallbacks.onError).toHaveBeenCalledTimes(1);
    expect(mockCallback2).toHaveBeenCalledTimes(1);

    // Both should receive the same error event
    expect(mockCallbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: testError,
        errorType: "source",
      }),
    );
    expect(mockCallback2).toHaveBeenCalledWith(
      expect.objectContaining({
        error: testError,
        errorType: "source",
      }),
    );
  });
});

describe("Playback audio graph exposure", () => {
  let playback: Playback;
  let buffer: AudioBuffer;
  let source: AudioBufferSourceNode;
  let gainNode: GainNode;
  let sound: Sound;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    source = audioContextMock.createBufferSource();
    source.buffer = buffer;
    gainNode = audioContextMock.createGain();
    sound = new Sound("test-url", buffer, audioContextMock, gainNode);
    playback = new Playback(sound, source, gainNode);
  });

  afterEach(() => {
    if (playback?.source) {
      playback.cleanup();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("exposes outputNode as the voice output after the volume node", () => {
    expect(playback.outputNode).not.toBe(playback.gainNode);
    expectPath(playback.gainNode!, [playback.panner!, playback._directOutput], playback.outputNode);
  });

  it("throws error when accessing outputNode after cleanup", () => {
    playback.cleanup();
    expect(() => playback.outputNode).toThrow("Cannot access output node of a playback that has been cleaned up");
  });

  it("can connect to a custom destination", () => {
    const customDestination = audioContextMock.createGain();
    const connectSpy = vi.spyOn(playback.outputNode, "connect");

    playback.connect(customDestination);

    expect(connectSpy).toHaveBeenCalledWith(customDestination);
  });

  it("returns the destination node for chaining", () => {
    const destination1 = audioContextMock.createGain();
    const destination2 = audioContextMock.createGain();

    const result = playback.connect(destination1);

    expect(result).toBeDefined();
    // Can chain connections (though the return type is AudioNode, not Playback)
    result.connect(destination2);
  });

  it("can disconnect from all destinations", () => {
    const disconnectSpy = vi.spyOn(playback.outputNode, "disconnect");

    playback.disconnect();

    expect(disconnectSpy).toHaveBeenCalledWith();
  });

  it("can disconnect from a specific destination", () => {
    const destination = audioContextMock.createGain();
    const disconnectSpy = vi.spyOn(playback.outputNode, "disconnect");

    playback.connect(destination);
    playback.disconnect(destination);

    expect(disconnectSpy).toHaveBeenCalledWith(destination);
  });

  it("throws error when connecting after cleanup", () => {
    const destination = audioContextMock.createGain();
    playback.cleanup();

    expect(() => playback.connect(destination)).toThrow(
      "Cannot access output node of a playback that has been cleaned up",
    );
  });

  it("throws error when disconnecting after cleanup", () => {
    playback.cleanup();

    expect(() => playback.disconnect()).toThrow("Cannot access output node of a playback that has been cleaned up");
  });

  it("enables custom audio graph routing", () => {
    // Simulate routing through custom effects
    const delay = audioContextMock.createDelay();
    const _reverb = audioContextMock.createGain(); // Mock reverb as gain node
    const _destination = audioContextMock.createGain();

    const connectSpy = vi.spyOn(playback.outputNode, "connect");

    // Manual routing: playback → delay → reverb → destination
    playback.disconnect(); // Disconnect from default
    playback.connect(delay);

    expect(connectSpy).toHaveBeenCalledWith(delay);
  });
});
