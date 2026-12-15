import { beforeEach, describe, expect, it, vi } from "vitest";
import { PcmStreamPlayback, PcmStreamSound } from "./pcmStream";
import { PcmStreamEngine } from "./processors/pcm-stream-core";
import { audioContextMock, cacophony, expectNotReachable, expectPath, expectReachable } from "./setupTests";
import { WORKLETS } from "./worklets";

function mockAudioWorklet(): void {
  Object.defineProperty(audioContextMock, "audioWorklet", {
    value: { addModule: vi.fn().mockResolvedValue(undefined) },
    writable: true,
    configurable: true,
  });
}

function messageListener(node: PcmStreamPlayback["source"]): (event: MessageEvent) => void {
  const addEventListener = vi.mocked(node!.port.addEventListener);
  const registration = addEventListener.mock.calls.find(([type]) => type === "message");
  if (!registration) {
    throw new Error("PCM stream did not register a worklet message listener");
  }
  return registration[1] as (event: MessageEvent) => void;
}

describe("PcmStreamSound", () => {
  beforeEach(() => {
    mockAudioWorklet();
  });

  it("forwards invocation settings before activating the worklet", async () => {
    const sound = await cacophony.createPcmStreamSound();
    const prepare = vi.spyOn(sound, "preplay");
    expect(() => sound.play({ loopCount: 0 })).toThrow("loopCount");
    expect(() => sound.play({ playbackRate: 1 })).toThrow("playbackRate");
    expect(prepare).not.toHaveBeenCalled();
    const [voice] = sound.preplay();
    const atStart: number[] = [];
    vi.spyOn(voice.source!.port, "postMessage").mockImplementation((message) => {
      if (message.type === "play") atStart.push(voice.volume);
    });
    sound.play({ volume: 0.25, panType: "stereo", stereoPan: 0 });
    expect(atStart).toEqual([0.25]);
    expect(voice.stereoPan).toBe(0);
    voice.pause();
    voice.play({ volume: 0 });
    expect(atStart).toEqual([0.25, 0]);
    expect(() => voice.play({ loopCount: 0 })).toThrow("loopCount");
    sound.stop();
  });

  it("preserves a live PCM voice when invocation validation fails", async () => {
    const sound = await cacophony.createPcmStreamSound();
    const [voice] = sound.play({ panType: "stereo" });
    const source = voice.source!;
    const postMessage = vi.spyOn(source.port, "postMessage");
    postMessage.mockClear();
    const prepare = vi.spyOn(sound, "preplay");

    expect(() => sound.play({ position: [1, 2, 3] })).toThrow("require HRTF");
    expect(sound.playbacks).toEqual([voice]);
    expect(sound.isPlaying).toBe(true);
    expect(voice.source).toBe(source);
    expect(postMessage).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    sound.stop();
  });

  it("inherits the reusable PCM voice's panning settings", async () => {
    const sound = await cacophony.createPcmStreamSound();
    const [voice] = sound.play({ panType: "stereo" });
    sound.pause();
    expect(sound.play({ stereoPan: 0.5 })).toEqual([voice]);
    expect(voice.stereoPan).toBe(0.5);
    sound.stop();
  });

  it("constructs the PCM worklet through the public Cacophony factory", async () => {
    const createNode = vi.spyOn(cacophony, "createWorkletNode");

    const sound = await cacophony.createPcmStreamSound({
      channelCount: 2,
      bufferDuration: 0.5,
      latency: 0.05,
    });

    expect(sound).toBeInstanceOf(PcmStreamSound);
    expect(createNode).toHaveBeenCalledWith(WORKLETS.pcmStream.name, WORKLETS.pcmStream.url, undefined, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
      processorOptions: {
        capacityFrames: Math.ceil(audioContextMock.sampleRate * 0.5),
        channelCount: 2,
        latencyFrames: Math.ceil(audioContextMock.sampleRate * 0.05),
      },
    });
  });

  it("routes volume and stereo pan through the existing RoutableSource path", async () => {
    const sound = await cacophony.createPcmStreamSound({
      panType: "stereo",
      latency: 0,
    });
    const bus = cacophony.createBus("pcm-route");
    bus.disconnect(cacophony.master);
    sound.routeTo(bus);
    sound.volume = 0.25;
    sound.stereoPan = -0.5;
    sound.addFilter(cacophony.createBiquadFilter({ frequency: 800 }));

    const [playback] = sound.play();

    expect(playback).toBeInstanceOf(PcmStreamPlayback);
    expect(playback.volume).toBe(0.25);
    expect(playback.stereoPan).toBe(-0.5);
    expect(playback.filters).toHaveLength(1);
    expectPath(playback.source!, [playback.filters[0], playback.panner!, playback.outputNode], bus.input);
    expectReachable(playback.source!, bus.output);
    expectNotReachable(playback.outputNode, cacophony.master.input);
  });

  it("builds source effects before the PCM playback panner", async () => {
    const sound = await cacophony.createPcmStreamSound({ latency: 0 });
    const effect = audioContextMock.createGain();
    sound.addEffect({ build: () => effect });

    const [playback] = sound.preplay();

    expectPath(playback.source!, [effect, playback.panner!, playback.outputNode], cacophony.master.input);
  });

  it("releases a partial startup buffer so a rejected write can retry on drain", async () => {
    const rate = audioContextMock.sampleRate;
    const capacityFrames = Math.ceil(rate * 0.05);
    const frames = Math.round(rate * 0.03);
    const engine = new PcmStreamEngine({ capacityFrames, latencyFrames: capacityFrames, channelCount: 1 });
    const sound = await cacophony.createPcmStreamSound({ bufferDuration: 0.05, latency: 0.05 });
    const [voice] = sound.preplay();
    const receive = messageListener(voice.source);
    vi.spyOn(voice.source!.port, "postMessage").mockImplementation((message) => {
      if (message.type === "play") engine.play();
      if (message.type === "write") expect(engine.writeInterleaved(message.samples)).toBe(true);
      if (message.type === "flush") engine.flush();
    });
    const first = new Float32Array(frames).fill(0.5);
    const second = new Float32Array(frames).fill(-0.5);
    const retry = vi.fn(() => sound.write(second));
    sound.on("drain", retry);
    sound.play();
    expect(sound.write(first)).toBe(true);
    const output = new Float32Array(frames);
    expect(engine.process([output]).consumedFrames).toBe(0);
    expect(sound.write(second)).toBe(false);
    const result = engine.process([output]);
    expect(result.consumedFrames).toBe(frames);
    expect(output).toEqual(first);
    receive({ data: { type: "consumed", frames } } as MessageEvent);
    expect(retry).toHaveBeenCalledOnce();
    expect(engine.process([output]).consumedFrames).toBe(frames);
    expect(output).toEqual(second);
    expect(engine.bufferedFrames).toBe(0);
    sound.cleanup();
  });

  it("accepts interleaved PCM, exposes buffered duration, and signals drain after backpressure", async () => {
    const capacityFrames = 4;
    const sound = await cacophony.createPcmStreamSound({
      bufferDuration: capacityFrames / audioContextMock.sampleRate,
      latency: 0,
    });
    const [playback] = sound.play();
    const drains: number[] = [];
    sound.on("drain", ({ bufferedDuration }) => drains.push(bufferedDuration));

    expect(sound.write(new Float32Array([1, 2, 3, 4]))).toBe(false);
    expect(sound.bufferedDuration).toBeCloseTo(capacityFrames / audioContextMock.sampleRate);
    expect(playback.source!.port.postMessage).toHaveBeenCalledWith({
      type: "write",
      samples: expect.any(Float32Array),
    });

    messageListener(playback.source!)({
      data: { type: "consumed", frames: 2 },
    } as MessageEvent);

    expect(sound.bufferedDuration).toBeCloseTo(2 / audioContextMock.sampleRate);
    expect(drains).toEqual([2 / audioContextMock.sampleRate]);
  });

  it("emits state, underrun, and ended events from worklet state changes", async () => {
    const sound = await cacophony.createPcmStreamSound({ latency: 0 });
    const states: string[] = [];
    const events: string[] = [];
    sound.on("stateChange", (state) => states.push(state));
    sound.on("underrun", () => events.push("underrun"));
    sound.on("ended", () => events.push("ended"));

    const [playback] = sound.play();
    sound.pause();
    sound.resume();
    sound.end();
    const receive = messageListener(playback.source!);
    receive({ data: { type: "underrun" } } as MessageEvent);
    receive({ data: { type: "ended" } } as MessageEvent);

    expect(states).toEqual(["playing", "paused", "playing", "ended"]);
    expect(events).toEqual(["underrun", "ended"]);
    expect(sound.isPlaying).toBe(false);
    expect(() => sound.play()).toThrow("Cannot play a PCM stream after it has ended");
  });

  it("emits the playback event contract across play, pause, resume, and stop", async () => {
    const sound = await cacophony.createPcmStreamSound({ latency: 0 });
    const [playback] = sound.preplay();
    const events: string[] = [];
    playback.on("play", () => events.push("play"));
    playback.on("pause", () => events.push("pause"));
    playback.on("resume", () => events.push("resume"));
    playback.on("stop", () => events.push("stop"));

    sound.play();
    sound.pause();
    sound.resume();
    sound.stop();

    expect(events).toEqual(["play", "pause", "play", "resume", "stop"]);
  });

  it("documents unsupported seek and loop operations with explicit errors", async () => {
    const sound = await cacophony.createPcmStreamSound();

    expect(() => sound.seek(1)).toThrow("PCM streams do not support seeking");
    expect(() => sound.loop()).toThrow("PCM streams do not support looping");
  });

  it("rejects scheduled starts before creating PCM playback state", async () => {
    const sound = await cacophony.createPcmStreamSound();

    expect(() => sound.play({ at: 1 })).toThrow("Scheduled playback is only supported for buffer sounds");
    expect(sound.playbacks).toEqual([]);
  });

  it("tears down the worklet when its AbortSignal aborts", async () => {
    const controller = new AbortController();
    const sound = await cacophony.createPcmStreamSound({
      signal: controller.signal,
    });
    const [playback] = sound.play();
    const source = playback.source!;

    controller.abort();

    expect(source.port.postMessage).toHaveBeenCalledWith({ type: "stop" });
    expect(source.disconnect).toHaveBeenCalled();
    expect(sound.isPlaying).toBe(false);
  });
});
