import { AudioBuffer } from "standardized-audio-context-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bus } from "./bus";
import { cacophony, expectNotReachable, expectPath } from "./setupTests";
import type { Sound } from "./sound";

describe("Sound readmission after reaping (#212)", () => {
  let sound: Sound;

  beforeEach(async () => {
    sound = await cacophony.createSound(new AudioBuffer({ length: 100, sampleRate: 44100 }));
  });

  afterEach(() => {
    sound.cleanup();
    vi.restoreAllMocks();
  });

  it("restores the current primary route and sends on replay", () => {
    const oldBus = new Bus(cacophony.context, null);
    const nextBus = new Bus(cacophony.context, null);
    sound.routeTo(oldBus);
    sound.routeTo(oldBus, 0.2);
    const [voice] = sound.play();
    voice.stop();
    sound.preplay();
    oldBus.destroy({ drainTo: nextBus });
    sound.routeTo(nextBus, 0.7);

    voice.play();

    expectPath(voice.outputNode, [], nextBus.input);
    expectNotReachable(voice.outputNode, oldBus.input);
    expect(voice._sendGains.size).toBe(1);
    const send = voice._sendGains.get(nextBus)!;
    expect(send.gain.value).toBe(0.7);
    expectPath(voice._sendTap, [send], nextBus.input);
  });

  it("removes a directly cleaned voice without breaking sibling controls", () => {
    const [first] = sound.play();
    const [second] = sound.play();
    first.cleanup();
    first.cleanup();
    expect(sound.playbacks).toEqual([second]);
    sound.volume = 0.5;
    expect(second.volume).toBe(0.5);
    sound.stop();
    expect(second.source).toBeUndefined();
  });

  it.each(["cleanup", "stop"] as const)("releases all voices during Sound.%s", (action) => {
    const voices = [sound.play()[0], sound.play()[0], sound.play()[0]];
    sound[action]();
    expect(voices.every((v) => !v.source)).toBe(true);
    expect(sound.playbacks).toHaveLength(0);
  });

  it("disconnects reaped output and sends without destroying replay state", () => {
    const bus = new Bus(cacophony.context, null);
    sound.routeTo(bus, 0.5);
    const [voice] = sound.play();
    const output = voice.outputNode;
    const send = voice._sendGains.get(bus)!;
    voice.stop();
    sound.preplay();
    sound.cleanup();

    expectNotReachable(output, cacophony.master.input);
    expectNotReachable(output, bus.input);
    expectNotReachable(send, bus.input);
    expect(voice.source).toBeDefined();
    voice.cleanup();
  });

  it.each([false, true])("wires and subscribes a clone exactly once (playing %s)", async (playing) => {
    const bus = cacophony.createBus();
    sound.routeTo(bus, 1);
    const [original] = playing ? sound.play() : sound.preplay();
    const ended = vi.fn(),
      loopEnd = vi.fn(),
      error = vi.fn();
    sound.on("ended", ended);
    sound.on("loopEnd", loopEnd);
    sound.on("soundError", error);
    const clone = original.clone({ loopCount: 1 });
    if (!playing) clone.play();
    expect(sound.playbacks.filter((v) => v === clone)).toHaveLength(1);
    expect(clone._sendGains.size).toBe(1);
    expectPath(clone._sendTap, [clone._sendGains.get(bus)!], bus.input);
    clone.loopEnded();
    expect(loopEnd).toHaveBeenCalledOnce();
    await clone.emitAsync("error", { error: new Error("clone"), errorType: "source", timestamp: 0, recoverable: true });
    expect(error).toHaveBeenCalledOnce();
    clone.loopEnded();
    expect(ended).toHaveBeenCalledOnce();
    expect(sound.playbacks).not.toContain(clone);
    clone.cleanup();
    bus.destroy();
  });

  it("rolls back clone admission when automatic start fails", () => {
    const [original] = sound.play();
    vi.spyOn(Object.getPrototypeOf(original), "play").mockImplementationOnce(() => {
      throw new Error("start failed");
    });
    expect(() => original.clone()).toThrow("start failed");
    expect(sound.playbacks).toEqual([original]);
  });

  it("restores ended, loop, and error forwarding after natural end", async () => {
    const ended = vi.fn();
    const loopEnd = vi.fn();
    const soundError = vi.fn();
    sound.on("ended", ended);
    sound.on("loopEnd", loopEnd);
    sound.on("soundError", soundError);
    const [voice] = sound.play();
    voice.loopEnded();
    expect(ended).toHaveBeenCalledTimes(1);

    voice.loop(1);
    voice.play();
    voice.loopEnded();
    expect(loopEnd).toHaveBeenCalledTimes(1);
    await voice.emitAsync("error", {
      error: new Error("test"),
      errorType: "source",
      timestamp: 0,
      recoverable: true,
    });
    expect(soundError).toHaveBeenCalledTimes(1);
    voice.loopEnded();
    expect(ended).toHaveBeenCalledTimes(2);
    voice.cleanup();
  });
});
