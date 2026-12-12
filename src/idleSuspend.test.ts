import { AudioContext } from "standardized-audio-context-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Cacophony, type RuntimeOptions } from "./cacophony";
import { mockCache } from "./setupTests";
import { Sound } from "./sound";

const IDLE_MS = 1000;

describe("idle suspend (idleSuspendMs)", () => {
  let doc: EventTarget & { visibilityState: string; body: EventTarget };
  let host: EventTarget;
  let context: AudioContext;
  let state: string;
  let t0: number;
  let instance: Cacophony;
  let suspend: ReturnType<typeof vi.fn>;
  let resume: ReturnType<typeof vi.fn>;

  const transition = (next: string) => {
    state = next;
    context.dispatchEvent(new Event("statechange"));
  };
  const create = (options: RuntimeOptions = {}) => {
    instance = new Cacophony(context as any, mockCache, {
      autoUnlock: false,
      quiet: true,
      idleSuspendMs: IDLE_MS,
      ...options,
    });
    return instance;
  };
  const synthVoice = () => instance.createOscillator({ frequency: 440, type: "sine" }, "stereo");
  const mediaVoice = () => {
    const element = { currentTime: 0, play: vi.fn(async () => {}), pause: vi.fn(), load: vi.fn() };
    Object.assign(context, {
      createMediaElementSource: (mediaElement: HTMLMediaElement) => ({
        mediaElement,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }),
    });
    const sound = new Sound(
      "music",
      undefined,
      context as any,
      context.createGain() as any,
      "html",
      "stereo",
      instance,
      element as any,
    );
    return { voice: sound.preplay()[0], element };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    doc = Object.assign(new EventTarget(), { visibilityState: "visible", body: new EventTarget() });
    host = new EventTarget();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", host);
    vi.stubGlobal("navigator", { mediaDevices: undefined });
    context = new AudioContext();
    state = "running";
    t0 = Date.now();
    // The context clock follows the fake timers, so scheduled automation ends on time.
    Object.defineProperty(context, "state", { get: () => state });
    Object.defineProperty(context, "currentTime", { get: () => (Date.now() - t0) / 1000 });
    suspend = vi.fn(async () => transition("suspended"));
    resume = vi.fn(async () => transition("running"));
    Object.defineProperty(context, "suspend", { value: suspend });
    Object.defineProperty(context, "resume", { value: resume });
  });

  afterEach(() => {
    instance?.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("is off by default", async () => {
    create({ idleSuspendMs: undefined });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(suspend).not.toHaveBeenCalled();
  });

  it("rejects an idle period that is not a positive finite number", () => {
    for (const idleSuspendMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => create({ idleSuspendMs })).toThrow(RangeError);
    }
  });

  it("suspends a quiet running context after the idle period, as an idle (not user) suspension", async () => {
    create();
    const onSuspend = vi.fn();
    instance.on("suspend", onSuspend);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(suspend).toHaveBeenCalledOnce();
    expect(state).toBe("suspended");
    expect(instance.idleSuspended).toBe(true);
    expect(instance.locked).toBe(false);
    expect(onSuspend).toHaveBeenCalledOnce();
  });

  it("does not suspend while a voice plays, and starts the idle period when it stops", async () => {
    create();
    const [voice] = synthVoice().play();
    await vi.advanceTimersByTimeAsync(10 * IDLE_MS);
    expect(suspend).not.toHaveBeenCalled();
    voice.stop();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(suspend).toHaveBeenCalledOnce();
  });

  it("treats a paused voice as quiet", async () => {
    create();
    const [voice] = synthVoice().play();
    voice.pause();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(suspend).toHaveBeenCalledOnce();
  });

  it("does not suspend while a wake hold is held; release is idempotent", async () => {
    create();
    const release = instance.holdAwake("voice chat");
    expect(instance.wakeHolds).toEqual(["voice chat"]);
    await vi.advanceTimersByTimeAsync(10 * IDLE_MS);
    expect(suspend).not.toHaveBeenCalled();
    release();
    release();
    expect(instance.wakeHolds).toEqual([]);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(suspend).toHaveBeenCalledOnce();
  });

  it("counts scheduled automation as busy until it ends, including a short glide", async () => {
    create();
    const filter = instance.createBiquadFilter({ type: "lowpass", frequency: 2000 });
    instance.master.addFilter(filter);
    await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
    instance.master.rampFilterParam(filter, "frequency", 500, { duration: 300 });
    await vi.advanceTimersByTimeAsync(300 + IDLE_MS - 1);
    expect(suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(suspend).toHaveBeenCalledOnce();
  });

  it("counts a listener glide as busy until it settles", async () => {
    create({ spatialSmoothingTau: 0.2 });
    const param = () => ({
      value: 0,
      setValueAtTime: vi.fn(),
      setTargetAtTime: vi.fn(),
      cancelScheduledValues: vi.fn(),
    });
    Object.assign(instance.listener, { positionX: param(), positionY: param(), positionZ: param() });
    // A 0.2 s listener glide is treated as settled after five time constants (1 s).
    instance.listenerPosition = [1, 0, 0];
    await vi.advanceTimersByTimeAsync(IDLE_MS + 999);
    expect(suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(suspend).toHaveBeenCalledOnce();
  });

  it("counts a fade on a paused voice as busy until the fade ends", async () => {
    create();
    const [voice] = synthVoice().play();
    voice.pause();
    void voice.fadeTo(0, 5000);
    await vi.advanceTimersByTimeAsync(5000 + IDLE_MS - 1);
    expect(suspend).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(suspend).toHaveBeenCalledOnce();
  });

  it("wakes the context before a voice starts", async () => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    const order: string[] = [];
    resume.mockImplementation(async () => {
      order.push("resume");
      transition("running");
    });
    const synth = synthVoice();
    const voice = synth.preplay()[0];
    voice.on("play", () => order.push("play"));
    voice.play();
    expect(order).toEqual(["resume", "play"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(instance.idleSuspended).toBe(false);
    expect(state).toBe("running");
  });

  it.each(["pause", "stop", "cleanup"] as const)("cancels a media start on %s during wake", async (action) => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    const { voice, element } = mediaVoice();
    voice.play();
    expect(element.play).not.toHaveBeenCalled();
    voice[action]();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(element.play).not.toHaveBeenCalled();
    expect(instance.idleSuspended).toBe(true);
  });

  it("starts only the latest request when media is stopped and replayed during wake", async () => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    const { voice, element } = mediaVoice();
    voice.play();
    voice.stop();
    voice.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(element.play).toHaveBeenCalledOnce();
    expect(voice.isPlaying).toBe(true);
  });

  it.each(["before", "during"])("waits for a user resume when paused %s a media start", async (when) => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    const { voice, element } = mediaVoice();
    if (when === "before") await instance.pause();
    voice.play();
    if (when === "during") await instance.pause();
    await vi.advanceTimersByTimeAsync(0);
    expect(element.play).not.toHaveBeenCalled();
    await instance.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(element.play).toHaveBeenCalledOnce();
  });

  it("waits for the gesture after a rejected media wake", async () => {
    create({ autoUnlock: true });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    resume.mockRejectedValueOnce(new Error("not allowed"));
    const { voice, element } = mediaVoice();
    voice.play();
    await vi.advanceTimersByTimeAsync(0);
    expect(element.play).not.toHaveBeenCalled();
    doc.body.dispatchEvent(new Event("click"));
    await vi.advanceTimersByTimeAsync(0);
    expect(element.play).toHaveBeenCalledOnce();
  });

  it("keeps the context running until a pending media play settles", async () => {
    create();
    const { voice, element } = mediaVoice();
    let reject!: (error: Error) => void;
    element.play.mockImplementation(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
    );
    voice.play();
    await vi.advanceTimersByTimeAsync(2 * IDLE_MS);
    expect(suspend).not.toHaveBeenCalled();
    reject(new Error("could not load media"));
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(instance.idleSuspended).toBe(true);
  });

  it.each([
    "opt-out",
    "no document",
  ])("tracks external starts and close without automatic recovery (%s)", async (mode) => {
    if (mode === "no document") vi.stubGlobal("document", undefined);
    state = "suspended";
    create({ autoRecover: mode !== "opt-out" });
    await vi.advanceTimersByTimeAsync(2 * IDLE_MS);
    transition("running");
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(instance.idleSuspended).toBe(true);
    transition("running");
    expect(instance.idleSuspended).toBe(false);
    transition("suspended");
    host.dispatchEvent(new Event("focus"));
    expect(resume).not.toHaveBeenCalled();
    instance.holdAwake("chat");
    transition("closed");
    expect(instance.wakeHolds).toEqual([]);
  });

  it("shares one resume between concurrent wakes", async () => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    let finish!: () => void;
    resume.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            transition("running");
            resolve();
          };
        }),
    );
    synthVoice().play();
    synthVoice().play();
    const release = instance.holdAwake("chat");
    const first = instance.wake();
    const second = instance.wake();
    expect(first).toBe(second);
    expect(resume).toHaveBeenCalledOnce();
    finish();
    await first;
    expect(instance.idleSuspended).toBe(false);
    release();
  });

  it("never wakes over a user pause", async () => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(instance.idleSuspended).toBe(true);
    await instance.pause();
    expect(instance.idleSuspended).toBe(false);
    synthVoice().play();
    instance.holdAwake("chat");
    await instance.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).not.toHaveBeenCalled();
    expect(state).toBe("suspended");
  });

  it("keeps a user pause made while a wake is in flight", async () => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    let finish!: () => void;
    resume.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            transition("running");
            resolve();
          };
        }),
    );
    synthVoice().play();
    const pausing = instance.pause();
    finish();
    await pausing;
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toBe("suspended");
    expect(instance.idleSuspended).toBe(false);
    // Still a user pause: a play does not resume it.
    synthVoice().play();
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).toHaveBeenCalledOnce();
  });

  it("leaves a user pause alone through the idle period, and idles again after resume()", async () => {
    create();
    await instance.pause();
    expect(suspend).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10 * IDLE_MS);
    expect(suspend).toHaveBeenCalledOnce();
    expect(instance.idleSuspended).toBe(false);
    await instance.resume();
    expect(state).toBe("running");
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(suspend).toHaveBeenCalledTimes(2);
    expect(instance.idleSuspended).toBe(true);
  });

  it("does not let visible-page recovery undo an idle suspend, and does not block later recovery", async () => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    host.dispatchEvent(new Event("focus"));
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(resume).not.toHaveBeenCalled();
    // A play wakes it; a later platform suspension is recovered as before.
    synthVoice().play();
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).toHaveBeenCalledOnce();
    transition("suspended");
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it("ignores gestures while idle-suspended, but a gesture unlocks after a failed wake", async () => {
    create({ autoUnlock: true });
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    doc.body.dispatchEvent(new Event("keydown"));
    expect(resume).not.toHaveBeenCalled();
    resume.mockRejectedValueOnce(new Error("not allowed"));
    await instance.wake();
    expect(resume).toHaveBeenCalledOnce();
    expect(instance.idleSuspended).toBe(false);
    expect(instance.locked).toBe(true);
    doc.body.dispatchEvent(new Event("keydown"));
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it("never suspends a context that has not started (autoplay-locked)", async () => {
    state = "suspended";
    create({ autoUnlock: true });
    const [voice] = synthVoice().play();
    await vi.advanceTimersByTimeAsync(10 * IDLE_MS);
    voice.stop();
    await vi.advanceTimersByTimeAsync(10 * IDLE_MS);
    expect(suspend).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(instance.locked).toBe(true);
    // The gesture unlock starts it; the idle period begins from there.
    doc.body.dispatchEvent(new Event("click"));
    await vi.advanceTimersByTimeAsync(0);
    expect(state).toBe("running");
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(suspend).toHaveBeenCalledOnce();
  });

  it("noteActivity() wakes and restarts the idle period for activity Cacophony cannot see", async () => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    await instance.noteActivity();
    expect(resume).toHaveBeenCalledOnce();
    expect(state).toBe("running");
    await vi.advanceTimersByTimeAsync(IDLE_MS / 2);
    await instance.noteActivity();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(suspend).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(suspend).toHaveBeenCalledTimes(2);
  });

  it("ends the idle suspension when other code resumes the context directly", async () => {
    create();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(instance.idleSuspended).toBe(true);
    // e.g. a synth library that calls context.resume() itself on each note.
    transition("running");
    expect(instance.idleSuspended).toBe(false);
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(suspend).toHaveBeenCalledTimes(2);
  });

  it("clears the idle timer and holds on dispose", async () => {
    create();
    instance.dispose();
    await vi.advanceTimersByTimeAsync(10 * IDLE_MS);
    expect(suspend).not.toHaveBeenCalled();
    expect(instance.holdAwake("late")).toBeTypeOf("function");
    expect(instance.wakeHolds).toEqual([]);
  });

  it("clears the idle timer when the context closes", async () => {
    create();
    transition("closed");
    await vi.advanceTimersByTimeAsync(10 * IDLE_MS);
    expect(suspend).not.toHaveBeenCalled();
  });
});
