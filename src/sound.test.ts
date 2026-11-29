import { AudioBuffer } from "standardized-audio-context-mock";
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import { audioContextMock, cacophony, expectPath, expectReachable } from "./setupTests";
import { Sound } from "./sound";

describe("Sound playback and state management", () => {
  let sound: Sound;
  let buffer: AudioBuffer;

  beforeEach(async () => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = await cacophony.createSound(buffer);
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("can play, stop, and play again", () => {
    const playbacks1 = sound.play();
    expect(sound.isPlaying).toBe(true);
    expect(playbacks1.length).toBe(1);
    expect(playbacks1[0].isPlaying).toBe(true);
    expectPath(
      playbacks1[0].source!,
      [playbacks1[0].gainNode!, playbacks1[0].panner!, playbacks1[0]._directOutput, playbacks1[0].outputNode],
      cacophony.master.input,
    );
    expectReachable(playbacks1[0].source!, cacophony.master.output);

    sound.stop();
    expect(sound.isPlaying).toBe(false);
    expect(playbacks1[0].isPlaying).toBe(false);

    const playbacks2 = sound.play();
    expect(sound.isPlaying).toBe(true);
    expect(playbacks2.length).toBe(1);
    expect(playbacks2[0].isPlaying).toBe(true);
    expect(playbacks2[0]).not.toBe(playbacks1[0]); // New playback instance
  });

  it("forwards an absolute start time and anchors fade-in automation to it", () => {
    vi.spyOn(audioContextMock, "currentTime", "get").mockReturnValue(1);
    const [preparedPlayback] = sound.preplay();
    const play = vi.spyOn(preparedPlayback, "play");
    vi.spyOn(sound, "preplay").mockReturnValue([preparedPlayback]);
    const options = { at: 5, fadeIn: 1_000 };

    const [playback] = sound.play(options);
    const gain = playback.gainNode!.gain;

    expect(play).toHaveBeenCalledWith(options);
    expect(gain.setValueAtTime.calledWith(0.0001, 5)).toBe(true);
    expect(gain.linearRampToValueAtTime.calledWith(1, 6)).toBe(true);
  });

  it("keeps the primary path while adding a send edge", () => {
    const bus = cacophony.createBus("sound-test-send");
    const [playback] = sound.play();

    sound.routeTo(bus, 0.4);

    const sendGain = playback._sendGains.get(bus);
    expect(sendGain).toBeDefined();
    expectPath(playback.outputNode, [], cacophony.master.input);
    expectPath(playback._sendTap, [sendGain!], bus.input);
    bus.destroy();
  });

  it("rewires a live playback from its old primary route to the new one", () => {
    const bus = cacophony.createBus("sound-test-primary");
    const [playback] = sound.play();
    expectPath(playback.outputNode, [], cacophony.master.input);

    sound.routeTo(bus);

    expectPath(playback.outputNode, [], bus.input);
    bus.destroy();
  });

  it("can pause and resume", () => {
    const playbacks = sound.play();
    expect(sound.isPlaying).toBe(true);

    sound.pause();
    expect(sound.isPlaying).toBe(false);
    expect(playbacks[0].isPlaying).toBe(false);

    const newPlaybacks = sound.play();
    expect(sound.isPlaying).toBe(true);
    expect(newPlaybacks[0].isPlaying).toBe(true);
  });

  it("resumes only paused playbacks", () => {
    const paused = sound.play()[0];
    const stopped = sound.play()[0];
    const unplayed = sound.preplay()[0];

    paused.pause();
    stopped.stop();
    sound.resume();

    expect(paused.isPlaying).toBe(true);
    expect(stopped.isPlaying).toBe(false);
    expect(unplayed.isPlaying).toBe(false);
  });

  it("stops all playbacks when sound is stopped", () => {
    const playbacks1 = sound.play();
    const playbacks2 = sound.play();
    expect(sound.playbacks.length).toBe(2);

    sound.stop();
    expect(sound.isPlaying).toBe(false);
    expect(playbacks1[0].isPlaying).toBe(false);
    expect(playbacks2[0].isPlaying).toBe(false);
  });

  it("removes playback from sound when it ends naturally", () => {
    const playbacks = sound.play();
    const playback = playbacks[0];
    expect(sound.playbacks.length).toBe(1);
    expect(sound.playbacks).toContain(playback);

    // Simulate natural end by triggering loopEnded
    playback.loopEnded();

    expect(sound.playbacks.length).toBe(0);
    expect(sound.playbacks).not.toContain(playback);
  });

  it("only removes the ended playback, not others", () => {
    const p1 = sound.play()[0];
    const p2 = sound.play()[0];
    expect(sound.playbacks.length).toBe(2);

    // Simulate p1 ending naturally
    p1.loopEnded();

    expect(sound.playbacks.length).toBe(1);
    expect(sound.playbacks).not.toContain(p1);
    expect(sound.playbacks).toContain(p2);
    expect(p2.isPlaying).toBe(true);
  });

  it("does not remove playback while it is still looping", () => {
    sound.loop(2);
    const playback = sound.play()[0];
    expect(sound.playbacks.length).toBe(1);

    // First loop end — should keep playing
    playback.loopEnded();
    expect(sound.playbacks.length).toBe(1);
    expect(sound.playbacks).toContain(playback);
    expect(playback.isPlaying).toBe(true);

    // Second loop end — should keep playing
    playback.loopEnded();
    expect(sound.playbacks.length).toBe(1);
    expect(sound.playbacks).toContain(playback);
    expect(playback.isPlaying).toBe(true);

    // Third loopEnded — loops exhausted, should be removed
    playback.loopEnded();
    expect(sound.playbacks.length).toBe(0);
    expect(playback.isPlaying).toBe(false);
  });

  it("does not remove playback when looping infinitely", () => {
    sound.loop("infinite");
    const playback = sound.play()[0];
    expect(sound.playbacks.length).toBe(1);

    // Many loop ends — should never be removed
    for (let i = 0; i < 10; i++) {
      playback.loopEnded();
      expect(sound.playbacks.length).toBe(1);
      expect(sound.playbacks).toContain(playback);
      expect(playback.isPlaying).toBe(true);
    }
  });

  it("retains an explicitly stopped playback until the next preplay or Sound.stop", () => {
    const playback = sound.play()[0];
    expect(sound.playbacks.length).toBe(1);

    // Explicit stop on the playback — does NOT auto-remove
    playback.stop();
    expect(playback.isPlaying).toBe(false);
    // The next preplay reaps it; Sound.stop() also clears the collection
    expect(sound.playbacks.length).toBe(1);
  });

  it("removes multiple playbacks independently as each ends naturally", () => {
    const p1 = sound.play()[0];
    const p2 = sound.play()[0];
    const p3 = sound.play()[0];
    expect(sound.playbacks.length).toBe(3);

    p2.loopEnded();
    expect(sound.playbacks.length).toBe(2);
    expect(sound.playbacks).toContain(p1);
    expect(sound.playbacks).not.toContain(p2);
    expect(sound.playbacks).toContain(p3);

    p1.loopEnded();
    expect(sound.playbacks.length).toBe(1);
    expect(sound.playbacks).toContain(p3);

    p3.loopEnded();
    expect(sound.playbacks.length).toBe(0);
  });

  it("manages multiple playbacks correctly", () => {
    const playbacks1 = sound.play();
    const playbacks2 = sound.play();
    expect(sound.playbacks.length).toBe(2);
    expect(sound.isPlaying).toBe(true);

    playbacks1[0].stop();
    expect(sound.isPlaying).toBe(true); // Still playing because of playbacks2
    expect(playbacks1[0].isPlaying).toBe(false);
    expect(playbacks2[0].isPlaying).toBe(true);

    playbacks2[0].stop();
    expect(sound.isPlaying).toBe(false); // All playbacks stopped
  });

  it("applies volume changes to all playbacks", () => {
    const playbacks1 = sound.play();
    const playbacks2 = sound.play();

    sound.volume = 0.5;
    expect(playbacks1[0].volume).toBe(0.5);
    expect(playbacks2[0].volume).toBe(0.5);
  });

  it("applies playback rate changes to all playbacks", () => {
    const playbacks1 = sound.play();
    const playbacks2 = sound.play();

    sound.playbackRate = 1.5;
    expect(playbacks1[0].playbackRate).toBe(1.5);
    expect(playbacks2[0].playbackRate).toBe(1.5);
  });

  it("handles looping correctly", () => {
    sound.loop(2);
    const playbacks = sound.play();
    expect(playbacks[0].loopCount).toBe(2);

    // Simulate loop completion
    vi.spyOn(playbacks[0], "loopEnded");
    playbacks[0].loopEnded();
    expect(playbacks[0].currentLoop).toBe(1);
    playbacks[0].loopEnded();
    expect(playbacks[0].currentLoop).toBe(2);
    playbacks[0].loopEnded();
    expect(playbacks[0].isPlaying).toBe(false);
  });
});

describe("Sound cloning", () => {
  let originalSound: Sound;
  let buffer: AudioBuffer;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    originalSound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain(), "buffer", "HRTF");
    originalSound.volume = 0.8;
    originalSound.playbackRate = 1.2;
    originalSound.position = [1, 2, 3];
    originalSound.loop(2);
    originalSound.addFilter(audioContextMock.createBiquadFilter());
  });

  afterEach(() => {
    if (originalSound) {
      originalSound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("clones a Sound instance with default settings", () => {
    const clonedSound = originalSound.clone();

    expect(clonedSound).not.toBe(originalSound);
    expect(clonedSound.url).toBe(originalSound.url);
    expect(clonedSound.buffer).toBe(originalSound.buffer);
    expect(clonedSound.context).toBe(originalSound.context);
    expect(clonedSound.soundType).toBe(originalSound.soundType);
    expect(clonedSound.panType).toBe(originalSound.panType);
    expect(clonedSound.volume).toBe(originalSound.volume);
    expect(clonedSound.playbackRate).toBe(originalSound.playbackRate);
    expect(clonedSound.position).toEqual(originalSound.position);
    expect(clonedSound.stereoPan).toBe(originalSound.stereoPan);
    expect(clonedSound.loopCount).toBe(originalSound.loopCount);
    expect(clonedSound.filters.length).toBe(originalSound.filters.length);
  });

  it.each([
    "omitted",
    "empty",
    "replacement",
  ] as const)("applies %s clone filters to new playbacks without changing the original", (mode) => {
    const originalFilter = originalSound.filters[0];
    originalFilter.frequency.value = 800;
    const [originalPlayback] = originalSound.play();
    const originalPlaybackFilter = originalPlayback.filters[0];
    const replacement = audioContextMock.createBiquadFilter();
    replacement.frequency.value = 2400;
    const expectedFilters = mode === "omitted" ? [originalFilter] : mode === "empty" ? [] : [replacement];
    const clone = originalSound.clone(mode === "omitted" ? {} : { filters: expectedFilters });

    try {
      expect(clone.filters).toEqual(expectedFilters);
      const [playback] = clone.preplay();
      expect(playback.filters).toHaveLength(expectedFilters.length);
      for (const [index, filter] of expectedFilters.entries()) {
        expect(playback.filters[index]).not.toBe(filter);
        expect(playback.filters[index].frequency.value).toBe(filter.frequency.value);
      }
      expect(clone.buffer).toBe(buffer);
      expect(originalSound.filters).toEqual([originalFilter]);
      expect(originalSound.playbacks).toEqual([originalPlayback]);
      expect(originalPlayback.isPlaying).toBe(true);
      expect(originalPlayback.filters).toHaveLength(1);
      expect(originalPlayback.filters[0]).toBe(originalPlaybackFilter);
      expect(originalPlaybackFilter.frequency.value).toBe(800);
    } finally {
      clone.cleanup();
    }
  });

  it("clones a Sound instance with overridden volume", () => {
    const clonedSound = originalSound.clone({ volume: 0.5 });

    expect(clonedSound.volume).toBe(0.5);
    expect(clonedSound.volume).not.toBe(originalSound.volume);
  });

  it("clones a Sound instance with overridden playbackRate", () => {
    const clonedSound = originalSound.clone({ playbackRate: 1.5 });

    expect(clonedSound.playbackRate).toBe(1.5);
    expect(clonedSound.playbackRate).not.toBe(originalSound.playbackRate);
  });

  it("clones a Sound instance with overridden position", () => {
    const clonedSound = originalSound.clone({ position: [4, 5, 6] });

    expect(clonedSound.position).toEqual([4, 5, 6]);
    expect(clonedSound.position).not.toEqual(originalSound.position);
  });

  it("clones a Sound instance with overridden stereoPan", () => {
    const clonedSound = originalSound.clone({
      panType: "stereo",
      stereoPan: -0.5,
    });

    expect(clonedSound.stereoPan).toBe(-0.5);
    expect(clonedSound.stereoPan).not.toBe(originalSound.stereoPan);
  });

  it("clones a Sound instance with overridden loopCount", () => {
    const clonedSound = originalSound.clone({ loopCount: "infinite" });

    expect(clonedSound.loopCount).toBe("infinite");
    expect(clonedSound.loopCount).not.toBe(originalSound.loopCount);
  });

  it("clones a Sound instance with overridden panType", () => {
    const clonedSound = originalSound.clone({ panType: "stereo" });

    expect(clonedSound.panType).toBe("stereo");
    expect(clonedSound.panType).not.toBe(originalSound.panType);
  });

  it("clones a Sound instance with overridden filters", () => {
    const newFilter = audioContextMock.createBiquadFilter();
    const clonedSound = originalSound.clone({ filters: [newFilter] });

    expect(clonedSound.filters.length).toBe(1);
    expect(clonedSound.filters[0]).toBe(newFilter);
    expect(clonedSound.filters).not.toEqual(originalSound.filters);
  });

  it("clones a Sound instance with multiple overrides", () => {
    const clonedSound = originalSound.clone({
      volume: 0.3,
      playbackRate: 0.8,
      stereoPan: 0.2,
      loopCount: 5,
      panType: "stereo",
    });

    expect(clonedSound.volume).toBe(0.3);
    expect(clonedSound.playbackRate).toBe(0.8);
    expect(clonedSound.stereoPan).toBe(0.2);
    expect(clonedSound.loopCount).toBe(5);
    expect(clonedSound.panType).toBe("stereo");
  });
});

describe("Sound class", () => {
  let sound: Sound;
  let buffer: AudioBuffer;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("is created with correct properties", () => {
    expect(sound.url).toBe("test-url");
    expect(sound.buffer).toBe(buffer);
    expect(sound.context).toBe(audioContextMock);
    expect(sound.soundType).toBe("buffer");
    expect(sound.panType).toBe("HRTF");
  });

  it("can play and stop a sound", async () => {
    const playbacks = sound.play();
    expect(playbacks.length).toBeGreaterThan(0);
    expect(playbacks[0].isPlaying).toBe(true);
    sound.stop();
    expect(playbacks[0].isPlaying).toBe(false);
  });

  it("can pause and resume a sound", async () => {
    const playbacks = sound.play();
    sound.pause();
    expect(playbacks[0].isPlaying).toBe(false);
    sound.playbacks[0].play();
    expect(playbacks[0].isPlaying).toBe(true);
  });

  it("can set and get volume", () => {
    sound.volume = 0.5;
    expect(sound.volume).toBe(0.5);
  });

  it("can set and get playbackRate", () => {
    sound.playbackRate = 0.75;
    expect(sound.playbackRate).toBe(0.75);
  });

  it("can add and remove filters", () => {
    const filter = audioContextMock.createBiquadFilter();
    sound.addFilter(filter);
    expect(sound.filters.length).toBe(1);
    sound.removeFilter(filter);
    expect(sound.filters.length).toBe(0);
  });

  it("does not expose obsolete bulk filter helpers", () => {
    expect("applyFilters" in sound).toBe(false);
    expect("removeFilters" in sound).toBe(false);
  });

  it("removeFilter uses object identity, not property comparison", () => {
    // This test catches the original bug where filters were compared by properties
    // Create two filters with identical properties but different object identities
    const filter1 = audioContextMock.createBiquadFilter();
    filter1.type = "lowpass";
    filter1.frequency.value = 1000;
    filter1.Q.value = 1;
    filter1.gain.value = 0;

    const filter2 = audioContextMock.createBiquadFilter();
    filter2.type = "lowpass";
    filter2.frequency.value = 1000;
    filter2.Q.value = 1;
    filter2.gain.value = 0;

    // Add both filters
    sound.addFilter(filter1);
    sound.addFilter(filter2);
    expect(sound.filters.length).toBe(2);

    // Remove filter1 - should only remove filter1, not filter2
    sound.removeFilter(filter1);
    expect(sound.filters.length).toBe(1);
    expect(sound.filters[0]).toBe(filter2);
  });

  it("removes correct filter when multiple same-type filters exist", () => {
    // Create multiple lowpass filters with different frequencies
    const lowpass1 = audioContextMock.createBiquadFilter();
    lowpass1.type = "lowpass";
    lowpass1.frequency.value = 500;

    const lowpass2 = audioContextMock.createBiquadFilter();
    lowpass2.type = "lowpass";
    lowpass2.frequency.value = 1000;

    const lowpass3 = audioContextMock.createBiquadFilter();
    lowpass3.type = "lowpass";
    lowpass3.frequency.value = 2000;

    sound.addFilter(lowpass1);
    sound.addFilter(lowpass2);
    sound.addFilter(lowpass3);
    expect(sound.filters.length).toBe(3);

    // Remove the middle filter
    sound.removeFilter(lowpass2);
    expect(sound.filters.length).toBe(2);
    expect(sound.filters[0]).toBe(lowpass1);
    expect(sound.filters[1]).toBe(lowpass3);
  });

  it("addFilter does NOT propagate to existing playbacks", () => {
    // Create playbacks first
    const playback1 = sound.preplay()[0];
    const playback2 = sound.preplay()[0];

    expect(playback1.filters.length).toBe(0);
    expect(playback2.filters.length).toBe(0);

    // Add filter to the sound AFTER playbacks created
    const filter = audioContextMock.createBiquadFilter();
    sound.addFilter(filter);

    // Verify filter is on the sound
    expect(sound.filters.length).toBe(1);
    expect(sound.filters[0]).toBe(filter);

    // Verify filter did NOT propagate to existing playbacks (they are independent)
    expect(playback1.filters.length).toBe(0);
    expect(playback2.filters.length).toBe(0);
  });

  it("new playbacks get cloned filters with same settings", () => {
    // Add filters to the sound first
    const filter1 = audioContextMock.createBiquadFilter();
    filter1.type = "lowpass";
    filter1.frequency.value = 1000;
    filter1.Q.value = 2;
    filter1.gain.value = 5;

    const filter2 = audioContextMock.createBiquadFilter();
    filter2.type = "highpass";
    filter2.frequency.value = 500;

    sound.addFilter(filter1);
    sound.addFilter(filter2);

    expect(sound.filters.length).toBe(2);

    // Create new playback after filters were added
    const playback = sound.preplay()[0];

    // Verify the new playback has both filters
    expect(playback.filters.length).toBe(2);

    // Verify filters are CLONES (different instances, same settings)
    expect(playback.filters[0]).not.toBe(filter1);
    expect(playback.filters[0].type).toBe(filter1.type);
    expect(playback.filters[0].frequency.value).toBe(filter1.frequency.value);
    expect(playback.filters[0].Q.value).toBe(filter1.Q.value);
    expect(playback.filters[0].gain.value).toBe(filter1.gain.value);

    expect(playback.filters[1]).not.toBe(filter2);
    expect(playback.filters[1].type).toBe(filter2.type);
    expect(playback.filters[1].frequency.value).toBe(filter2.frequency.value);
  });

  it("removeFilter does NOT affect existing playbacks", () => {
    // Add filters
    const filter1 = audioContextMock.createBiquadFilter();
    const filter2 = audioContextMock.createBiquadFilter();
    sound.addFilter(filter1);
    sound.addFilter(filter2);

    // Create playbacks - they get clones of both filters
    const playback1 = sound.preplay()[0];
    const playback2 = sound.preplay()[0];

    expect(playback1.filters.length).toBe(2);
    expect(playback2.filters.length).toBe(2);

    // Remove one filter from sound
    sound.removeFilter(filter1);

    // Verify filter removed from sound
    expect(sound.filters.length).toBe(1);
    expect(sound.filters[0]).toBe(filter2);

    // Verify existing playbacks are UNCHANGED (they have clones, not shared instances)
    expect(playback1.filters.length).toBe(2);
    expect(playback2.filters.length).toBe(2);
  });

  it("removing non-existent filter throws error", () => {
    const filter1 = audioContextMock.createBiquadFilter();
    const filter2 = audioContextMock.createBiquadFilter();

    sound.addFilter(filter1);
    expect(sound.filters.length).toBe(1);

    // Try to remove a filter that was never added
    expect(() => sound.removeFilter(filter2)).toThrow("Cannot remove filter that was never added to this container");

    // Verify original filter still exists
    expect(sound.filters.length).toBe(1);
    expect(sound.filters[0]).toBe(filter1);
  });

  it("prevents adding same filter instance twice", () => {
    const filter = audioContextMock.createBiquadFilter();

    sound.addFilter(filter);
    expect(sound.filters.length).toBe(1);

    // Try to add the same instance again - should throw
    expect(() => sound.addFilter(filter)).toThrow("Cannot add the same filter instance twice");

    // Verify filter was not added again
    expect(sound.filters.length).toBe(1);
  });

  it("allows adding two different filter instances with identical settings", () => {
    // Create two filters with identical settings but different instances
    const filter1 = audioContextMock.createBiquadFilter();
    filter1.type = "lowpass";
    filter1.frequency.value = 1000;
    filter1.Q.value = 1;
    filter1.gain.value = 0;

    const filter2 = audioContextMock.createBiquadFilter();
    filter2.type = "lowpass";
    filter2.frequency.value = 1000;
    filter2.Q.value = 1;
    filter2.gain.value = 0;

    // Both should be added successfully (duplicate prevention checks identity, not values)
    sound.addFilter(filter1);
    sound.addFilter(filter2);

    expect(sound.filters.length).toBe(2);
    expect(sound.filters[0]).toBe(filter1);
    expect(sound.filters[1]).toBe(filter2);
  });

  test("A sound loops the correct number of times", async () => {
    const buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    const sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
    const playbacks = sound.play();
    const playback = playbacks[0];
    expect(playback.isPlaying).toBe(true);

    // Set loop count to 2 (play 3 times in total)
    playback.loop(2);
    expect(playback.loopCount).toBe(2);
    expect(playback.currentLoop).toBe(0);

    // Simulate the end of playback to trigger looping
    playback.loopEnded(); // First play (currentLoop becomes 1)
    expect(playback.isPlaying).toBe(true);
    expect(playback.currentLoop).toBe(1);

    playback.loopEnded(); // Second play (currentLoop becomes 2)
    expect(playback.isPlaying).toBe(true);
    expect(playback.currentLoop).toBe(2);

    playback.loopEnded(); // Third play (should stop now)
    expect(playback.isPlaying).toBe(false);
    expect(playback.currentLoop).toBe(3);

    // Test with loop count 0 (play once, don't loop)
    playback.loop(0);
    playback.play();
    expect(playback.isPlaying).toBe(true);
    playback.loopEnded();
    expect(playback.isPlaying).toBe(false);
    expect(playback.currentLoop).toBe(1);
  });

  it("can stop an infinitely-looped sound", async () => {
    const buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    const sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
    const playbacks = sound.play();
    const playback = playbacks[0];

    // Set the sound to loop infinitely
    playback.loop("infinite");
    expect(playback.loopCount).toBe("infinite");
    expect(playback.isPlaying).toBe(true);

    // Stop the playback
    playback.stop();

    // Ensure the playback is stopped
    expect(playback.isPlaying).toBe(false);
  });

  it("can transition a looping sound to non-looping and vice versa", async () => {
    const buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    const sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
    const playbacks = sound.play();
    const playback = playbacks[0];

    // Set the sound to loop infinitely
    playback.loop("infinite");
    expect(playback.loopCount).toBe("infinite");

    // Simulate the end of playback
    playback.loopEnded();
    expect(playback.isPlaying).toBe(true);

    // Change to non-looping
    playback.loop(0);

    // Simulate the end of playback
    playback.loopEnded();
    expect(playback.currentLoop).toBe(1);
    expect(playback.isPlaying).toBe(false);

    // Set back to looping
    playback.loop(2);
    expect(playback.loopCount).toBe(2);

    // Play again and simulate two loop cycles
    playback.play();
    playback.loopEnded(); // First loop
    expect(playback.isPlaying).toBe(true);
    playback.loopEnded(); // Second loop
    expect(playback.isPlaying).toBe(true);
    playback.loopEnded(); // Should stop after second loop
    expect(playback.isPlaying).toBe(false);
  });

  it("can safely stop a sound twice, then play it, and stop it again", async () => {
    const buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    const sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
    // Create and stop the sound twice
    sound.play();
    sound.stop();
    sound.stop();
    // Ensure the sound is not playing
    expect(sound.isPlaying).toBe(false);
    // Play the sound again
    sound.play();
    // Ensure the sound is playing
    expect(sound.isPlaying).toBe(true);
    // Stop the sound
    sound.stop();
    // Ensure the sound is not playing
    expect(sound.isPlaying).toBe(false);
  });
  it("ensures isPlaying is set to false after a sound ends naturally", async () => {
    const buffer = new AudioBuffer({ length: 1, sampleRate: 44100 });
    const sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());
    const playbacks = sound.play();
    const playback = playbacks[0];
    expect(playback.isPlaying).toBe(true);

    // Simulate the end of playback
    playback.loopEnded();

    // The sound should not be playing after it ends
    expect(playback.isPlaying).toBe(false);
  });
});

describe("Loading Events", () => {
  let mockCallbacks: any;

  beforeEach(() => {
    mockCallbacks = {
      onLoadingStart: vi.fn(),
      onLoadingProgress: vi.fn(),
      onLoadingComplete: vi.fn(),
      onLoadingError: vi.fn(),
    };
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cacophony.clearMemoryCache();
  });

  it("should emit loading start event when beginning to load audio", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(1024)),
      headers: new Map(),
    });

    const audioContextDecodeAudioData = vi.fn().mockResolvedValue(new AudioBuffer({ length: 100, sampleRate: 44100 }));
    audioContextMock.decodeAudioData = audioContextDecodeAudioData;

    cacophony.on("loadingStart", mockCallbacks.onLoadingStart);
    await cacophony.createSound("test-url.mp3");

    expect(mockCallbacks.onLoadingStart).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url.mp3",
        timestamp: expect.any(Number),
      }),
    );
  });

  it("should emit loading progress events during fetch with progress info", async () => {
    const mockReadableStream = {
      getReader: () => ({
        read: vi
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new Uint8Array(512),
          })
          .mockResolvedValueOnce({
            done: false,
            value: new Uint8Array(512),
          })
          .mockResolvedValueOnce({
            done: true,
            value: undefined,
          }),
      }),
    };

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      body: mockReadableStream,
      headers: new Map([["content-length", "1024"]]),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(1024)),
    });

    const audioContextDecodeAudioData = vi.fn().mockResolvedValue(new AudioBuffer({ length: 100, sampleRate: 44100 }));
    audioContextMock.decodeAudioData = audioContextDecodeAudioData;

    cacophony.on("loadingProgress", mockCallbacks.onLoadingProgress);
    await cacophony.createSound("test-url.mp3");

    expect(mockCallbacks.onLoadingProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url.mp3",
        loaded: expect.any(Number),
        total: 1024,
        progress: expect.any(Number),
        timestamp: expect.any(Number),
      }),
    );
  });

  it("should emit loading complete event on successful load", async () => {
    const buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(1024)),
      headers: new Map(),
    });

    const audioContextDecodeAudioData = vi.fn().mockResolvedValue(buffer);
    audioContextMock.decodeAudioData = audioContextDecodeAudioData;

    cacophony.on("loadingComplete", mockCallbacks.onLoadingComplete);
    await cacophony.createSound("test-url.mp3");

    expect(mockCallbacks.onLoadingComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url.mp3",
        duration: expect.any(Number),
        size: 1024,
        timestamp: expect.any(Number),
      }),
    );
  });

  it("should emit loading error event on network failure", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("Network error"));

    cacophony.on("loadingError", mockCallbacks.onLoadingError);
    await expect(cacophony.createSound("test-url.mp3")).rejects.toThrow("Network error");

    expect(mockCallbacks.onLoadingError).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url.mp3",
        error: expect.any(Error),
        errorType: "network",
        timestamp: expect.any(Number),
      }),
    );
  });

  it("should emit loading error event on decode failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(1024)),
      headers: new Map(),
    });

    const audioContextDecodeAudioData = vi.fn().mockRejectedValue(new Error("Invalid audio format"));
    audioContextMock.decodeAudioData = audioContextDecodeAudioData;

    cacophony.on("loadingError", mockCallbacks.onLoadingError);
    await expect(cacophony.createSound("test-url.mp3")).rejects.toThrow("Invalid audio format");

    expect(mockCallbacks.onLoadingError).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url.mp3",
        error: expect.any(Error),
        errorType: "decode",
        timestamp: expect.any(Number),
      }),
    );
  });

  it("should emit loading error event on abort", async () => {
    const controller = new AbortController();

    global.fetch = vi.fn().mockImplementation(() => {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    });

    setTimeout(() => controller.abort(), 10);

    cacophony.on("loadingError", mockCallbacks.onLoadingError);
    await expect(cacophony.createSound("test-url.mp3", undefined, undefined, controller.signal)).rejects.toThrow(
      "Aborted",
    );

    expect(mockCallbacks.onLoadingError).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url.mp3",
        error: expect.any(DOMException),
        errorType: "abort",
        timestamp: expect.any(Number),
      }),
    );
  });
});

describe("Sound Error Events", () => {
  let sound: Sound;
  let buffer: AudioBuffer;
  let mockCallbacks: any;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain());

    mockCallbacks = {
      onSoundError: vi.fn(),
      onError: vi.fn(),
    };
    vi.restoreAllMocks();
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
  });

  it("should emit soundError event on sound loading failures", async () => {
    const loadError = new Error("Failed to load sound");

    sound.on("soundError", mockCallbacks.onSoundError);

    // Simulate load error
    await sound.emitAsync("soundError", {
      url: "test-url",
      error: loadError,
      errorType: "load",
      timestamp: Date.now(),
      recoverable: false,
    });

    expect(mockCallbacks.onSoundError).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url",
        error: loadError,
        errorType: "load",
        timestamp: expect.any(Number),
        recoverable: false,
      }),
    );
  });

  it("should emit soundError event on playback initialization failures", async () => {
    const playbackError = new Error("Failed to initialize playback");

    sound.on("soundError", mockCallbacks.onSoundError);

    // Simulate playback error
    await sound.emitAsync("soundError", {
      url: "test-url",
      error: playbackError,
      errorType: "playback",
      timestamp: Date.now(),
      recoverable: true,
    });

    expect(mockCallbacks.onSoundError).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url",
        error: playbackError,
        errorType: "playback",
        timestamp: expect.any(Number),
        recoverable: true,
      }),
    );
  });

  it("should emit soundError event on context-related failures", async () => {
    const contextError = new Error("AudioContext is not available");

    sound.on("soundError", mockCallbacks.onSoundError);

    // Simulate context error
    await sound.emitAsync("soundError", {
      error: contextError,
      errorType: "context",
      timestamp: Date.now(),
      recoverable: false,
    });

    expect(mockCallbacks.onSoundError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: contextError,
        errorType: "context",
        timestamp: expect.any(Number),
        recoverable: false,
      }),
    );
  });

  it("should emit soundError event on unknown sound failures", async () => {
    const unknownError = new Error("Unknown sound error");

    sound.on("soundError", mockCallbacks.onSoundError);

    // Simulate unknown error
    await sound.emitAsync("soundError", {
      url: "test-url",
      error: unknownError,
      errorType: "unknown",
      timestamp: Date.now(),
      recoverable: true,
    });

    expect(mockCallbacks.onSoundError).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "test-url",
        error: unknownError,
        errorType: "unknown",
        timestamp: expect.any(Number),
        recoverable: true,
      }),
    );
  });

  it("should propagate playback errors as sound errors", async () => {
    const playbacks = sound.play();
    const playback = playbacks[0];
    const playbackError = new Error("Playback source failed");

    sound.on("soundError", mockCallbacks.onSoundError);

    // Simulate playback error propagating to sound
    await playback.emitAsync("error", {
      error: playbackError,
      errorType: "source",
      timestamp: Date.now(),
      recoverable: true,
    });

    // Should trigger soundError with playback errorType
    expect(mockCallbacks.onSoundError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: playbackError,
        errorType: "playback",
        recoverable: true,
      }),
    );
  });

  it("should handle error event inheritance from BaseAudioEvents", async () => {
    const baseError = new Error("Base audio error");

    sound.on("error", mockCallbacks.onError);

    // Emit base error event
    await sound.emitAsync("error", {
      error: baseError,
      errorType: "context",
      timestamp: Date.now(),
      recoverable: false,
    });

    expect(mockCallbacks.onError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: baseError,
        errorType: "context",
        timestamp: expect.any(Number),
        recoverable: false,
      }),
    );
  });

  it("should handle multiple error event listeners", async () => {
    const mockCallback2 = vi.fn();
    const testError = new Error("Test sound error");

    sound.on("soundError", mockCallbacks.onSoundError);
    sound.on("soundError", mockCallback2);

    // Emit error
    await sound.emitAsync("soundError", {
      url: "test-url",
      error: testError,
      errorType: "load",
      timestamp: Date.now(),
      recoverable: false,
    });

    expect(mockCallbacks.onSoundError).toHaveBeenCalledTimes(1);
    expect(mockCallback2).toHaveBeenCalledTimes(1);

    // Both should receive the same error event
    expect(mockCallbacks.onSoundError).toHaveBeenCalledWith(
      expect.objectContaining({
        error: testError,
        errorType: "load",
      }),
    );
    expect(mockCallback2).toHaveBeenCalledWith(
      expect.objectContaining({
        error: testError,
        errorType: "load",
      }),
    );
  });
});

// --- Cycle 6: Container propagation tests ---

describe("Sound fade propagation", () => {
  let sound: Sound;
  let buffer: AudioBuffer;

  beforeEach(async () => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = await cacophony.createSound(buffer);
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("fadeTo propagates to all playbacks", () => {
    const playbacks1 = sound.play();
    const playbacks2 = sound.play();
    const pb1 = playbacks1[0];
    const pb2 = playbacks2[0];

    sound.fadeTo(0.5, 500);

    const gain1 = pb1.gainNode!.gain;
    const gain2 = pb2.gainNode!.gain;
    // Both playbacks should have had setValueAtTime and linearRampToValueAtTime called
    expect(gain1.setValueAtTime.callCount).toBeGreaterThan(0);
    expect(gain1.linearRampToValueAtTime.callCount).toBeGreaterThan(0);
    expect(gain2.setValueAtTime.callCount).toBeGreaterThan(0);
    expect(gain2.linearRampToValueAtTime.callCount).toBeGreaterThan(0);
  });

  it("fadeIn propagates to all playbacks", () => {
    const playbacks1 = sound.play();
    const playbacks2 = sound.play();
    const pb1 = playbacks1[0];
    const pb2 = playbacks2[0];

    sound.fadeIn(500);

    const gain1 = pb1.gainNode!.gain;
    const gain2 = pb2.gainNode!.gain;
    // Each playback should have setValueAtTime(0.0001, ...) and a linear ramp
    expect(gain1.setValueAtTime.args.some((args: number[]) => args[0] === 0.0001)).toBe(true);
    expect(gain1.linearRampToValueAtTime.callCount).toBeGreaterThan(0);
    expect(gain2.setValueAtTime.args.some((args: number[]) => args[0] === 0.0001)).toBe(true);
    expect(gain2.linearRampToValueAtTime.callCount).toBeGreaterThan(0);
  });

  it("fadeOut propagates to all playbacks", () => {
    const playbacks1 = sound.play();
    const playbacks2 = sound.play();
    const pb1 = playbacks1[0];
    const pb2 = playbacks2[0];

    sound.fadeOut(500);

    const gain1 = pb1.gainNode!.gain;
    const gain2 = pb2.gainNode!.gain;
    // Each playback should have a linear ramp to 0
    const lastCall1 = gain1.linearRampToValueAtTime.args[gain1.linearRampToValueAtTime.callCount - 1];
    const lastCall2 = gain2.linearRampToValueAtTime.args[gain2.linearRampToValueAtTime.callCount - 1];
    expect(lastCall1[0]).toBe(0);
    expect(lastCall2[0]).toBe(0);
  });

  it("stopWithFade fades out all playbacks then stops", async () => {
    const playbacks1 = sound.play();
    const playbacks2 = sound.play();
    const pb1 = playbacks1[0];
    const pb2 = playbacks2[0];

    const promise = sound.stopWithFade(500);

    // Both playbacks should still be playing during fade
    expect(pb1.isPlaying).toBe(true);
    expect(pb2.isPlaying).toBe(true);

    // Advance timers to complete the fade
    vi.advanceTimersByTime(500);
    await promise;

    // Now both should be stopped
    expect(pb1.isPlaying).toBe(false);
    expect(pb2.isPlaying).toBe(false);
  });
});

// --- Cycle 7: Sound.play with fade options ---

describe("Sound.play with fade options", () => {
  let sound: Sound;
  let buffer: AudioBuffer;

  beforeEach(async () => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = await cacophony.createSound(buffer);
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("play() without options works as before", () => {
    const playbacks = sound.play();
    expect(playbacks.length).toBe(1);
    expect(playbacks[0].isPlaying).toBe(true);
  });

  it("play({ fadeIn: 1000 }) calls fadeIn on each playback", () => {
    const playbacks = sound.play({ fadeIn: 1000 });
    const pb = playbacks[0];
    const gain = pb.gainNode!.gain;

    // fadeIn should have set gain to near-zero then scheduled a ramp
    expect(gain.setValueAtTime.args.some((args: number[]) => args[0] === 0.0001)).toBe(true);
    expect(gain.linearRampToValueAtTime.callCount).toBeGreaterThan(0);
  });

  it("play({ fadeOut: 500 }) calls configureFadeOut on each playback", () => {
    const playbacks = sound.play({ fadeOut: 500 });
    const pb = playbacks[0];

    expect(pb._fadeOutConfig).toBeDefined();
    expect(pb._fadeOutConfig!.duration).toBe(500);
  });

  it("play({ fadeIn: 1000, fadeType: 'exponential' }) passes type through", () => {
    const playbacks = sound.play({ fadeIn: 1000, fadeType: "exponential" });
    const pb = playbacks[0];
    const gain = pb.gainNode!.gain;

    // Should have used exponentialRampToValueAtTime
    expect(gain.exponentialRampToValueAtTime.callCount).toBeGreaterThan(0);
  });

  it("play({ fadeIn: 1000, fadeInPerLoop: true }) passes perLoop through", () => {
    const playbacks = sound.play({ fadeIn: 1000, fadeInPerLoop: true });
    const pb = playbacks[0];

    expect(pb._fadeInConfig).toBeDefined();
    expect(pb._fadeInConfig!.perLoop).toBe(true);
  });

  it("play({ fadeIn: 1000, fadeOut: 500 }) configures both", () => {
    const playbacks = sound.play({ fadeIn: 1000, fadeOut: 500 });
    const pb = playbacks[0];
    const gain = pb.gainNode!.gain;

    // fadeIn was applied
    expect(gain.setValueAtTime.args.some((args: number[]) => args[0] === 0.0001)).toBe(true);
    expect(gain.linearRampToValueAtTime.callCount).toBeGreaterThan(0);

    // fadeOut config was stored
    expect(pb._fadeOutConfig).toBeDefined();
    expect(pb._fadeOutConfig!.duration).toBe(500);
  });
});

describe("Sound FinalizationRegistry wire-up", () => {
  let buffer: AudioBuffer;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("registers newly constructed Sounds with Cacophony for automatic cleanup", () => {
    const registerSpy = vi.spyOn(cacophony, "registerSoundForCleanup");
    const sound = new Sound(
      "test-url",
      buffer,
      audioContextMock,
      audioContextMock.createGain(),
      "buffer",
      "HRTF",
      cacophony,
    );
    expect(registerSpy).toHaveBeenCalledTimes(1);
    const [target, holdings, token] = registerSpy.mock.calls[0];
    expect(target).toBe(sound);
    expect(holdings).toEqual({ sources: [], gainNodes: [], mediaElements: [] });
    expect(token).toBeTypeOf("object");
    expect(token).not.toBe(sound); // decoupled from the target
  });

  it("populates cleanup holdings when playbacks are created", () => {
    const registerSpy = vi.spyOn(cacophony, "registerSoundForCleanup");
    const sound = new Sound(
      "test-url",
      buffer,
      audioContextMock,
      audioContextMock.createGain(),
      "buffer",
      "HRTF",
      cacophony,
    );
    const [, holdings] = registerSpy.mock.calls[0];

    expect(holdings.sources.length).toBe(0);
    expect(holdings.gainNodes.length).toBe(0);

    // Each playback holds its volume node and its output node.
    sound.preplay();
    expect(holdings.sources.length).toBe(1);
    expect(holdings.gainNodes.length).toBe(2);

    sound.preplay();
    expect(holdings.sources.length).toBe(2);
    expect(holdings.gainNodes.length).toBe(4);
  });

  it("unregisters from the cleanup registry on explicit cleanup()", () => {
    const registerSpy = vi.spyOn(cacophony, "registerSoundForCleanup");
    const unregisterSpy = vi.spyOn(cacophony, "unregisterSoundCleanup");
    const sound = new Sound(
      "test-url",
      buffer,
      audioContextMock,
      audioContextMock.createGain(),
      "buffer",
      "HRTF",
      cacophony,
    );
    const registrationToken = registerSpy.mock.calls[0][2];

    sound.preplay();
    sound.cleanup();

    expect(unregisterSpy).toHaveBeenCalledTimes(1);
    expect(unregisterSpy.mock.calls[0][0]).toBe(registrationToken);
  });

  it("clears holdings on stop() so repeated play/stop does not grow memory", () => {
    const registerSpy = vi.spyOn(cacophony, "registerSoundForCleanup");
    const sound = new Sound(
      "test-url",
      buffer,
      audioContextMock,
      audioContextMock.createGain(),
      "buffer",
      "HRTF",
      cacophony,
    );
    const [, holdings] = registerSpy.mock.calls[0];

    sound.play();
    sound.play();
    expect(holdings.sources.length).toBe(2);

    sound.stop();
    expect(holdings.sources.length).toBe(0);
    expect(holdings.gainNodes.length).toBe(0);
    expect(holdings.mediaElements.length).toBe(0);
  });
});

describe("Sound scheduled media playback rejection", () => {
  afterEach(() => {
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("rejects before allocating or retaining media playback resources", () => {
    const mediaElement = {
      load: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      onended: null,
      loop: false,
      currentTime: 0,
      duration: 10,
      playbackRate: 1,
      src: "test-url",
    } as unknown as HTMLAudioElement;
    const source = {
      mediaElement,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    const createMediaElementSource = vi.fn(() => source);
    const context = Object.create(audioContextMock) as typeof audioContextMock;
    context.createMediaElementSource = createMediaElementSource as typeof context.createMediaElementSource;
    const registerSpy = vi.spyOn(cacophony, "registerSoundForCleanup");
    const sound = new Sound(
      "test-url",
      undefined,
      context,
      audioContextMock.createGain(),
      "streaming",
      "HRTF",
      cacophony,
      mediaElement,
    );
    const [, holdings] = registerSpy.mock.calls[0];

    expect(() => sound.play({ at: 1 })).toThrow("Scheduled playback is only supported for buffer sounds");

    expect(createMediaElementSource).not.toHaveBeenCalled();
    expect(holdings).toEqual({ sources: [], gainNodes: [], mediaElements: [] });
    expect(sound.playbacks).toEqual([]);
  });
});

describe("Sound preplay failure rollback", () => {
  let sound: Sound;
  let buffer: AudioBuffer;

  beforeEach(() => {
    buffer = new AudioBuffer({ length: 100, sampleRate: 44100 });
    sound = new Sound("test-url", buffer, audioContextMock, audioContextMock.createGain(), "buffer", "HRTF", cacophony);
  });

  afterEach(() => {
    if (sound) {
      sound.stop();
    }
    cacophony.clearMemoryCache();
    vi.restoreAllMocks();
  });

  it("rolls back _holdings and playbacks when filter construction throws mid-preplay", () => {
    // Seed a filter so preplay() enters the cloning forEach branch where we
    // can inject a failure between holdings push and the listener wiring.
    sound.addFilter(audioContextMock.createBiquadFilter());

    // Capture initial state (post-add-filter, pre-preplay).
    const registerSpy = vi.spyOn(cacophony, "registerSoundForCleanup").mockImplementation(() => undefined);
    // The spy was added too late to record the constructor call above, so
    // grab holdings directly via the private field for assertion purposes.
    const holdings = (sound as any)._holdings as {
      sources: unknown[];
      gainNodes: unknown[];
      mediaElements: unknown[];
    };
    expect(holdings.sources.length).toBe(0);
    expect(holdings.gainNodes.length).toBe(0);
    expect(sound.playbacks.length).toBe(0);

    // Make the per-filter clone throw on the first call inside preplay's
    // forEach. By this point preplay has already pushed source + gainNode +
    // (no media element) into holdings and constructed the Playback.
    const realCreate = audioContextMock.createBiquadFilter.bind(audioContextMock);
    const createFilterSpy = vi
      .spyOn(audioContextMock, "createBiquadFilter")
      .mockImplementationOnce(() => {
        throw new Error("synthetic createBiquadFilter failure");
      })
      .mockImplementation(realCreate);

    // Subscribe so we can verify the error event was still emitted.
    const onSoundError = vi.fn();
    sound.on("soundError", onSoundError);

    expect(() => sound.preplay()).toThrow("synthetic createBiquadFilter failure");

    // Holdings are rolled back to pre-call lengths.
    expect(holdings.sources.length).toBe(0);
    expect(holdings.gainNodes.length).toBe(0);
    expect(holdings.mediaElements.length).toBe(0);

    // playbacks array is rolled back — the failed playback never gets added.
    expect(sound.playbacks.length).toBe(0);

    // The error path is still observable to callers (emit + rethrow).
    expect(createFilterSpy).toHaveBeenCalled();
    // emitAsync schedules a microtask; flush it.
    return Promise.resolve().then(() => {
      expect(onSoundError).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "test-url",
          errorType: "playback",
          recoverable: true,
        }),
      );
      registerSpy.mockRestore();
    });
  });

  it("does not affect prior successful playbacks when a later preplay fails", () => {
    // First preplay succeeds; second is forced to fail.
    const ok = sound.preplay();
    expect(ok.length).toBe(1);
    expect(sound.playbacks.length).toBe(1);

    const holdings = (sound as any)._holdings as {
      sources: unknown[];
      gainNodes: unknown[];
    };
    const sourcesBefore = holdings.sources.length;
    const gainsBefore = holdings.gainNodes.length;

    // Force the next createGain to throw — fails between source push and
    // gainNode push, so the source-push must also be rolled back.
    const realCreateGain = audioContextMock.createGain.bind(audioContextMock);
    vi.spyOn(audioContextMock, "createGain").mockImplementationOnce(() => {
      throw new Error("synthetic createGain failure");
    });

    expect(() => sound.preplay()).toThrow("synthetic createGain failure");

    // Holdings + playbacks are unchanged relative to before the failed call.
    expect(holdings.sources.length).toBe(sourcesBefore);
    expect(holdings.gainNodes.length).toBe(gainsBefore);
    expect(sound.playbacks.length).toBe(1);
    expect(sound.playbacks[0]).toBe(ok[0]);

    // Restore so afterEach cleanup doesn't trip the still-active mock.
    vi.mocked(audioContextMock.createGain).mockImplementation(realCreateGain);
  });

  it("unsubscribes Sound-side listeners synchronously when a playback ends naturally", () => {
    const playback = sound.play()[0];
    // White-box read of the emitter's listener map — Sound-side wiring
    // attached two `playback.on(...)` listeners plus assigned the field
    // `_loopEndCallback`. Count them before and after natural end.
    const listeners = (playback.eventEmitter as any).listeners as Record<string, Array<unknown>>;
    const endedBefore = listeners.ended?.length ?? 0;
    const errorBefore = listeners.error?.length ?? 0;
    expect(endedBefore).toBeGreaterThan(0);
    expect(errorBefore).toBeGreaterThan(0);
    expect(playback._loopEndCallback).toBeDefined();

    // Natural end: loopEnded with no loops left fires "ended". Sound tears
    // down its subscriptions during the event because TypedEventEmitter
    // preserves listener removals made inside a listener.
    playback.loopEnded();

    // One ended-listener and one error-listener removed (the ones Sound
    // registered); the loopEnd callback field was cleared.
    expect(listeners.ended?.length ?? 0).toBe(endedBefore - 1);
    expect(listeners.error?.length ?? 0).toBe(errorBefore - 1);
    expect(playback._loopEndCallback).toBeUndefined();
  });
});
