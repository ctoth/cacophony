import { describe, expect, it } from "vitest";

import { biquadMagnitudeDb, OCTAVE_BAND_CENTERS } from "../bandGains";
import {
  buildHadamardMatrix,
  buildVelvetNoise,
  coprimeNear,
  cyclicColumnShift,
  designLineAbsorption,
  FdnReverbBank,
  type FdnReverbParams,
  FdnReverbProcessor,
} from "./fdn-reverb-core";

const FS = 48000;

/** Deterministic linear-congruential RNG in [0,1) so velvet noise is reproducible. */
function makeRng(seed = 1): () => number {
  let state = seed >>> 0;
  return () => {
    // Numerical Recipes LCG constants.
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** The same T60 in every octave band. */
function flat(t60: number): number[] {
  return new Array(8).fill(t60);
}

const baseParams: FdnReverbParams = {
  decayTimes: flat(1.0),
  preDelay: 0,
  diffusion: 0,
  mix: 1,
};

/** Feed an impulse, return the wet output of `n` samples. */
function impulseResponse(proc: FdnReverbProcessor, n: number, params: FdnReverbParams): Float32Array {
  const input = new Float32Array(n);
  input[0] = 1;
  const output = new Float32Array(n);
  proc.process(input, output, params);
  return output;
}

/** Total energy (Σ x²) over a window. */
function energy(buf: Float32Array, start = 0, end = buf.length): number {
  let e = 0;
  for (let i = start; i < end; i++) e += buf[i] * buf[i];
  return e;
}

/**
 * Echo-density proxy: number of NONZERO impulse-response taps in [start,end).
 * Echo density is literally the count of distinct echoes (nonzero taps) per unit
 * time (Schlecht 2020 §VI; Fagerström 2020 §2.2). A sparse response has few
 * nonzero taps; scattering (DFM) and per-line velvet diffusion create additional
 * distinct echo arrivals, so this count rises as echo density rises. An absolute
 * epsilon (not a peak-relative threshold) is used so the measure counts genuine
 * echoes regardless of overall level.
 */
function nonzeroTaps(buf: Float32Array, start: number, end: number, eps = 1e-7): number {
  let count = 0;
  for (let i = start; i < end; i++) if (Math.abs(buf[i]) > eps) count++;
  return count;
}

describe("minDelay line design", () => {
  it("keeps the first target and makes every pair of lines coprime", () => {
    const lines = coprimeNear([617, 769, 919, 1097, 1259, 1429, 1607, 1789].map((d) => (d * 325.44) / 617));
    expect(lines[0]).toBe(325);
    for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        let [a, b] = [lines[i], lines[j]];
        while (b) [a, b] = [b, a % b];
        expect(a, `${lines[i]}, ${lines[j]}`).toBe(1);
      }
    }
    expect(lines).toEqual([...lines].sort((x, y) => x - y));
  });

  it("shifts the Hadamard columns into a non-symmetric orthogonal matrix", () => {
    const n = 8;
    const u = cyclicColumnShift(buildHadamardMatrix(n), n);
    let asymmetric = false;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        let dot = 0;
        for (let k = 0; k < n; k++) dot += u[k * n + i] * u[k * n + j];
        expect(dot).toBeCloseTo(i === j ? 1 : 0, 6);
        if (Math.abs(u[i * n + j] - u[j * n + i]) > 1e-6) asymmetric = true;
      }
    }
    expect(asymmetric).toBe(true);
  });
});

describe("buildHadamardMatrix — lossless feedback matrix (Schlecht 2019 §III, degree-0 paraunitary)", () => {
  it("unit: produces ±1/√N entries for N=4 and N=8", () => {
    for (const n of [4, 8]) {
      const h = buildHadamardMatrix(n);
      const expectedMag = 1 / Math.sqrt(n);
      for (let i = 0; i < n * n; i++) {
        expect(Math.abs(Math.abs(h[i]) - expectedMag)).toBeLessThan(1e-6);
      }
    }
  });

  it("property: HᵀH = I (orthonormal ⇒ paraunitary ⇒ lossless core)", () => {
    for (const n of [4, 8]) {
      const h = buildHadamardMatrix(n);
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          let dot = 0;
          for (let k = 0; k < n; k++) dot += h[k * n + r] * h[k * n + c];
          expect(dot).toBeCloseTo(r === c ? 1 : 0, 5);
        }
      }
    }
  });

  it("rejects non-power-of-two sizes", () => {
    expect(() => buildHadamardMatrix(3)).toThrow();
    expect(() => buildHadamardMatrix(6)).toThrow();
  });
});

describe("buildVelvetNoise — sparse ±1 diffuser (Fagerström 2020 §2.3, eqs 4-7)", () => {
  it("unit: every tap sign is exactly +1 or −1 (eq 6)", () => {
    const taps = buildVelvetNoise(FS, 1000, FS, makeRng());
    for (const t of taps) {
      expect(t.sign === 1 || t.sign === -1).toBe(true);
    }
  });

  it("unit: number of impulses ≈ M = L_s / T_d (eqs 4-5)", () => {
    const lengthSamples = FS; // 1 s
    const density = 1000; // ρ_d pulses/s
    const tdGrid = FS / density; // T_d
    const expectedM = Math.floor(lengthSamples / tdGrid); // M
    const taps = buildVelvetNoise(lengthSamples, density, FS, makeRng());
    // Some taps may round past the end and be dropped; allow ±1.
    expect(Math.abs(taps.length - expectedM)).toBeLessThanOrEqual(1);
  });

  it("property: rendered sequence holds only values in {−1, 0, +1}", () => {
    const length = 4000;
    const taps = buildVelvetNoise(length, 2000, FS, makeRng(7));
    const seq = new Float32Array(length);
    for (const t of taps) seq[t.location] = t.sign;
    for (let i = 0; i < length; i++) {
      expect(seq[i] === -1 || seq[i] === 0 || seq[i] === 1).toBe(true);
    }
  });

  it("property: higher density ρ_d ⇒ more impulses (smaller grid T_d)", () => {
    const length = FS;
    let prev = -1;
    for (const density of [250, 500, 1000, 2000]) {
      const m = buildVelvetNoise(length, density, FS, makeRng(3)).length;
      expect(m).toBeGreaterThan(prev);
      prev = m;
    }
  });

  it("property: taps are unique-ish locations within bounds", () => {
    const length = 2000;
    const taps = buildVelvetNoise(length, 1000, FS, makeRng(11));
    for (const t of taps) {
      expect(t.location).toBeGreaterThanOrEqual(0);
      expect(t.location).toBeLessThan(length);
    }
  });
});

describe("FdnReverbProcessor — FDN reverb core (Schlecht 2019 + Jot 1991 + Fagerström 2020)", () => {
  it("unit: silence in ⇒ silence out (finite, zero)", () => {
    const proc = new FdnReverbProcessor(FS, 8, makeRng());
    const out = new Float32Array(2048);
    proc.process(new Float32Array(2048), out, baseParams);
    for (let i = 0; i < out.length; i++) {
      expect(Number.isFinite(out[i])).toBe(true);
      expect(out[i]).toBe(0);
    }
  });

  it("unit: impulse response is entirely finite (no NaN/Inf over a long tail)", () => {
    const proc = new FdnReverbProcessor(FS, 8, makeRng());
    const out = impulseResponse(proc, FS * 4, { ...baseParams, decayTimes: flat(2) });
    for (let i = 0; i < out.length; i++) {
      expect(Number.isFinite(out[i])).toBe(true);
    }
  });

  it("unit: impulse response is bounded (no runaway blow-up over a 4 s tail)", () => {
    const proc = new FdnReverbProcessor(FS, 8, makeRng());
    const out = impulseResponse(proc, FS * 4, { ...baseParams, decayTimes: flat(2) });
    let peak = 0;
    for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
    // A lossless core fed a unit impulse can never produce a sample whose
    // magnitude exceeds a small constant; assert a generous ceiling.
    expect(peak).toBeLessThan(4);
  });

  it("unit: the tail decays — late-window energy is far below early-window energy", () => {
    const proc = new FdnReverbProcessor(FS, 8, makeRng());
    const out = impulseResponse(proc, FS * 3, { ...baseParams, decayTimes: flat(1) });
    const early = energy(out, 0, FS / 2); // first 0.5 s
    const late = energy(out, FS * 2, FS * 3); // 2.0–3.0 s
    expect(late).toBeLessThan(early * 0.1);
  });

  it("property: larger T60 ⇒ slower decay (more late-tail energy)", () => {
    // Compare late-window energy across a sweep of T60. Monotone non-decreasing.
    const lateEnergies: number[] = [];
    for (const t60 of [0.3, 0.6, 1.0, 2.0, 4.0]) {
      const proc = new FdnReverbProcessor(FS, 8, makeRng());
      const out = impulseResponse(proc, FS * 5, { ...baseParams, decayTimes: flat(t60) });
      lateEnergies.push(energy(out, FS * 2, FS * 3)); // fixed 2-3 s window
    }
    for (let i = 1; i < lateEnergies.length; i++) {
      expect(lateEnergies[i]).toBeGreaterThanOrEqual(lateEnergies[i - 1]);
    }
  });

  it("property: stability sweep — long-tail energy never diverges for any decay or band tilt", () => {
    // Deterministic range loop (project property-test style). For a sweep of
    // decay and per-band tilt (HF decay shorter by up to 20:1), a unit impulse
    // must leave the tail bounded: the last-second energy must be finite and
    // small (lossless core + absorption below unity ⇒ poles inside the unit circle).
    for (const t60 of [0.1, 0.5, 1, 2, 5, 10]) {
      for (const tilt of [1, 2, 5, 20]) {
        for (const n of [4, 8] as const) {
          const proc = new FdnReverbProcessor(FS, n, makeRng());
          // 4 s render: an unstable (energy-growing) core blows past the ceiling
          // far inside this window, so 4 s is ample to catch divergence while
          // keeping the full 6×4×2 = 48-config sweep fast (per-line velvet adds
          // real per-sample cost — Fagerström 2020 — so we don't over-render).
          const decayTimes = flat(t60).map((t, b) => Math.max(0.001, t / tilt ** (b / 7)));
          const out = impulseResponse(proc, FS * 4, { ...baseParams, decayTimes });
          const tailEnergy = energy(out, FS * 3, FS * 4); // last second
          expect(Number.isFinite(tailEnergy)).toBe(true);
          // Energy injected by a unit impulse is 1; a lossless-core-with-decay
          // tail can never accumulate more than the input, let alone diverge.
          expect(tailEnergy).toBeLessThan(10);
        }
      }
    }
    // 48-config sweep × 4 s @ 48 kHz with per-line velvet cost runs ~3 s
    // locally but ~5.6 s on the 2-core CI runner, past the 5 s default. Give
    // it headroom rather than thin the coverage — the full sweep is the point.
  }, 30000);

  it("property: shorter HF decay ⇒ no MORE total tail energy than a flat decay (absorption only removes)", () => {
    const proc0 = new FdnReverbProcessor(FS, 8, makeRng(5));
    const out0 = impulseResponse(proc0, FS * 3, { ...baseParams, decayTimes: flat(2) });
    const procD = new FdnReverbProcessor(FS, 8, makeRng(5));
    const outD = impulseResponse(procD, FS * 3, { ...baseParams, decayTimes: [2, 2, 2, 1.6, 1.2, 0.8, 0.5, 0.3] });
    expect(energy(outD, FS, FS * 3)).toBeLessThanOrEqual(energy(out0, FS, FS * 3) + 1e-6);
  });

  it("unit: mix=0 is fully dry (output equals input impulse, no tail)", () => {
    const proc = new FdnReverbProcessor(FS, 8, makeRng());
    const out = impulseResponse(proc, 2048, { ...baseParams, mix: 0 });
    expect(out[0]).toBeCloseTo(1, 6);
    for (let i = 1; i < out.length; i++) expect(out[i]).toBeCloseTo(0, 6);
  });

  it("unit: velvet diffusion stays finite (multiplication-free add structure)", () => {
    const proc = new FdnReverbProcessor(FS, 8, makeRng());
    const out = impulseResponse(proc, FS, { ...baseParams, decayTimes: flat(1), diffusion: 1 });
    for (let i = 0; i < out.length; i++) expect(Number.isFinite(out[i])).toBe(true);
  });

  it("exposes a power-of-two-validated size and an orthonormal feedback matrix", () => {
    const proc = new FdnReverbProcessor(FS, 4, makeRng());
    expect(proc.size).toBe(4);
    expect(proc.feedbackMatrix.length).toBe(16);
    expect(() => new FdnReverbProcessor(FS, 5 as 4)).toThrow();
  });
});

describe("DFM scattering — Delay Feedback Matrix A(z)=H·D_κ(z) (Schlecht 2020 §IV-A, eq. 14)", () => {
  // Small N=4 — the regime where a scalar feedback matrix is genuinely sparse and
  // the scattering benefit is clearest (Schlecht 2020 §VII: "N=4 with an FFM
  // matches the echo density a scalar matrix needs N=16 for"). Short, mutually
  // separated delay lines so the early response is a handful of distinct echoes
  // that the per-path feedback delays then scatter into more.
  const N = 4;
  const SHORT_DELAYS = [97, 131, 173, 211];
  const SCALAR_K = [0, 0, 0, 0]; // D_κ = I ⇒ A(z) = H (scalar Hadamard baseline)
  const DFM_K = [5, 11, 17, 29]; // small, mutually-spread per-path delays κ_i

  function makeScalar(): FdnReverbProcessor {
    return new FdnReverbProcessor(FS, N, makeRng(2), SHORT_DELAYS, SCALAR_K);
  }
  function makeDfm(): FdnReverbProcessor {
    return new FdnReverbProcessor(FS, N, makeRng(2), SHORT_DELAYS, DFM_K);
  }

  it("unit: scalar baseline reports κ_i = 0; DFM reports the spread", () => {
    expect(makeScalar().feedbackDelays).toEqual(SCALAR_K);
    expect(makeDfm().feedbackDelays).toEqual(DFM_K);
  });

  it("property: DFM scattering raises EARLY echo density vs the scalar matrix", () => {
    // Diffusion OFF so this isolates the FEEDBACK-MATRIX scattering: the only
    // difference between the two processors is D_κ. Echo density = the number of
    // distinct nonzero echoes (impulse-response taps) in the early response. The
    // per-path delays D_κ create additional distinct echo arrival times every
    // traversal (Schlecht 2020 eq. 36: echo gain is a PRODUCT over the path, so
    // each internal delay multiplies the echo count), so the DFM produces
    // strictly more early taps. The benefit is in the early window (≤30 ms, the
    // mixing-onset region the paper targets); a lossless scalar matrix fills in
    // later since total energy is conserved either way.
    const p = { ...baseParams, decayTimes: flat(1.5), diffusion: 0 };
    const scalarOut = impulseResponse(makeScalar(), FS, p);
    const dfmOut = impulseResponse(makeDfm(), FS, p);
    const win = Math.round(0.025 * FS); // first 25 ms — the early mixing region
    const scalarTaps = nonzeroTaps(scalarOut, 0, win);
    const dfmTaps = nonzeroTaps(dfmOut, 0, win);
    expect(dfmTaps).toBeGreaterThan(scalarTaps);
  });

  it("property: DFM core stays lossless/stable (no energy blow-up, bounded tail)", () => {
    // Scattering must not break paraunitarity: a pure-delay diagonal times a
    // unitary U is still lossless (Schlecht 2020 §III). Tail must stay bounded.
    const out = impulseResponse(makeDfm(), FS * 5, { ...baseParams, decayTimes: flat(2), diffusion: 0 });
    let peak = 0;
    for (let i = 0; i < out.length; i++) {
      expect(Number.isFinite(out[i])).toBe(true);
      peak = Math.max(peak, Math.abs(out[i]));
    }
    expect(peak).toBeLessThan(4);
    expect(energy(out, FS * 4, FS * 5)).toBeLessThan(10);
  });
});

describe("Per-line velvet diffusion — VFDN single (Fagerström 2020 §3, eqs. 11-12)", () => {
  it("unit: each delay line carries its OWN velvet filter (distinct, ~M taps each)", () => {
    // VFDN single = one VNS per delay line, NOT one shared diffuser. There must
    // be N tap-count entries and each must hold a nonzero number of impulses.
    const proc = new FdnReverbProcessor(FS, 8, makeRng());
    const counts = proc.velvetTapCounts;
    expect(counts.length).toBe(8);
    for (const m of counts) expect(m).toBeGreaterThan(0);
  });

  it("property: per-line velvet diffusion raises early echo density vs diffusion off", () => {
    // Same processor (same delays, same DFM, same RNG) — only `diffusion`
    // differs. Turning the per-line VNS filters on must smear each line's INPUT
    // INJECTION into many more sparse echoes (Fagerström 2020 eq. 8), so the
    // early-window tap count rises. With diffusion OFF the only spreading is the
    // DFM; ON adds the per-line velvet on top.
    const dry = impulseResponse(new FdnReverbProcessor(FS, 8, makeRng(9)), FS, {
      ...baseParams,
      decayTimes: flat(1.5),
      diffusion: 0,
    });
    const diffused = impulseResponse(new FdnReverbProcessor(FS, 8, makeRng(9)), FS, {
      ...baseParams,
      decayTimes: flat(1.5),
      diffusion: 1,
    });
    const win = Math.round(0.1 * FS); // first 0.1 s
    expect(nonzeroTaps(diffused, 0, win)).toBeGreaterThan(nonzeroTaps(dry, 0, win));
  });

  it("property: distinct per-line velvet raises early density more than identical shared filters", () => {
    // Fagerström 2020 eq. 11 (single input-set placement): a DISTINCT per-line VNS
    // on each line's input injection decorrelates the lines and raises early echo
    // density vs. one shared diffuser writing the same sequence into every line
    // (correlated injection — the degenerate case codex flagged). This is the
    // input-set effect, NOT the ≈ M² input+output compounding of eq. 12 (not
    // implemented here). The genuine per-line build must reach a higher early density.
    const win = Math.round(0.1 * FS);
    const p = { ...baseParams, decayTimes: flat(1.5), diffusion: 1 };

    // Genuine VFDN single: distinct VNS per line (the RNG advances across lines).
    const perLine = impulseResponse(new FdnReverbProcessor(FS, 8, makeRng(4)), FS, p);

    // Degenerate shared-diffuser case: an RNG that RESTARTS its stream at the
    // same seed at the start of every line's draws, so all N velvet filters come
    // out identical (each line gets the same VNS ⇒ correlated injection).
    const sharedSeed = 4;
    const drawsPerLine = new FdnReverbProcessor(FS, 8, makeRng(sharedSeed)).velvetTapCounts[0] * 2;
    let drawCount = 0;
    let state = sharedSeed >>> 0;
    const repeatingRng = () => {
      if (drawCount % drawsPerLine === 0) state = sharedSeed >>> 0; // restart per line
      drawCount++;
      state = (1664525 * state + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const sharedProc = new FdnReverbProcessor(FS, 8, repeatingRng);
    const counts = sharedProc.velvetTapCounts;
    expect(counts.every((c) => c === counts[0])).toBe(true); // all lines identical
    const shared = impulseResponse(sharedProc, FS, p);

    expect(nonzeroTaps(perLine, 0, win)).toBeGreaterThan(nonzeroTaps(shared, 0, win));
  });
});

describe("Per-band decay (Schlecht & Habets 2017 per-line absorption)", () => {
  const RATIO_20 = [4, 3.2, 2.6, 2, 1.4, 0.9, 0.45, 0.2];
  const RATIO_10 = [2, 1.9, 1.7, 1.5, 1.2, 0.9, 0.5, 0.2];

  it("designs each line's attenuation within 0.5 dB of -60 L/(fs T60) at every band center, up to 20:1", () => {
    for (const fs of [44_100, 48_000, 96_000]) {
      for (const decayTimes of [flat(1.5), RATIO_10, RATIO_20, [0.2, 0.3, 0.5, 0.8, 1.2, 2, 3, 4]]) {
        for (const loop of [624, 1100, 1862, 3700]) {
          const { level, coefficients } = designLineAbsorption(loop, decayTimes, fs);
          for (const [band, f] of OCTAVE_BAND_CENTERS.entries()) {
            const w = (2 * Math.PI * f) / fs;
            let db = 20 * Math.log10(level);
            for (let k = 0; k < coefficients.length; k += 5) {
              db += biquadMagnitudeDb(
                Array.from(coefficients.subarray(k, k + 5)) as [number, number, number, number, number],
                w,
              );
            }
            const target = (-60 * loop) / (fs * decayTimes[band]);
            expect(Math.abs(db - target), `${fs} Hz, loop ${loop}, band ${f}`).toBeLessThan(0.5);
          }
        }
      }
    }
  });

  /**
   * Band-pass around `center` spanning `octaves` (eighth-order Butterworth
   * high-pass and low-pass at center·2^(∓octaves/2)).
   */
  function bandAround(signal: Float32Array, center: number, fs: number, octaves: number): Float64Array {
    const sections: number[][] = [];
    for (const q of [0.5098, 0.6013, 0.9, 2.5629]) {
      for (const [type, f] of [
        ["highpass", center / 2 ** (octaves / 2)],
        ["lowpass", Math.min(center * 2 ** (octaves / 2), 0.49 * fs)],
      ] as const) {
        const w0 = (2 * Math.PI * f) / fs;
        const alpha = Math.sin(w0) / (2 * q);
        const cos = Math.cos(w0);
        const b =
          type === "lowpass" ? [(1 - cos) / 2, 1 - cos, (1 - cos) / 2] : [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2];
        const a0 = 1 + alpha;
        sections.push([b[0] / a0, b[1] / a0, b[2] / a0, (-2 * cos) / a0, (1 - alpha) / a0]);
      }
    }
    let x = Float64Array.from(signal);
    for (const [b0, b1, b2, a1, a2] of sections) {
      const y = new Float64Array(x.length);
      let z1 = 0;
      let z2 = 0;
      for (let i = 0; i < x.length; i++) {
        const out = b0 * x[i] + z1;
        z1 = b1 * x[i] - a1 * out + z2;
        z2 = b2 * x[i] - a2 * out;
        y[i] = out;
      }
      x = y;
    }
    return x;
  }

  /**
   * T60 from Schroeder backward integration of the summed band energy of
   * several responses (an ensemble average), line fit between -5 and -25 dB
   * (T20 extrapolated to 60 dB).
   */
  function schroederT60(bands: Float64Array[], fs: number): number {
    const length = bands[0].length;
    const edc = new Float64Array(length);
    let acc = 0;
    for (let i = length - 1; i >= 0; i--) {
      for (const band of bands) acc += band[i] * band[i];
      edc[i] = acc;
    }
    let n = 0;
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    for (let i = 0; i < length; i++) {
      const y = 10 * Math.log10(edc[i] / edc[0]);
      if (y > -5) continue;
      if (y < -25) break;
      const x = i / fs;
      n++;
      sx += x;
      sy += y;
      sxx += x * x;
      sxy += x * y;
    }
    return -60 / ((n * sxy - sx * sy) / (n * sxx - sx * sx));
  }

  const PROFILES: [string, number[]][] = [
    ["falling 10:1", RATIO_10],
    ["falling 20:1", RATIO_20],
    ["geometric 20:1", [4, 2.61, 1.71, 1.12, 0.73, 0.48, 0.31, 0.2]],
    ["rising 20:1", [0.2, 0.31, 0.48, 0.73, 1.12, 1.71, 2.61, 4]],
    ["room with air absorption", [1.8, 1.7, 1.6, 1.5, 1.4, 1.2, 0.8, 0.35]],
    ["flat 0.4 s", flat(0.4)],
  ];

  for (const [name, decayTimes, minDelay] of [
    ...PROFILES.map(([n, d]) => [n, d, undefined] as const),
    ...PROFILES.map(([n, d]) => [`${n}, minDelay 6.78 ms`, d, 0.00678] as const),
  ]) {
    it(`measured T60 per band is within 10% of the request (${name})`, () => {
      // Four output channels: the bank's cores differ in their line lengths and
      // velvet sequences, so their modes differ. Summing their band energies is
      // an ensemble average; a single response at 125 Hz holds only a handful of
      // modes per third octave, and its fitted T60 scatters by ±15% at short decays.
      const bank = new FdnReverbBank(FS, (channel) => makeRng(21 + channel), minDelay);
      const length = FS * 5;
      const impulse = new Float32Array(length);
      impulse[0] = 1;
      const outputs = Array.from({ length: 4 }, () => new Float32Array(length));
      bank.process([impulse], outputs, { ...baseParams, decayTimes, diffusion: 0.5 });
      for (const [band, f] of OCTAVE_BAND_CENTERS.entries()) {
        // The decay is specified at the band centers, so measure in the narrowest
        // band (1/6 octave and wider) whose bandwidth-decay product B·T60 reaches 16,
        // the reliability limit for band-filtered decays (ISO 3382-2). A narrow
        // band keeps the T60 slope across it small on steep profiles.
        const octaves =
          [1 / 6, 1 / 3, 1 / 2, 1].find((o) => f * (2 ** (o / 2) - 2 ** (-o / 2)) * decayTimes[band] >= 16) ?? 1;
        // Filter the time-reversed responses (Jacobsen 1987) so the band filter's
        // own ringing lands before the decay instead of lengthening it at short T60.
        const filtered = outputs.map((ir) => bandAround(ir.slice().reverse(), f, FS, octaves).reverse());
        const measured = schroederT60(filtered, FS);
        expect(Math.abs(measured / decayTimes[band] - 1), `${f} Hz: ${measured.toFixed(3)} s`).toBeLessThan(0.1);
      }
    }, 30_000);
  }

  /** Mean per-channel energy of a two-channel bank's unit-impulse response (mix 1, diffusion 0.5). */
  function bankEnergy(t60: number, seed: number, minDelay?: number): number {
    const bank = new FdnReverbBank(FS, (channel) => makeRng(seed * 31 + channel), minDelay);
    const length = Math.round(FS * Math.max(1, 1.6 * t60));
    const impulse = new Float32Array(length);
    impulse[0] = 1;
    const outputs = [new Float32Array(length), new Float32Array(length)];
    bank.process([impulse], outputs, { ...baseParams, decayTimes: flat(t60), diffusion: 0.5 });
    return (energy(outputs[0]) + energy(outputs[1])) / 2;
  }

  it("keeps the default lines' energy within 0.5 dB at every decay time with minDelay (send calibration)", () => {
    for (const t60 of [0.2, 0.5, 1, 2, 4, 8]) {
      let reference = 0;
      let scaled = 0;
      for (let seed = 1; seed <= 3; seed++) {
        reference += bankEnergy(t60, seed);
        scaled += bankEnergy(t60, seed, 0.00678);
      }
      expect(Math.abs(10 * Math.log10(scaled / reference)), `${t60} s`).toBeLessThan(0.5);
    }
  }, 60_000);

  it("starts the reverberant output minDelay after the input", () => {
    const bank = new FdnReverbBank(FS, (channel) => makeRng(5 + channel), 0.00678);
    const impulse = new Float32Array(FS / 10);
    impulse[0] = 1;
    const outputs = [new Float32Array(FS / 10), new Float32Array(FS / 10)];
    bank.process([impulse], outputs, { ...baseParams, decayTimes: flat(0.4), diffusion: 0 });
    const first = outputs[0].findIndex((v) => v !== 0);
    expect(first).toBe(Math.round(0.00678 * FS));
    expect(outputs[1].findIndex((v) => v !== 0)).toBeGreaterThan(first);
  });

  it("output energy at mix 1 is affine in a flat T60 (reverb-send calibration)", () => {
    // K(T) = Σ y² for a unit impulse, mix 1, diffusion 0.5. Each loop pass loses
    // a fixed fraction, and the first output has already passed one loop, so
    // K ≈ k·T − b: proportional to T once T is long against the loop delays.
    const times = [0.5, 1, 2, 4, 8];
    const k = times.map((t60) => {
      const proc = new FdnReverbProcessor(FS, 8, makeRng(1));
      const ir = impulseResponse(proc, Math.round(FS * (t60 * 2 + 0.3)), {
        ...baseParams,
        decayTimes: flat(t60),
        diffusion: 0.5,
      });
      return energy(ir);
    });
    const n = times.length;
    const mx = times.reduce((a, b) => a + b) / n;
    const my = k.reduce((a, b) => a + b) / n;
    const slope =
      times.reduce((a, t, i) => a + (t - mx) * (k[i] - my), 0) / times.reduce((a, t) => a + (t - mx) ** 2, 0);
    const intercept = my - slope * mx;
    expect(slope).toBeGreaterThan(0.17);
    expect(slope).toBeLessThan(0.2);
    times.forEach((t, i) => expect(Math.abs(k[i] - (slope * t + intercept)) / k[i]).toBeLessThan(0.05));
  }, 30_000);
});
