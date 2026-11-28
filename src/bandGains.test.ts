import { describe, expect, it } from "vitest";
import { BAND_FLOOR_DB } from "./bandGainStage";
import {
  BAND_SECTIONS,
  cascadeMagnitudeDb,
  designBandGains,
  OCTAVE_BAND_CENTERS,
  OCTAVE_BAND_COUNT,
  validateBandGains,
} from "./bandGains";

const EXAMPLES: Record<string, number[]> = {
  "air, moderate": [0, 0, 0, -0.5, -1, -3, -10.6, -36.5],
  "air, steep": [0, -0.1, -0.4, -0.9, -2, -6, -21, -73],
  "door, flat -25 dB": new Array(8).fill(-25),
  "flat -60 dB": new Array(8).fill(-60),
  "alternating 12 dB": [0, -12, 0, -12, 0, -12, 0, -12],
  "wall, falling": [-3, -5, -8, -12, -18, -22, -26, -29],
};

/** Rendered dB at each band center for a design. */
function rendered(target: number[], sampleRate: number): number[] {
  const design = designBandGains(target, sampleRate, BAND_FLOOR_DB);
  return OCTAVE_BAND_CENTERS.map((f) => design.levelDb + cascadeMagnitudeDb(design.sectionGainsDb, f, sampleRate));
}

function expectMeetsTarget(target: number[], got: number[], tolerance = 1) {
  target.forEach((t, band) => {
    if (t > -30) expect(Math.abs(got[band] - t), `band ${OCTAVE_BAND_CENTERS[band]} Hz`).toBeLessThanOrEqual(tolerance);
    else expect(got[band], `band ${OCTAVE_BAND_CENTERS[band]} Hz`).toBeLessThanOrEqual(-30 + 1e-9);
  });
}

describe("octave band constant", () => {
  it("lists eight octave centers from 125 Hz to 16 kHz and cannot be mutated", () => {
    expect([...OCTAVE_BAND_CENTERS]).toEqual([125, 250, 500, 1000, 2000, 4000, 8000, 16000]);
    expect(OCTAVE_BAND_COUNT).toBe(8);
    expect(Object.isFrozen(OCTAVE_BAND_CENTERS)).toBe(true);
  });

  it("uses a low shelf, six peaking filters and a high shelf so the end bands hold to DC and Nyquist", () => {
    expect(BAND_SECTIONS.map((s) => s.type)).toEqual([
      "lowshelf",
      "peaking",
      "peaking",
      "peaking",
      "peaking",
      "peaking",
      "peaking",
      "highshelf",
    ]);
  });
});

describe("designBandGains (interaction-corrected cascade, Välimäki & Liski 2017)", () => {
  for (const sampleRate of [44_100, 48_000, 96_000]) {
    for (const [name, target] of Object.entries(EXAMPLES)) {
      it(`meets ${name} within 0.01 dB at every band center above -30 dB at ${sampleRate} Hz`, () => {
        expectMeetsTarget(target, rendered(target, sampleRate), 0.01);
      });
    }
  }

  it("keeps the end bands' attenuation beyond them instead of returning to unity", () => {
    const air = designBandGains(EXAMPLES["air, moderate"], 48_000, BAND_FLOOR_DB);
    expect(cascadeMagnitudeDb(air.sectionGainsDb, 20_000, 48_000)).toBeLessThan(-30);
    const bass = designBandGains([-12, 0, 0, 0, 0, 0, 0, 0], 48_000, BAND_FLOOR_DB);
    const below = bass.levelDb + cascadeMagnitudeDb(bass.sectionGainsDb, 30, 48_000);
    expect(below).toBeLessThan(-12 + 0.5);
    expect(below).toBeGreaterThan(-12 - 7);
  });

  it("puts a flat target entirely in the broadband level with flat sections", () => {
    const design = designBandGains(new Array(8).fill(-60), 48_000, BAND_FLOOR_DB);
    expect(design.levelDb).toBe(-60);
    expect([...design.sectionGainsDb].every((g) => g === 0)).toBe(true);
  });

  it("renders silence when every band is -Infinity dB", () => {
    const design = designBandGains(new Array(8).fill(Number.NEGATIVE_INFINITY), 48_000, BAND_FLOOR_DB);
    expect(design.levelDb).toBe(Number.NEGATIVE_INFINITY);
  });

  it("property: any target in 0..-60 dB is met at every band center (deterministic sweep)", () => {
    let seed = 12_345;
    const random = () => {
      seed = (seed * 16_807) % 2_147_483_647;
      return seed / 2_147_483_647;
    };
    for (const sampleRate of [32_000, 44_100, 48_000, 96_000]) {
      for (let n = 0; n < 60; n++) {
        let level = 0;
        const target =
          n % 3 === 0
            ? OCTAVE_BAND_CENTERS.map(() => -60 * random())
            : n % 3 === 1
              ? OCTAVE_BAND_CENTERS.map(() => (level -= 12 * random() * random()))
              : OCTAVE_BAND_CENTERS.map((f) => -random() * 1.8 * (f / 1000) ** 1.9);
        const design = designBandGains(target, sampleRate, BAND_FLOOR_DB);
        const got = OCTAVE_BAND_CENTERS.map(
          (f) => design.levelDb + cascadeMagnitudeDb(design.sectionGainsDb, f, sampleRate),
        );
        // Bands whose section sits at or above 0.45 fs are not shaped at this rate.
        const shaped = target.map((t, b) => (BAND_SECTIONS[b].frequency < 0.45 * sampleRate ? t : got[b]));
        expectMeetsTarget(shaped, got, 0.01);
      }
    }
  });

  it("warm-starts from a previous design and lands on the same response", () => {
    const first = designBandGains(EXAMPLES["air, steep"], 48_000, BAND_FLOOR_DB);
    const second = designBandGains(EXAMPLES["air, moderate"], 48_000, BAND_FLOOR_DB, first.sectionGainsDb);
    const cold = designBandGains(EXAMPLES["air, moderate"], 48_000, BAND_FLOOR_DB);
    for (const f of OCTAVE_BAND_CENTERS) {
      expect(cascadeMagnitudeDb(second.sectionGainsDb, f, 48_000)).toBeCloseTo(
        cascadeMagnitudeDb(cold.sectionGainsDb, f, 48_000),
        1,
      );
    }
  });
});

describe("validateBandGains", () => {
  it("accepts eight finite gains in [0, 1] and returns a frozen copy", () => {
    const input = [1, 0.5, 0, 1, 1, 1, 1, 0.25];
    const copy = validateBandGains(input, "test");
    expect(copy).toEqual(input);
    expect(copy).not.toBe(input);
    expect(Object.isFrozen(copy)).toBe(true);
  });

  it.each([
    [[1, 1, 1]],
    [[1, 1, 1, 1, 1, 1, 1, 1.5]],
    [[1, 1, 1, 1, 1, 1, 1, -0.1]],
    [[1, 1, 1, 1, 1, 1, 1, Number.NaN]],
  ])("rejects %j", (gains) => {
    expect(() => validateBandGains(gains, "test")).toThrow(RangeError);
  });
});
