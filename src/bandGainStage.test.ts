import { AudioBuffer } from "standardized-audio-context-mock";
import { describe, expect, it, vi } from "vitest";
import { BAND_FLOOR_DB } from "./bandGainStage";
import { designBandGains } from "./bandGains";
import { audioContextMock, cacophony, expectNotReachable, expectPath } from "./setupTests";

const AIR = [1, 1, 1, 0.944, 0.891, 0.708, 0.295, 0.015];
const DOOR = new Array(8).fill(10 ** (-25 / 20));
const ONES = new Array(8).fill(1);

async function prepare() {
  const sound = await cacophony.createSound(new AudioBuffer({ length: 44_100, sampleRate: 44_100 }), "buffer", "HRTF");
  const [voice] = sound.preplay();
  const filterFactory = vi.spyOn(audioContextMock, "createBiquadFilter");
  const gainFactory = vi.spyOn(audioContextMock, "createGain");
  return { sound, voice, filterFactory, gainFactory };
}

function stageNodes(
  filterFactory: { mock: { results: { value: any }[] } },
  gainFactory: { mock: { results: { value: any }[] } },
) {
  const level = gainFactory.mock.results.at(-1)!.value;
  const filters = filterFactory.mock.results.slice(-8).map((r) => r.value);
  return { level, filters };
}

describe("per-playback band gains", () => {
  it("is lazy and places the band stage after user effects, before the panner", async () => {
    const { sound, voice, filterFactory, gainFactory } = await prepare();
    expect(voice.bandGains).toEqual(ONES);
    voice.setBandGains(ONES);
    expect(filterFactory).not.toHaveBeenCalled();
    expect(gainFactory).not.toHaveBeenCalled();
    const userFilter = audioContextMock.createBiquadFilter();
    voice.addFilter(userFilter);
    const effect = audioContextMock.createGain();
    await voice.addEffect({ build: () => effect });
    filterFactory.mockClear();
    gainFactory.mockClear();
    voice.volume = 0.6;
    voice.setBandGains(AIR, 0);
    expect(filterFactory).toHaveBeenCalledTimes(8);
    expect(gainFactory).toHaveBeenCalledTimes(1);
    const { level, filters } = stageNodes(filterFactory, gainFactory);
    expect(filters.map((f) => f.type)).toEqual([
      "lowshelf",
      "peaking",
      "peaking",
      "peaking",
      "peaking",
      "peaking",
      "peaking",
      "highshelf",
    ]);
    expectPath(
      voice.source!,
      [userFilter, effect, voice.gainNode!, level, ...filters, voice.panner!, voice._directOutput, voice.outputNode],
      cacophony.master.input,
    );
    expect(voice.volume).toBe(0.6);
    expect(voice.filters).toEqual([userFilter]);
    expect(voice.bandGains).toEqual(AIR);
    sound.cleanup();
  });

  it("sets the designed section gains and broadband level immediately for a zero duration", async () => {
    const { sound, voice, filterFactory, gainFactory } = await prepare();
    voice.setBandGains(DOOR, 0);
    const { level, filters } = stageNodes(filterFactory, gainFactory);
    const setLevel = vi.spyOn(level.gain, "setValueAtTime");
    const setters = filters.map((f) => vi.spyOn(f.gain, "setValueAtTime"));
    voice.setBandGains(AIR, 0);
    const design = designBandGains(
      AIR.map((g) => 20 * Math.log10(g)),
      audioContextMock.sampleRate,
      BAND_FLOOR_DB,
      designBandGains(new Array(8).fill(-25), audioContextMock.sampleRate, BAND_FLOOR_DB).sectionGainsDb,
    );
    expect(setLevel.mock.lastCall![0]).toBeCloseTo(10 ** (design.levelDb / 20), 9);
    setters.forEach((setter, k) => expect(setter.mock.lastCall![0]).toBeCloseTo(design.sectionGainsDb[k], 6));
    sound.cleanup();
  });

  it("rejects wrong lengths, gains outside [0, 1] and invalid durations before allocation", async () => {
    const { sound, voice, filterFactory } = await prepare();
    expect(() => voice.setBandGains([1, 1, 1])).toThrow(RangeError);
    expect(() => voice.setBandGains([...ONES.slice(1), 1.01])).toThrow(RangeError);
    expect(() => voice.setBandGains([...ONES.slice(1), -0.01])).toThrow(RangeError);
    expect(() => voice.setBandGains([...ONES.slice(1), Number.NaN])).toThrow(RangeError);
    for (const duration of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => voice.setBandGains(AIR, duration)).toThrow(RangeError);
    }
    expect(filterFactory).not.toHaveBeenCalled();
    expect(voice.bandGains).toEqual(ONES);
    sound.cleanup();
  });

  it("glides with linear ramps and re-anchors an interrupted glide at its interpolated values", async () => {
    const { sound, voice, filterFactory, gainFactory } = await prepare();
    let now = 2;
    vi.spyOn(audioContextMock, "currentTime", "get").mockImplementation(() => now);
    voice.setBandGains(DOOR, 100);
    const { level, filters } = stageNodes(filterFactory, gainFactory);
    const levelSet = vi.spyOn(level.gain, "setValueAtTime");
    const levelRamp = vi.spyOn(level.gain, "linearRampToValueAtTime");
    const levelCancel = vi.spyOn(level.gain, "cancelScheduledValues");
    const sectionRamps = filters.map((f) => vi.spyOn(f.gain, "linearRampToValueAtTime"));
    now = 2.025;
    voice.setBandGains(ONES, 50);
    const door = 10 ** (-25 / 20);
    expect(levelCancel).toHaveBeenCalledWith(now);
    expect(levelSet.mock.calls[0]![0]).toBeCloseTo(1 + (door - 1) * 0.25, 12);
    expect(levelSet.mock.calls[0]![1]).toBe(now);
    expect(levelRamp).toHaveBeenCalledWith(1, now + 0.05);
    // A flat door design has flat sections; returning to all ones keeps them flat.
    for (const ramp of sectionRamps) expect(ramp).toHaveBeenCalledWith(0, now + 0.05);
    expect(filterFactory).toHaveBeenCalledTimes(8);
    sound.cleanup();
  });

  it("returns to a transparent stage on all ones and keeps its nodes", async () => {
    const { sound, voice, filterFactory, gainFactory } = await prepare();
    voice.setBandGains(AIR, 0);
    const { level, filters } = stageNodes(filterFactory, gainFactory);
    const setters = filters.map((f) => vi.spyOn(f.gain, "setValueAtTime"));
    const levelSet = vi.spyOn(level.gain, "setValueAtTime");
    voice.setBandGains(ONES, 0);
    for (const setter of setters) expect(setter).toHaveBeenLastCalledWith(0, expect.any(Number));
    expect(levelSet).toHaveBeenLastCalledWith(1, expect.any(Number));
    expect(filterFactory).toHaveBeenCalledTimes(8);
    expect(voice.bandGains).toEqual(ONES);
    sound.cleanup();
  });

  it("copies the requested gains into an independent clone", async () => {
    const { sound, voice, filterFactory, gainFactory } = await prepare();
    voice.setBandGains(AIR, 0);
    const { filters } = stageNodes(filterFactory, gainFactory);
    const clone = voice.clone();
    expect(clone.bandGains).toEqual(AIR);
    const cloneStage = stageNodes(filterFactory, gainFactory);
    expect(cloneStage.filters[0]).not.toBe(filters[0]);
    expectPath(
      clone.source!,
      [clone.gainNode!, cloneStage.level, ...cloneStage.filters, clone.panner!, clone._directOutput, clone.outputNode],
      cacophony.master.input,
    );
    clone.setBandGains(ONES, 0);
    expect(voice.bandGains).toEqual(AIR);
    sound.cleanup();
  });

  it("preserves user filter order, pause/resume and panner replacement", async () => {
    const { sound, voice, filterFactory, gainFactory } = await prepare();
    voice.setBandGains(AIR, 0);
    const { level, filters } = stageNodes(filterFactory, gainFactory);
    const first = audioContextMock.createBiquadFilter();
    const second = audioContextMock.createBiquadFilter();
    voice.addFilters([first, second]);
    voice.setFilterOrder([second, first]);
    voice.play();
    voice.pause();
    voice.play();
    voice.setPanType("stereo", audioContextMock);
    expectPath(
      voice.source!,
      [second, first, voice.gainNode!, level, ...filters, voice.panner!, voice._directOutput, voice.outputNode],
      cacophony.master.input,
    );
    sound.cleanup();
  });

  it("disconnects and cancels owned nodes on cleanup and rejects later calls", async () => {
    const { sound, voice, filterFactory, gainFactory } = await prepare();
    voice.setBandGains(AIR);
    const { level, filters } = stageNodes(filterFactory, gainFactory);
    const panner = voice.panner!;
    const levelCancel = vi.spyOn(level.gain, "cancelScheduledValues");
    voice.cleanup();
    expectNotReachable(level, panner);
    for (const filter of filters) expectNotReachable(filter, panner);
    expect(levelCancel).toHaveBeenCalledOnce();
    expect(() => voice.setBandGains(AIR)).toThrow(/cleaned up/);
    sound.cleanup();
  });
});
