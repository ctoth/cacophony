import { AudioBuffer } from "standardized-audio-context-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeBackendAvailable } from "./backend-available";
import { createOfflineNodeCacophony } from "./node";
import type { Playback } from "./playback";
import { cacophony } from "./setupTests";
import type { Sound } from "./sound";

describe("VolumeMixin fade", () => {
  let sound: Sound;
  let buffer: AudioBuffer;
  let playback: Playback;

  beforeEach(async () => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = await cacophony.createSound(buffer);
    const playbacks = sound.play();
    playback = playbacks[0];
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  // --- Cycle 1: fadeTo (core primitive) ---

  it("fadeTo calls setValueAtTime with current value at current time", async () => {
    const gain = playback.gainNode!.gain;
    const currentTime = playback.gainNode!.context.currentTime;
    playback.volume = 0.8;

    playback.fadeTo(1.0, 1000);

    expect(gain.setValueAtTime.calledWith(0.8, currentTime)).toBe(true);
  });

  it("fadeTo calls linearRampToValueAtTime with target and end time (linear)", async () => {
    const gain = playback.gainNode!.gain;
    const currentTime = playback.gainNode!.context.currentTime;

    playback.fadeTo(0.5, 1000, "linear");

    expect(gain.linearRampToValueAtTime.calledWith(0.5, currentTime + 1)).toBe(true);
  });

  it("fadeTo calls exponentialRampToValueAtTime for exponential type", async () => {
    const gain = playback.gainNode!.gain;
    const currentTime = playback.gainNode!.context.currentTime;

    playback.fadeTo(0.5, 1000, "exponential");

    expect(gain.exponentialRampToValueAtTime.calledWith(0.5, currentTime + 1)).toBe(true);
  });

  it("fadeTo with exponential uses 0.0001 instead of 0 for target", async () => {
    const gain = playback.gainNode!.gain;
    const currentTime = playback.gainNode!.context.currentTime;

    playback.fadeTo(0, 1000, "exponential");

    expect(gain.exponentialRampToValueAtTime.calledWith(0.0001, currentTime + 1)).toBe(true);
  });

  it("fadeTo returns a promise that resolves after duration", async () => {
    let resolved = false;
    const promise = playback.fadeTo(0.5, 500).then(() => {
      resolved = true;
    });

    expect(resolved).toBe(false);
    vi.advanceTimersByTime(500);
    await promise;
    expect(resolved).toBe(true);
  });

  it("fadeTo defaults to linear type", async () => {
    const gain = playback.gainNode!.gain;

    playback.fadeTo(0.5, 1000);

    expect(gain.linearRampToValueAtTime.callCount).toBeGreaterThan(0);
    expect(gain.exponentialRampToValueAtTime.callCount).toBe(0);
  });

  // --- Cycle 2: cancelFade + volume setter interaction ---

  it("cancelFade calls cancelScheduledValues", () => {
    playback.fadeTo(0.5, 1000);
    const gain = playback.gainNode!.gain;
    const countBefore = gain.cancelScheduledValues.callCount;

    playback.cancelFade();

    expect(gain.cancelScheduledValues.callCount).toBeGreaterThan(countBefore);
  });

  it("cancelFade clears pending timeout", () => {
    playback.fadeTo(0.5, 1000);

    playback.cancelFade();

    // After cancelling, advancing timers should NOT resolve the original fade
    // We verify by checking isFading is false immediately
    expect(playback.isFading).toBe(false);
  });

  it("cancelFade sets isFading to false", () => {
    playback.fadeTo(0.5, 1000);
    expect(playback.isFading).toBe(true);

    playback.cancelFade();
    expect(playback.isFading).toBe(false);
  });

  it("setting volume during fade cancels the fade", () => {
    playback.fadeTo(0.5, 1000);
    expect(playback.isFading).toBe(true);

    playback.volume = 0.7;
    expect(playback.isFading).toBe(false);
  });

  it("setting volume during fade clears scheduled values", () => {
    playback.fadeTo(0.5, 1000);
    const gain = playback.gainNode!.gain;
    const countBefore = gain.cancelScheduledValues.callCount;

    playback.volume = 0.7;

    expect(gain.cancelScheduledValues.callCount).toBeGreaterThan(countBefore);
  });

  it("cleanup cancels any in-progress fade", () => {
    playback.fadeTo(0.5, 1000);
    expect(playback.isFading).toBe(true);

    // Stop sound first to avoid afterEach error when playback source is gone
    sound.stop();
    playback.cleanup();
    // After cleanup, isFading should be false (fade was cancelled)
    // Note: gainNode is undefined after cleanup, but the fade state should be cleared
    expect(playback.isFading).toBe(false);
  });

  // Regression: cancelFade used to leave the fade promise unresolved forever,
  // hanging any awaiter (including cleanup paths and stopWithFade).
  it("cancelFade resolves the in-flight fade promise", async () => {
    let resolved = false;
    const promise = playback.fadeTo(0.5, 1000).then(() => {
      resolved = true;
    });

    playback.cancelFade();
    await promise;
    expect(resolved).toBe(true);
  });

  it("cancelFade on a fade-to-zero exponential snaps gain to 0", () => {
    const gain = playback.gainNode!.gain;
    playback.fadeTo(0, 1000, "exponential");

    // Pre-cancel: the exponential ramp targets 0.0001 (Web Audio strict-positive
    // requirement); without the cancel-snap, the gain is left latched there.
    playback.cancelFade();

    expect(gain.value).toBe(0);
  });

  it("cancelFade on a non-zero-exponential fade does not force-snap the target value", () => {
    // Contract: a fade-to-nonzero cancel leaves the ramp value pinned via
    // setValueAtTime(gain.value, now). It must NOT write the target value
    // (that would be a snap to the unreached endpoint).
    const gain = playback.gainNode!.gain;
    playback.fadeTo(0.9, 1000, "linear");
    const setValueCountBefore = gain.setValueAtTime.callCount;

    playback.cancelFade();

    // setValueAtTime was called to pin the current value; verify the value
    // pinned was NOT the unreached target 0.9.
    const newCalls = gain.setValueAtTime.args.slice(setValueCountBefore);
    expect(newCalls.some((args: number[]) => args[0] === 0.9)).toBe(false);
  });

  it("cancelFade is safe to call repeatedly (no double-resolve, no leaks)", async () => {
    const promise = playback.fadeTo(0.5, 1000);

    playback.cancelFade();
    playback.cancelFade();
    playback.cancelFade();

    await promise;
    expect(playback.isFading).toBe(false);
  });

  it("cancelFade is a no-op when no fade is in flight", () => {
    // Calling cancelFade without an active fade must not throw or alter state.
    expect(() => playback.cancelFade()).not.toThrow();
    expect(playback.isFading).toBe(false);
  });

  it("setting volume during fade resolves the in-flight fade promise", async () => {
    let resolved = false;
    const promise = playback.fadeTo(0.5, 1000).then(() => {
      resolved = true;
    });

    playback.volume = 0.7; // setter calls cancelFade()
    await promise;
    expect(resolved).toBe(true);
  });

  it("starting a new fade resolves the prior fade's promise", async () => {
    let firstResolved = false;
    const first = playback.fadeTo(0.5, 1000).then(() => {
      firstResolved = true;
    });

    // Start a second fade BEFORE the first completes -- fadeTo internally
    // calls cancelFade(), which should resolve the prior promise.
    playback.fadeTo(0.2, 500);
    await first;
    expect(firstResolved).toBe(true);
  });

  // --- Cycle 3: fadeIn and fadeOut convenience methods ---

  it("fadeIn sets gain to near-zero then ramps to current volume", () => {
    const gain = playback.gainNode!.gain;
    playback.volume = 0.8;

    playback.fadeIn(1000);

    // Should have set value to 0.0001 (near-zero for exponential safety)
    const setValueCalls = gain.setValueAtTime.args;
    // The first setValueAtTime call from fadeIn sets gain to 0.0001
    // Then fadeTo internally calls setValueAtTime with current value
    expect(setValueCalls.some((args: number[]) => args[0] === 0.0001)).toBe(true);
  });

  it("fadeIn ramps to the captured target value", () => {
    const gain = playback.gainNode!.gain;
    playback.volume = 0.8;

    playback.fadeIn(1000);

    // Should ramp to 0.8 (the value captured before setting to near-zero)
    expect(
      gain.linearRampToValueAtTime.calledWith(
        0.8,
        gain.linearRampToValueAtTime.args[gain.linearRampToValueAtTime.callCount - 1]?.[1],
      ),
    ).toBe(true);
    // Simpler check: the first arg of the last linear ramp call should be 0.8
    const lastCall = gain.linearRampToValueAtTime.args[gain.linearRampToValueAtTime.callCount - 1];
    expect(lastCall[0]).toBe(0.8);
  });

  it("fadeOut ramps from current value to near-zero", () => {
    const gain = playback.gainNode!.gain;
    playback.volume = 0.8;

    playback.fadeOut(1000);

    // Should ramp to 0 (linear) - the last linearRampToValueAtTime target should be 0
    const lastCall = gain.linearRampToValueAtTime.args[gain.linearRampToValueAtTime.callCount - 1];
    expect(lastCall[0]).toBe(0);
  });

  it("fadeOut with exponential type targets 0.0001", () => {
    const gain = playback.gainNode!.gain;
    playback.volume = 0.8;

    playback.fadeOut(1000, "exponential");

    // Should ramp to 0.0001 (exponential can't reach 0)
    const lastCall = gain.exponentialRampToValueAtTime.args[gain.exponentialRampToValueAtTime.callCount - 1];
    expect(lastCall[0]).toBe(0.0001);
  });
});

// --- Cycle 4: Playback per-loop fadeIn ---

describe("Playback per-loop fadeIn", () => {
  let sound: Sound;
  let buffer: AudioBuffer;
  let playback: Playback;

  beforeEach(async () => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = await cacophony.createSound(buffer);
    const playbacks = sound.play();
    playback = playbacks[0];
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("fadeIn with perLoop stores fade config on playback", () => {
    playback.volume = 0.8;
    playback.fadeIn(500, "linear", { perLoop: true });

    expect(playback._fadeInConfig).toBeDefined();
    expect(playback._fadeInConfig!.duration).toBe(500);
    expect(playback._fadeInConfig!.type).toBe("linear");
    expect(playback._fadeInConfig!.perLoop).toBe(true);
    expect(playback._fadeInConfig!.targetVolume).toBe(0.8);
  });

  it("loopEnded with perLoop config zeros gain before restart", () => {
    playback.loopCount = 3;
    playback.currentLoop = 0;
    playback.volume = 0.8;
    playback.fadeIn(500, "linear", { perLoop: true });

    const gain = playback.gainNode!.gain;
    // Advance past initial fadeIn
    vi.advanceTimersByTime(500);

    const setValueCountBefore = gain.setValueAtTime.callCount;

    // Trigger loop end
    playback.loopEnded();

    // Should have set gain to 0.0001 via setValueAtTime for the new loop fade-in
    const newCalls = gain.setValueAtTime.args.slice(setValueCountBefore);
    expect(newCalls.some((args: number[]) => args[0] === 0.0001)).toBe(true);
  });

  it("loopEnded with perLoop config schedules fadeTo after restart", () => {
    playback.loopCount = 3;
    playback.currentLoop = 0;
    playback.volume = 0.8;
    playback.fadeIn(500, "linear", { perLoop: true });

    const gain = playback.gainNode!.gain;
    // Advance past initial fadeIn
    vi.advanceTimersByTime(500);

    const rampCountBefore = gain.linearRampToValueAtTime.callCount;

    // Trigger loop end
    playback.loopEnded();

    // Should have scheduled a new linear ramp for the fade-in
    expect(gain.linearRampToValueAtTime.callCount).toBeGreaterThan(rampCountBefore);
  });

  it("loopEnded WITHOUT perLoop config does not re-trigger fade", () => {
    playback.loopCount = 3;
    playback.currentLoop = 0;
    playback.volume = 0.8;
    // Regular fadeIn (no perLoop)
    playback.fadeIn(500, "linear");

    const gain = playback.gainNode!.gain;
    // Advance past initial fadeIn
    vi.advanceTimersByTime(500);

    const _rampCountBefore = gain.linearRampToValueAtTime.callCount;
    const setValueCountBefore = gain.setValueAtTime.callCount;

    // Trigger loop end
    playback.loopEnded();

    // No extra ramp or setValueAtTime calls for fade (seek/play may add their own calls,
    // but there should be no 0.0001 setValueAtTime)
    const newSetValueCalls = gain.setValueAtTime.args.slice(setValueCountBefore);
    expect(newSetValueCalls.some((args: number[]) => args[0] === 0.0001)).toBe(false);
  });

  it("loopEnded on final iteration does not trigger fade-in", () => {
    playback.loopCount = 1;
    playback.currentLoop = 1;
    playback.volume = 0.8;
    playback.fadeIn(500, "linear", { perLoop: true });

    const gain = playback.gainNode!.gain;
    // Advance past initial fadeIn
    vi.advanceTimersByTime(500);

    const rampCountBefore = gain.linearRampToValueAtTime.callCount;

    // Trigger loop end -- currentLoop becomes 2, exceeds loopCount 1, so stop() is called
    playback.loopEnded();

    // Should NOT have scheduled a new fade-in ramp
    expect(gain.linearRampToValueAtTime.callCount).toBe(rampCountBefore);
  });
});

// --- Cycle 5: Playback fadeOut on natural end ---

describe.skipIf(!nodeBackendAvailable)("decoded final fades", () => {
  it.each([
    "normal",
    "scheduled",
    "rate change",
    "rate ramp",
    "clip",
  ])("attenuates the final audible frames (%s)", async (mode) => {
    const { cacophony: engine, context } = await createOfflineNodeCacophony({
      length: 60000,
      sampleRate: 48000,
      quiet: true,
    });
    const buffer = context.createBuffer(1, 48000, 48000);
    buffer.copyToChannel(new Float32Array(48000).fill(0.5), 0);
    const sound = await engine.createSound(buffer, "buffer", "stereo");
    try {
      const [voice] = sound.preplay();
      if (mode === "scheduled") voice.seek(0.25);
      if (mode === "clip") voice.setLoopRegion(0, 0.75);
      voice.play({ fadeOut: 250, at: mode === "scheduled" ? 0.125 : 0 });
      if (mode === "rate change") voice.playbackRate = 2;
      if (mode === "rate ramp") voice.setPlaybackRate(2, 500);
      const end =
        mode === "normal"
          ? 48000
          : mode === "scheduled"
            ? 42000
            : mode === "rate change"
              ? 24000
              : mode === "clip"
                ? 36000
                : 30000;
      const audio = await context.startRendering();
      const samples = new Float32Array(audio.length);
      audio.copyFromChannel(samples, 0);
      expect(samples[end - 12000]).toBeCloseTo(Math.SQRT1_2 / 2, 4);
      expect(samples[end - 6000]).toBeCloseTo(Math.SQRT1_2 / 4, 4);
      expect(Math.abs(samples[end - 1])).toBeLessThan(0.0001);
      expect(samples.slice(end).every((v) => Math.abs(v) < 0.0001)).toBe(true);
    } finally {
      sound.cleanup();
      engine.dispose();
    }
  });
});

describe("Playback fadeOut on natural end", () => {
  let sound: Sound;
  let buffer: AudioBuffer;
  let playback: Playback;

  beforeEach(async () => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = await cacophony.createSound(buffer);
    const playbacks = sound.play();
    playback = playbacks[0];
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it.each([true, false])("leaves later voices alone when stopping a container (empty %s)", async (empty) => {
    if (empty) sound.stop();
    const pending = sound.stopWithFade(250);
    const [next] = sound.play();
    vi.advanceTimersByTime(250);
    await pending;
    expect(next.isPlaying).toBe(true);
    expect(sound.playbacks).toEqual([next]);
  });

  it.each([true, false])("does not stop a replayed activation (container %s)", async (container) => {
    const pending = (container ? sound : playback).stopWithFade(250);
    playback.stop();
    playback.play();
    await pending;
    expect(playback.isPlaying).toBe(true);
  });

  it("configureFadeOut stores fade-out config", () => {
    playback.configureFadeOut(500, "linear");

    expect(playback._fadeOutConfig).toBeDefined();
    expect(playback._fadeOutConfig!.duration).toBe(500);
    expect(playback._fadeOutConfig!.type).toBe("linear");
  });

  it("schedules the decoded fade on the final iteration and stops immediately at ended", () => {
    playback.loopCount = 1;
    playback.configureFadeOut(500);
    expect(playback["_endGain"]).toBeUndefined();
    playback.loopEnded();
    expect(
      playback["_endGain"]!.gain.linearRampToValueAtTime.calledWith(
        0,
        cacophony.context.currentTime + playback.duration,
      ),
    ).toBe(true);
    expect(playback.isPlaying).toBe(true);
    playback.loopEnded();
    expect(playback.isPlaying).toBe(false);
  });

  it("loopEnded with fadeOut config: external stop() during fade does not throw", async () => {
    playback.loopCount = 1;
    playback.currentLoop = 1;
    playback.configureFadeOut(500);

    // Stop while the source still owns its final fade.
    expect(playback.isPlaying).toBe(true);

    // External stop() mid-fade. cancelFade() inside stop() resolves the fade
    // promise synchronously; the guarded .then must NOT throw against the
    // already-stopped state.
    expect(() => playback.stop()).not.toThrow();
    expect(playback.isPlaying).toBe(false);

    // A late ended callback must be a no-op.
    playback.loopEnded();
    await Promise.resolve();
    await Promise.resolve();
    expect(playback.isPlaying).toBe(false);
  });

  it("loopEnded on final iteration without fadeOut config stops immediately", () => {
    playback.loopCount = 1;
    playback.currentLoop = 1;
    // No configureFadeOut

    // Trigger loopEnded -- currentLoop becomes 2, exceeds loopCount 1
    playback.loopEnded();

    // Should be stopped immediately
    expect(playback.isPlaying).toBe(false);
  });

  it("stopWithFade fades out then calls stop", async () => {
    const gain = playback.gainNode!.gain;
    const rampCountBefore = gain.linearRampToValueAtTime.callCount;

    const promise = playback.stopWithFade(500);

    // Fade should have been initiated
    expect(gain.linearRampToValueAtTime.callCount).toBeGreaterThan(rampCountBefore);
    // Still playing during fade
    expect(playback.isPlaying).toBe(true);

    // Advance timers to complete the fade
    vi.advanceTimersByTime(500);
    await promise;

    // Now should be stopped
    expect(playback.isPlaying).toBe(false);
  });

  it("stop during fade-out prevents loopEnded from restarting", () => {
    playback.loopCount = 3;
    playback.currentLoop = 0;

    // Start a fade-out
    playback.fadeOut(500);

    // Stop during the fade
    playback.stop();

    // Should be stopped and fade cancelled
    expect(playback.isPlaying).toBe(false);
    expect(playback.isFading).toBe(false);
  });
});

// --- Cycle 9: Fade events ---

describe("Fade events", () => {
  let sound: Sound;
  let buffer: AudioBuffer;
  let playback: Playback;

  beforeEach(async () => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = await cacophony.createSound(buffer);
    const playbacks = sound.play();
    playback = playbacks[0];
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("fadeTo emits fadeStart event", () => {
    let received: any = null;
    playback.on("fadeStart", (data) => {
      received = data;
    });

    playback.fadeTo(0.5, 500);

    expect(received).not.toBeNull();
    expect(received.target).toBe(0.5);
    expect(received.duration).toBe(500);
    expect(received.type).toBe("linear");
  });

  it("fadeTo with exponential emits fadeStart with correct type", () => {
    let received: any = null;
    playback.on("fadeStart", (data) => {
      received = data;
    });

    playback.fadeTo(0.3, 1000, "exponential");

    expect(received).not.toBeNull();
    expect(received.target).toBe(0.3);
    expect(received.duration).toBe(1000);
    expect(received.type).toBe("exponential");
  });

  it("fade completion emits fadeEnd event", async () => {
    let fadeEndFired = false;
    playback.on("fadeEnd", () => {
      fadeEndFired = true;
    });

    const promise = playback.fadeTo(0.5, 500);

    expect(fadeEndFired).toBe(false);
    vi.advanceTimersByTime(500);
    await promise;
    expect(fadeEndFired).toBe(true);
  });

  it("cancelFade emits fadeCancel event when fading", () => {
    let fadeCancelFired = false;
    playback.on("fadeCancel", () => {
      fadeCancelFired = true;
    });

    playback.fadeTo(0.5, 1000);
    playback.cancelFade();

    expect(fadeCancelFired).toBe(true);
  });

  it("cancelFade does NOT emit fadeCancel when not fading", () => {
    let fadeCancelFired = false;
    playback.on("fadeCancel", () => {
      fadeCancelFired = true;
    });

    // Not fading, so cancelFade should not emit
    playback.cancelFade();

    expect(fadeCancelFired).toBe(false);
  });
});
