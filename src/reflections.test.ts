import { AudioBuffer } from "standardized-audio-context-mock";
import { describe, expect, it, vi } from "vitest";
import type { ReflectionImage } from "./reflections";
import { audioContextMock, cacophony, expectNotReachable, expectPath, expectReachable } from "./setupTests";

const BANDS = [0.9, 0.9, 0.85, 0.8, 0.75, 0.7, 0.6, 0.5];

function image(x: number, delay = 0.01, gain = 0.5): ReflectionImage {
  return { position: [x, 0, -2], delay, gain, bandGains: BANDS };
}

async function prepare(panType: "HRTF" | "stereo" = "HRTF") {
  const sound = await cacophony.createSound(new AudioBuffer({ length: 44_100, sampleRate: 44_100 }), "buffer", panType);
  const [voice] = sound.preplay();
  const delayFactory = vi.spyOn(audioContextMock, "createDelay");
  const pannerFactory = vi.spyOn(audioContextMock, "createPanner");
  const gainFactory = vi.spyOn(audioContextMock, "createGain");
  const filterFactory = vi.spyOn(audioContextMock, "createBiquadFilter");
  return { sound, voice, delayFactory, pannerFactory, gainFactory, filterFactory };
}

describe("per-playback early reflections", () => {
  it("uses only a level for flat images and preserves its glide when the bands diverge", async () => {
    const { sound, voice, delayFactory, pannerFactory, gainFactory, filterFactory } = await prepare();
    let now = 1;
    vi.spyOn(audioContextMock, "currentTime", "get").mockImplementation(() => now);
    const wall = { ...image(1), bandGains: new Array(8).fill(Math.sqrt(0.7)) };
    voice.setReflections([wall], 0);
    const delay = delayFactory.mock.results[0]!.value;
    const level = gainFactory.mock.results[1]!.value;
    const panner = pannerFactory.mock.results[0]!.value;
    expectPath(delay, [level], panner);
    const set = vi.spyOn(level.gain, "setValueAtTime");
    voice.setReflections([{ ...wall, gain: 0 }], 100);
    expect(filterFactory).not.toHaveBeenCalled();
    now += 0.05;
    voice.setReflections([image(1)], 100);
    expect(set.mock.lastCall![0]).toBeCloseTo(0.25 * Math.sqrt(0.7), 10);
    expect(filterFactory).toHaveBeenCalledTimes(8);
    expectPath(delay, [level, ...filterFactory.mock.results.map((r) => r.value)], panner);
    voice.setReflections([wall], 50);
    expect(filterFactory).toHaveBeenCalledTimes(8);
    sound.cleanup();
    expectNotReachable(delay, panner);
  });

  it("taps after user effects and before the band stage, then joins the voice output through delay, bands and a panner", async () => {
    const { sound, voice, delayFactory, pannerFactory, gainFactory, filterFactory } = await prepare();
    expect(voice.reflections).toEqual([]);
    voice.setReflections([]);
    expect(delayFactory).not.toHaveBeenCalled();
    const effect = audioContextMock.createGain();
    await voice.addEffect({ build: () => effect });
    voice.setBandGains([1, 1, 1, 1, 1, 1, 0.5, 0.2], 0);
    const directLevel = gainFactory.mock.results.at(-1)!.value;
    const directFilters = filterFactory.mock.results.slice(-8).map((r) => r.value);
    gainFactory.mockClear();
    filterFactory.mockClear();
    voice.setReflections([image(1), image(-1)], 0);
    expect(delayFactory).toHaveBeenCalledTimes(2);
    expect(delayFactory).toHaveBeenCalledWith(1);
    const tap = gainFactory.mock.results[0]!.value;
    const delays = delayFactory.mock.results.map((r) => r.value);
    const panners = pannerFactory.mock.results.map((r) => r.value);
    // Volume precedes the fan-out; the direct path continues to the send tap.
    expectPath(
      voice.source!,
      [
        effect,
        voice.gainNode!,
        tap,
        directLevel,
        ...directFilters,
        voice.panner!,
        voice._directOutput,
        voice.outputNode,
      ],
      cacophony.master.input,
    );
    for (let i = 0; i < 2; i++) {
      const level = gainFactory.mock.results[1 + i]!.value;
      const filters = filterFactory.mock.results.slice(8 * i, 8 * i + 8).map((r) => r.value);
      expectPath(tap, [delays[i], level, ...filters, panners[i], voice.outputNode], cacophony.master.input);
      // The mock ignores distanceModel/rolloffFactor; reflections.offline.test.ts
      // checks natively that image panners apply no distance attenuation.
      expect(panners[i].panningModel).toBe("HRTF");
      expectNotReachable(delays[i], voice.panner!);
      expectNotReachable(delays[i], voice._sendTap);
    }
    expect(voice.reflections.map((r) => r.position[0])).toEqual([1, -1]);
    sound.cleanup();
  });

  it("sets delays, positions and the image gain on its band level", async () => {
    const { sound, voice, delayFactory, pannerFactory, gainFactory } = await prepare();
    voice.setReflections([image(3, 0.02, 0.25)], 0);
    const delay = delayFactory.mock.results[0]!.value;
    const panner = pannerFactory.mock.results[0]!.value;
    const level = gainFactory.mock.results[1]!.value;
    const delaySet = vi.spyOn(delay.delayTime, "setValueAtTime");
    const xSet = vi.spyOn(panner.positionX, "setValueAtTime");
    const levelSet = vi.spyOn(level.gain, "setValueAtTime");
    voice.setReflections([image(4, 0.03, 0.5)], 0);
    expect(delaySet.mock.lastCall![0]).toBeCloseTo(0.03, 12);
    expect(xSet.mock.lastCall![0]).toBe(4);
    // Level = image gain times the loudest band (0.9).
    expect(levelSet.mock.lastCall![0]).toBeCloseTo(0.5 * 0.9, 9);
    sound.cleanup();
  });

  it("ramps an update with the same count in place and rebuilds when the count changes", async () => {
    const { sound, voice, delayFactory } = await prepare();
    let now = 1;
    vi.spyOn(audioContextMock, "currentTime", "get").mockImplementation(() => now);
    voice.setReflections([image(1), image(2)], 0);
    const first = delayFactory.mock.results.map((r) => r.value);
    const ramp = vi.spyOn(first[0].delayTime, "linearRampToValueAtTime");
    now = 1.5;
    voice.setReflections([image(1, 0.02), image(2, 0.03)], 80);
    expect(delayFactory).toHaveBeenCalledTimes(2);
    expect(ramp).toHaveBeenCalledWith(0.02, now + 0.08);
    voice.setReflections([image(1), image(2), image(3)], 80);
    expect(delayFactory).toHaveBeenCalledTimes(5);
    expectNotReachable(voice.source!, first[0]);
    expect(voice.reflections).toHaveLength(3);
    sound.cleanup();
  });

  it("removes the stage for an empty array and restores the plain direct path", async () => {
    const { sound, voice, delayFactory } = await prepare();
    voice.setReflections([image(1)], 0);
    const delay = delayFactory.mock.results[0]!.value;
    voice.setReflections([], 0);
    expect(voice.reflections).toEqual([]);
    expectNotReachable(voice.source!, delay);
    expectPath(
      voice.source!,
      [voice.gainNode!, voice.panner!, voice._directOutput, voice.outputNode],
      cacophony.master.input,
    );
    sound.cleanup();
  });

  it("uses equal-power image panners for stereo voices and follows an HRTF voice's model", async () => {
    const stereo = await prepare("stereo");
    stereo.voice.setReflections([image(1)], 0);
    expect(stereo.pannerFactory.mock.results.at(-1)!.value.panningModel).toBe("equalpower");
    stereo.sound.cleanup();
    const hrtf = await prepare("HRTF");
    hrtf.voice.threeDOptions = { panningModel: "equalpower" };
    hrtf.voice.setReflections([image(1)], 0);
    expect(hrtf.pannerFactory.mock.results.at(-1)!.value.panningModel).toBe("equalpower");
    hrtf.sound.cleanup();
  });

  it("validates images before building anything", async () => {
    const { sound, voice, delayFactory } = await prepare();
    const bad: unknown[] = [
      { ...image(1), position: [0, 0] },
      { ...image(1), position: [0, Number.NaN, 0] },
      { ...image(1), delay: -0.001 },
      { ...image(1), delay: 1.5 },
      { ...image(1), gain: -1 },
      { ...image(1), bandGains: [1, 1] },
      { ...image(1), bandGains: [1, 1, 1, 1, 1, 1, 1, 2] },
    ];
    for (const entry of bad) expect(() => voice.setReflections([entry as ReflectionImage])).toThrow(RangeError);
    expect(() => voice.setReflections([image(1)], -5)).toThrow(RangeError);
    expect(delayFactory).not.toHaveBeenCalled();
    sound.cleanup();
  });

  it("copies images into an independent clone and keeps them through pan-type changes", async () => {
    const { sound, voice, delayFactory } = await prepare();
    voice.setReflections([image(1), image(-1)], 0);
    const clone = voice.clone();
    expect(clone.reflections).toEqual(voice.reflections);
    expect(delayFactory).toHaveBeenCalledTimes(4);
    const cloneDelay = delayFactory.mock.results[2]!.value;
    expectReachable(clone.source!, cloneDelay);
    expectNotReachable(voice.source!, cloneDelay);
    voice.setPanType("stereo", audioContextMock);
    expectReachable(voice.source!, delayFactory.mock.results[0]!.value);
    expectReachable(voice.source!, voice.panner!);
    expectReachable(voice.panner!, voice.outputNode);
    sound.cleanup();
  });

  it("moves the HRTF send and direct panner together when a flat voice gains filters", async () => {
    const { sound, voice, delayFactory, gainFactory, filterFactory } = await prepare();
    const bus = cacophony.createBus("band-transition");
    sound.routeTo(bus, 0.5);
    const sendDelay = delayFactory.mock.results[0]!.value;
    filterFactory.mockClear();
    voice.setBandGains(new Array(8).fill(0.5), 0);
    const level = gainFactory.mock.results.at(-1)!.value;
    expectPath(level, [], sendDelay);
    expectPath(level, [], voice.panner!);
    voice.setBandGains(BANDS, 50);
    const filters = filterFactory.mock.results.map((r) => r.value);
    expect(filters).toHaveLength(8);
    expectPath(level, filters, sendDelay);
    expectPath(level, filters, voice.panner!);
    filters[0].disconnect();
    expectNotReachable(level, sendDelay);
    expectNotReachable(level, voice.panner!);
    sound.cleanup();
    bus.destroy();
  });

  it("feeds aux sends the direct path only, through panner replacement and image rebuilds", async () => {
    const { sound, voice, delayFactory, pannerFactory } = await prepare();
    const bus = cacophony.createBus("reflections-send");
    sound.routeTo(bus, 0.5);
    const sendGain = voice._sendGains.get(bus)!;
    // The send built the HRTF voice's room-send delay; the images' delays follow it.
    const sendDelays = delayFactory.mock.results.length;
    voice.setReflections([image(1), image(-1)], 0);
    const delays = delayFactory.mock.results.slice(sendDelays).map((r) => r.value);
    const panners = pannerFactory.mock.results.map((r) => r.value);
    // An HRTF voice sends from before its panner.
    expectNotReachable(voice.panner!, sendGain);
    expectReachable(voice.gainNode!, sendGain);
    for (let i = 0; i < 2; i++) {
      expectReachable(delays[i], cacophony.master.input);
      expectNotReachable(delays[i], sendGain);
      expectNotReachable(panners[i], bus.input);
    }
    voice.setPanType("stereo", audioContextMock);
    voice.setReflections([image(1), image(2), image(3)], 0);
    expectPath(voice.panner!, [voice._directOutput, voice._sendTap, sendGain], bus.input);
    for (const delay of delayFactory.mock.results.slice(sendDelays + 2).map((r) => r.value)) {
      expectReachable(delay, voice.outputNode);
      expectNotReachable(delay, bus.input);
    }
    voice.setReflections([], 0);
    expectPath(
      voice.source!,
      [voice.gainNode!, voice.panner!, voice._directOutput, voice._sendTap, sendGain],
      bus.input,
    );
    sound.cleanup();
    bus.destroy();
  });

  it("disconnects image nodes on cleanup and rejects later calls", async () => {
    const { sound, voice, delayFactory, pannerFactory } = await prepare();
    voice.setReflections([image(1)], 0);
    const delay = delayFactory.mock.results[0]!.value;
    const panner = pannerFactory.mock.results[0]!.value;
    const output = voice.outputNode;
    voice.cleanup();
    expectNotReachable(delay, output);
    expectNotReachable(panner, output);
    expect(() => voice.setReflections([image(1)])).toThrow(/cleaned up/);
    sound.cleanup();
  });
});
