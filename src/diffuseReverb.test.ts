import { describe, expect, it } from "vitest";

import { OCTAVE_BAND_CENTERS } from "./bandGains";
import {
  DIFFUSE_MAX_LENGTH,
  DIFFUSE_ONSET_RAMP,
  diffuseImpulseLength,
  generateDiffuseImpulse,
  splitOctaveBands,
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

describe("splitOctaveBands", () => {
  it("splits into eight bands that sum to an allpass (flat magnitude)", () => {
    const n = 16384;
    const impulse = new Float64Array(n);
    impulse[0] = 1;
    const bands = splitOctaveBands(impulse, FS);
    expect(bands).toHaveLength(8);
    const sum = new Float64Array(n);
    for (const band of bands) for (let i = 0; i < n; i++) sum[i] += band[i];
    for (const f of [40, 125, 177, 300, 707, 1000, 2828, 5657, 11314, 20000]) {
      let re = 0;
      let im = 0;
      for (let i = 0; i < n; i++) {
        re += sum[i] * Math.cos((2 * Math.PI * f * i) / FS);
        im -= sum[i] * Math.sin((2 * Math.PI * f * i) / FS);
      }
      expect(Math.abs(20 * Math.log10(Math.hypot(re, im))), `${f} Hz`).toBeLessThan(0.01);
    }
  });
});

describe("generateDiffuseImpulse", () => {
  it("is deterministic, two channels of independent noise", () => {
    const decay = ROOMS[1][1];
    const a = generateDiffuseImpulse(decay, FS);
    const b = generateDiffuseImpulse(decay, FS);
    expect(a).toHaveLength(2);
    expect(Array.from(a[0])).toEqual(Array.from(b[0]));
    expect(Array.from(a[1])).toEqual(Array.from(b[1]));
    let cross = 0;
    for (let i = 0; i < a[0].length; i++) cross += a[0][i] * a[1][i];
    expect(Math.abs(cross / Math.sqrt(energy(a[0]) * energy(a[1])))).toBeLessThan(0.05);
  });

  it("starts from silence through the onset ramp and runs until the slowest band is 60 dB down", () => {
    const decay = ROOMS[2][1];
    const [left] = generateDiffuseImpulse(decay, FS);
    expect(left.length).toBe(Math.ceil(0.759 * FS));
    expect(diffuseImpulseLength(flat(30), FS)).toBe(DIFFUSE_MAX_LENGTH * FS);
    expect(left[0]).toBe(0);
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
      const shares = splitOctaveBands(impulse, FS, false).map(energy);
      for (const channel of generateDiffuseImpulse(decay, FS)) {
        splitOctaveBands(Float64Array.from(channel), FS, false).forEach((band, b) => {
          const target = fdnDefaultEnergy(decay[b]) * shares[b];
          expect(Math.abs(db(energy(band) / target)), `${OCTAVE_BAND_CENTERS[b]} Hz`).toBeLessThan(0.5);
        });
      }
    });

    it(`decays at each band's T60 (${room}, within 10%)`, () => {
      const channels = generateDiffuseImpulse(decay, FS);
      for (const [band, f] of OCTAVE_BAND_CENTERS.entries()) {
        // Same band choice and time-reversed filtering as the FDN's T60 test.
        const octaves =
          [1 / 6, 1 / 3, 1 / 2, 1].find((o) => f * (2 ** (o / 2) - 2 ** (-o / 2)) * decay[band] >= 16) ?? 1;
        const filtered = channels.map((ir) => bandAround(ir.slice().reverse(), f, FS, octaves).reverse());
        const measured = schroederT60(filtered, FS);
        expect(Math.abs(measured / decay[band] - 1), `${f} Hz: ${measured.toFixed(3)} s`).toBeLessThan(0.1);
      }
    });
  }
});
