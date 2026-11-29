import FFT from "fft.js";
import { describe, expect, it } from "vitest";

import { OCTAVE_BAND_CENTERS } from "./bandGains";
import {
  DIFFUSE_INTERAURAL_COHERENCE,
  DIFFUSE_MAX_LENGTH,
  DIFFUSE_ONSET_RAMP,
  diffuseImpulseLength,
  generateDiffuseImpulse,
  octaveBandWeights,
} from "./diffuseReverb";
import { bandAround, schroederT60 } from "./processors/decay-fit";
import { fdnDefaultEnergy } from "./processors/fdn-reverb-core";

const FS = 48000;
const flat = (t: number) => new Array(8).fill(t);
const db = (x: number) => 10 * Math.log10(x);
const energy = (x: ArrayLike<number>) => {
  let e = 0;
  for (let i = 0; i < x.length; i++) e += x[i] * x[i];
  return e;
};

/**
 * The eight bands of `signal` as the generator defines them: its zero-phase
 * band weights applied in the frequency domain over a zero-padded circular
 * buffer. A zero-phase band spreads before t = 0 as well as after; that part
 * sits at the end of the buffer, so the whole buffer is returned (all of the
 * band's energy, by Parseval). `causal` keeps only the signal's own span, for
 * a decay fit.
 */
function isolateBands(signal: ArrayLike<number>, causal = false): Float64Array[] {
  const size = 2 ** Math.ceil(Math.log2(2 * signal.length));
  const fft = new FFT(size);
  const input = new Float64Array(size);
  input.set(Array.from(signal));
  const spectrum = new Float64Array(2 * size);
  fft.realTransform(spectrum, input);
  fft.completeSpectrum(spectrum);
  return octaveBandWeights(size, FS).map((w) => {
    const filtered = new Float64Array(2 * size);
    for (let k = 0; k < size; k++) {
      const g = w[k <= size / 2 ? k : size - k];
      filtered[2 * k] = spectrum[2 * k] * g;
      filtered[2 * k + 1] = spectrum[2 * k + 1] * g;
    }
    const time = new Float64Array(2 * size);
    fft.inverseTransform(time, filtered);
    return Float64Array.from({ length: causal ? signal.length : size }, (_, n) => time[2 * n]);
  });
}

/** Measured room decays (Living Room, Garage, Bathroom) as the MOO sends them. */
const ROOMS: [string, number[]][] = [
  ["Living Room", [0.159, 0.279, 0.334, 0.363, 0.32, 0.271, 0.23, 0.193]],
  ["Garage", [0.702, 0.831, 0.851, 0.953, 0.911, 0.696, 0.476, 0.344]],
  ["Bathroom", [0.177, 0.459, 0.726, 0.759, 0.522, 0.393, 0.311, 0.248]],
];

describe("fdnDefaultEnergy", () => {
  it("returns the measured default-line energies at the table's decay times and interpolates linearly", () => {
    const table: [number, number][] = [
      [0.2, 0.01555],
      [0.5, 0.0645],
      [1, 0.15385],
      [2, 0.33775],
      [4, 0.7086],
      [8, 1.4522],
    ];
    for (const [t, k] of table) expect(fdnDefaultEnergy(t)).toBeCloseTo(k, 10);
    expect(fdnDefaultEnergy(0.75)).toBeCloseTo((0.0645 + 0.15385) / 2, 10);
  });

  it("is continuous at the table's ends and keeps rising outside them", () => {
    expect(fdnDefaultEnergy(0.2 - 1e-9) / fdnDefaultEnergy(0.2)).toBeCloseTo(1, 6);
    expect(fdnDefaultEnergy(8 + 1e-9) / fdnDefaultEnergy(8)).toBeCloseTo(1, 6);
    let previous = 0;
    for (const t of [0.001, 0.05, 0.1, 0.159, 0.2, 3, 8, 12, 20]) {
      const k = fdnDefaultEnergy(t);
      expect(k).toBeGreaterThan(previous);
      previous = k;
    }
  });
});

describe("octaveBandWeights", () => {
  it("gives eight non-negative band weights that add to exactly 1 at every bin", () => {
    const size = 16384;
    const weights = octaveBandWeights(size, FS);
    expect(weights).toHaveLength(8);
    for (let k = 0; k <= size / 2; k++) {
      let sum = 0;
      for (const w of weights) {
        expect(w[k]).toBeGreaterThanOrEqual(0);
        sum += w[k];
      }
      expect(sum).toBeCloseTo(1, 12);
    }
  });
});

describe("generateDiffuseImpulse", () => {
  it("is deterministic, two channels", () => {
    const decay = ROOMS[1][1];
    const a = generateDiffuseImpulse(decay, FS);
    const b = generateDiffuseImpulse(decay, FS);
    expect(a).toHaveLength(2);
    expect(Array.from(a[0])).toEqual(Array.from(b[0]));
    expect(Array.from(a[1])).toEqual(Array.from(b[1]));
  });

  it("gives its targets as Lindevald & Benade's two-ear correlation at the band centres", () => {
    const expected = [0.91, 0.66, 0.04, -0.02, 0, 0, 0, 0];
    DIFFUSE_INTERAURAL_COHERENCE.forEach((phi, b) => expect(Math.abs(phi - expected[b]!)).toBeLessThan(0.01));
  });

  for (const [room, decay] of ROOMS) {
    it(`gives the two channels each band's interaural coherence (${room}, within 0.1 over 8 seeds)`, () => {
      const sums = new Array(8).fill(0);
      for (let seed = 0; seed < 8; seed++) {
        const [left, right] = generateDiffuseImpulse(decay, FS, 2, 0x2f6b9d13 + 2 * seed);
        const l = isolateBands(left!);
        const r = isolateBands(right!);
        l.forEach((band, b) => {
          let cross = 0;
          for (let i = 0; i < band.length; i++) cross += band[i]! * r[b]![i]!;
          sums[b] += cross / Math.sqrt(energy(band) * energy(r[b]!));
        });
      }
      sums.forEach((sum, b) => {
        const measured = sum / 8;
        expect(
          Math.abs(measured - DIFFUSE_INTERAURAL_COHERENCE[b]!),
          `${OCTAVE_BAND_CENTERS[b]} Hz: ${measured.toFixed(3)}`,
        ).toBeLessThan(0.1);
      });
    }, 30000);

    it(`keeps each channel's band energy at the FDN calibration (${room}, within 0.1 dB)`, () => {
      const impulse = new Float64Array(FS / 2);
      impulse[0] = 1;
      const shares = isolateBands(impulse).map(energy);
      for (const channel of generateDiffuseImpulse(decay, FS)) {
        isolateBands(channel).forEach((band, b) => {
          const target = fdnDefaultEnergy(decay[b]!) * shares[b]!;
          expect(Math.abs(db(energy(band) / target)), `${OCTAVE_BAND_CENTERS[b]} Hz`).toBeLessThan(0.1);
        });
      }
    });
  }

  it("starts from silence through the onset ramp and runs until the slowest band is 60 dB down", () => {
    const decay = ROOMS[2][1];
    const [left] = generateDiffuseImpulse(decay, FS);
    expect(left.length).toBe(Math.ceil(0.759 * FS));
    expect(diffuseImpulseLength(flat(30), FS)).toBe(DIFFUSE_MAX_LENGTH * FS);
    // Silence to within the zero-phase band filters' spread before the onset (below -80 dB).
    const peak0 = left.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    expect(Math.abs(left[0])).toBeLessThan(1e-4 * peak0);
    const ramp = Math.round(DIFFUSE_ONSET_RAMP * FS);
    const peak = left.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    for (let i = 0; i < ramp / 8; i++) expect(Math.abs(left[i])).toBeLessThan(0.1 * peak);
  });

  for (const t of [0.2, 0.5, 1, 4]) {
    it(`carries the FDN default lines' energy per channel at a flat ${t} s decay (within 0.5 dB)`, () => {
      for (const channel of generateDiffuseImpulse(flat(t), FS)) {
        expect(Math.abs(db(energy(channel) / fdnDefaultEnergy(t)))).toBeLessThan(0.5);
      }
    });
  }

  for (const [room, decay] of ROOMS) {
    it(`carries the FDN default lines' energy at each band's decay time (${room}, within 0.5 dB)`, () => {
      const impulse = new Float64Array(FS / 2);
      impulse[0] = 1;
      const shares = isolateBands(impulse).map(energy);
      for (const channel of generateDiffuseImpulse(decay, FS)) {
        isolateBands(channel).forEach((band, b) => {
          const target = fdnDefaultEnergy(decay[b]) * shares[b];
          expect(Math.abs(db(energy(band) / target)), `${OCTAVE_BAND_CENTERS[b]} Hz`).toBeLessThan(0.5);
        });
      }
    });

    it(`decays at each band's T60 (${room}, within 10%)`, () => {
      // Per band, the room's T60 for that band given to every band, measured
      // through an octave-band filter as the FDN's T60 test measures (same band
      // choice, time-reversed filtering), with the decay curves of sixteen
      // realizations summed. A single realization in a narrow low band scatters +-20%, and a
      // slower neighbouring band leaks through the analysis filter's skirt
      // (125 Hz at 0.159 s beside 0.279 s: a third-octave filter reads 0.180 s
      // where the generator's flat 0.159 s reads 0.156 s): neither is the
      // generator's decay. Band energies, where neighbours differ, are checked above.
      // The two channels of one seed are correlated at low frequencies (0.91 at
      // 125 Hz), so each seed contributes one channel, alternating: sixteen
      // independent realizations, both channels covered.
      for (const [band, f] of OCTAVE_BAND_CENTERS.entries()) {
        const t = decay[band];
        const octaves = [1 / 6, 1 / 3, 1 / 2, 1].find((o) => f * (2 ** (o / 2) - 2 ** (-o / 2)) * t >= 16) ?? 1;
        const filtered = Array.from({ length: 16 }, (_, i) => {
          const ir = generateDiffuseImpulse(flat(t), FS, 2, 0x2f6b9d13 + 2 * i)[i % 2]!;
          return bandAround(ir.slice().reverse(), f, FS, octaves).reverse();
        });
        const measured = schroederT60(filtered, FS);
        expect(Math.abs(measured / t - 1), `${f} Hz: ${measured.toFixed(3)} s`).toBeLessThan(0.1);
      }
    }, 30000);
  }
});
