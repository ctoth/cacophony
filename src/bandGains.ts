/**
 * Octave-band gain design shared by the per-voice band stage, early-reflection
 * images and the FDN reverb's per-line absorption filters.
 *
 * A fixed cascade of second-order sections renders eight octave-band gains:
 * a low shelf with its corner between the first two bands, peaking filters on
 * the six middle band centers, and a high shelf with its corner between the
 * last two bands.
 * Below the lowest and above the highest band center the response continues on
 * the shelf slopes toward the shelves' full gains; it does not climb back to
 * unity the way a peaking filter on an end band would. The extension can differ
 * from the end band's own gain by several dB when neighbouring bands differ
 * sharply (about 6 dB below 125 Hz for a 12 dB step between 125 and 250 Hz). Section gains (dB) are
 * solved per update so the cascade's magnitude at every band center equals the
 * target: the "interaction-corrected" cascade graphic equalizer of
 * V. Välimäki and J. Liski, "Accurate Cascade Graphic Equalizer", IEEE Signal
 * Processing Letters 24(2), 2017. Their least-squares solve against the
 * interaction matrix is the first Newton step from flat gains here; further
 * Newton steps re-linearize at the current gains until the error at every
 * band center is below 0.005 dB, which also covers steep and deep targets that
 * a single linear solve misses.
 *
 * Coefficients follow the Web Audio API BiquadFilterNode formulas (Audio EQ
 * Cookbook, shelves with slope 1), so the design matches what the native nodes
 * render. Pure math: no audio-context or worklet globals.
 */

/** Center frequencies (Hz) of the eight octave bands every band-gain API uses. */
export const OCTAVE_BAND_CENTERS: readonly [125, 250, 500, 1000, 2000, 4000, 8000, 16000] = Object.freeze([
  125, 250, 500, 1000, 2000, 4000, 8000, 16000,
] as const);

/** Number of octave bands, the length of every band-gain or band-decay array. */
export const OCTAVE_BAND_COUNT = 8;

/** @internal Biquad section type rendered by the cascade. */
export type BandSectionType = "lowshelf" | "peaking" | "highshelf";

/** @internal One second-order section of the cascade. */
export interface BandSection {
  readonly type: BandSectionType;
  /** Corner (shelf) or center (peaking) frequency in Hz. */
  readonly frequency: number;
  /** Peaking-filter Q; Web Audio shelves ignore Q. */
  readonly Q: number;
}

/** Peaking-filter Q of the middle sections (octave spacing). */
const PEAKING_Q = 1;

/**
 * Shelf corners sit half an octave inside the end bands (177 Hz and 11.3 kHz).
 * Measured against octave corners (250 Hz, 8 kHz): between band centers the
 * response follows a log-log interpolation of steep decay profiles within 6%
 * instead of 18% (in T60 terms, within a sixth of an octave of each center),
 * at the cost of larger section gains on pathological targets (52 vs 41 dB).
 */
const SHELF_CORNER_RATIO = Math.SQRT2;

/** @internal The fixed section layout, one section per band. */
export const BAND_SECTIONS: readonly BandSection[] = Object.freeze(
  OCTAVE_BAND_CENTERS.map((frequency, band): BandSection => {
    if (band === 0) return { type: "lowshelf", frequency: SHELF_CORNER_RATIO * frequency, Q: PEAKING_Q };
    if (band === OCTAVE_BAND_COUNT - 1) {
      return { type: "highshelf", frequency: frequency / SHELF_CORNER_RATIO, Q: PEAKING_Q };
    }
    return { type: "peaking", frequency, Q: PEAKING_Q };
  }),
);

/** Normalized biquad coefficients [b0, b1, b2, a1, a2] with a0 = 1. */
export type BiquadCoefficients = [number, number, number, number, number];

/**
 * @internal Coefficients of one section at `gainDb`, exactly as the Web Audio
 * BiquadFilterNode computes them (spec §BiquadFilterNode, Audio EQ Cookbook).
 */
export function sectionCoefficients(section: BandSection, gainDb: number, sampleRate: number): BiquadCoefficients {
  const A = 10 ** (gainDb / 40);
  const w0 = (2 * Math.PI * Math.min(section.frequency, sampleRate / 2)) / sampleRate;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  let b0: number;
  let b1: number;
  let b2: number;
  let a0: number;
  let a1: number;
  let a2: number;
  if (section.type === "peaking") {
    const alpha = sin / (2 * section.Q);
    b0 = 1 + alpha * A;
    b1 = -2 * cos;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cos;
    a2 = 1 - alpha / A;
  } else {
    // Shelf slope S = 1: alpha = sin(w0)/2 · sqrt(2).
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * (sin / Math.SQRT2);
    if (section.type === "lowshelf") {
      b0 = A * (A + 1 - (A - 1) * cos + twoSqrtAAlpha);
      b1 = 2 * A * (A - 1 - (A + 1) * cos);
      b2 = A * (A + 1 - (A - 1) * cos - twoSqrtAAlpha);
      a0 = A + 1 + (A - 1) * cos + twoSqrtAAlpha;
      a1 = -2 * (A - 1 + (A + 1) * cos);
      a2 = A + 1 + (A - 1) * cos - twoSqrtAAlpha;
    } else {
      b0 = A * (A + 1 + (A - 1) * cos + twoSqrtAAlpha);
      b1 = -2 * A * (A - 1 + (A + 1) * cos);
      b2 = A * (A + 1 + (A - 1) * cos - twoSqrtAAlpha);
      a0 = A + 1 - (A - 1) * cos + twoSqrtAAlpha;
      a1 = 2 * (A - 1 - (A + 1) * cos);
      a2 = A + 1 - (A - 1) * cos - twoSqrtAAlpha;
    }
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

/** Magnitude in dB of normalized coefficients at angular frequency `w` (rad/sample). */
export function biquadMagnitudeDb(c: BiquadCoefficients, w: number): number {
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const nr = c[0] + c[1] * c1 + c[2] * c2;
  const ni = c[1] * s1 + c[2] * s2;
  const dr = 1 + c[3] * c1 + c[4] * c2;
  const di = c[3] * s1 + c[4] * s2;
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

/** Magnitude in dB of the cascade with section gains `gainsDb` at frequency `hz`. */
export function cascadeMagnitudeDb(gainsDb: ArrayLike<number>, hz: number, sampleRate: number): number {
  const w = (2 * Math.PI * Math.min(hz, sampleRate / 2)) / sampleRate;
  let total = 0;
  for (let k = 0; k < OCTAVE_BAND_COUNT; k++) {
    if (gainsDb[k] === 0) continue;
    total += biquadMagnitudeDb(sectionCoefficients(BAND_SECTIONS[k], gainsDb[k], sampleRate), w);
  }
  return total;
}

/** Result of {@link designBandGains}. */
export interface BandGainDesign {
  /** Broadband level in dB carried by a gain stage (-Infinity for silence). */
  levelDb: number;
  /** Gain in dB of each cascade section, in {@link BAND_SECTIONS} order. */
  sectionGainsDb: Float64Array;
}

/** Sections whose frequency is at or above this fraction of the sample rate are left flat. */
const MAX_SECTION_FRACTION = 0.45;
const DESIGN_TOLERANCE_DB = 0.005;
const MAX_ITERATIONS = 40;
const JACOBIAN_STEP_DB = 0.25;

/**
 * Solve the section gains for `targetDb` (one value per band, dB, -Infinity
 * allowed). The common level (the largest target) goes to `levelDb`; the
 * cascade renders the remainder relative to it. Targets below `floorDb` are
 * designed at `floorDb`, so the rendered response at those bands is at or below
 * the floor while the section gains stay bounded.
 *
 * Bands whose section frequency is at or above 0.45·fs cannot be shaped at that
 * sample rate; their sections stay flat and their targets are not constrained.
 *
 * @param previous Optional section gains to start the iteration from (the last
 *   design of the same stage), which usually converges in one or two steps.
 */
export function designBandGains(
  targetDb: ArrayLike<number>,
  sampleRate: number,
  floorDb: number,
  previous?: ArrayLike<number>,
): BandGainDesign {
  if (targetDb.length !== OCTAVE_BAND_COUNT) {
    throw new RangeError(`Band targets need exactly ${OCTAVE_BAND_COUNT} values, got ${targetDb.length}`);
  }
  let levelDb = Number.NEGATIVE_INFINITY;
  for (let k = 0; k < OCTAVE_BAND_COUNT; k++) levelDb = Math.max(levelDb, targetDb[k]);
  const gains = new Float64Array(OCTAVE_BAND_COUNT);
  if (levelDb === Number.NEGATIVE_INFINITY) return { levelDb, sectionGainsDb: gains };

  const active: number[] = [];
  for (let k = 0; k < OCTAVE_BAND_COUNT; k++) {
    if (BAND_SECTIONS[k].frequency < MAX_SECTION_FRACTION * sampleRate) active.push(k);
  }
  const relative = new Float64Array(OCTAVE_BAND_COUNT);
  const floor = Math.min(floorDb, levelDb);
  for (let k = 0; k < OCTAVE_BAND_COUNT; k++) relative[k] = Math.max(targetDb[k], floor) - levelDb;
  if (active.every((k) => relative[k] === 0)) return { levelDb, sectionGainsDb: gains };

  const n = active.length;
  const w = active.map((k) => (2 * Math.PI * Math.min(OCTAVE_BAND_CENTERS[k], sampleRate / 2)) / sampleRate);
  for (let i = 0; i < n; i++) gains[active[i]] = previous ? previous[active[i]] : 0;

  // contribution[s][i]: section s's magnitude (dB) at band i for its current gain.
  const contribution = (s: number, gainDb: number): Float64Array => {
    const out = new Float64Array(n);
    if (gainDb === 0) return out;
    const c = sectionCoefficients(BAND_SECTIONS[active[s]], gainDb, sampleRate);
    for (let i = 0; i < n; i++) out[i] = biquadMagnitudeDb(c, w[i]);
    return out;
  };
  const errorOf = (cols: Float64Array[]): Float64Array => {
    const e = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let s = 0; s < n; s++) r += cols[s][i];
      e[i] = relative[active[i]] - r;
    }
    return e;
  };
  const maxAbs = (e: Float64Array) => e.reduce((m, x) => Math.max(m, Math.abs(x)), 0);

  let cols = active.map((_, s) => contribution(s, gains[active[s]]));
  let error = errorOf(cols);
  let worst = maxAbs(error);
  for (let iteration = 0; iteration < MAX_ITERATIONS && worst > DESIGN_TOLERANCE_DB; iteration++) {
    // Each band's response is a sum over sections, so column s of the Jacobian
    // depends on section s alone.
    const jacobian: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    for (let s = 0; s < n; s++) {
      const g = gains[active[s]];
      const up = contribution(s, g + JACOBIAN_STEP_DB);
      const down = contribution(s, g - JACOBIAN_STEP_DB);
      for (let i = 0; i < n; i++) jacobian[i][s] = (up[i] - down[i]) / (2 * JACOBIAN_STEP_DB);
    }
    const step = solveLinear(jacobian, Array.from(error));
    // Damped Newton: halve the step until the worst error decreases.
    let scale = 1;
    let accepted = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      const trial = active.map((k, s) => gains[k] + scale * step[s]);
      const trialCols = trial.map((g, s) => contribution(s, g));
      const trialError = errorOf(trialCols);
      const trialWorst = maxAbs(trialError);
      if (trialWorst < worst) {
        for (let s = 0; s < n; s++) gains[active[s]] = trial[s];
        cols = trialCols;
        error = trialError;
        worst = trialWorst;
        accepted = true;
        break;
      }
      scale /= 2;
    }
    if (!accepted) break;
  }
  return { levelDb, sectionGainsDb: gains };
}

/** Gaussian elimination with partial pivoting; returns x with A·x = b. */
function solveLinear(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const p = m[col][col];
    if (p === 0) continue;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = m[r][col] / p;
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) m[r][c] -= factor * m[col][c];
    }
  }
  return m.map((row, i) => (row[i] === 0 ? 0 : row[n] / row[i]));
}

/**
 * @internal Validate a public band-gain array: exactly eight finite linear
 * gains in [0, 1]. Returns a frozen copy.
 */
export function validateBandGains(gains: readonly number[], label: string): readonly number[] {
  if (!Array.isArray(gains) || gains.length !== OCTAVE_BAND_COUNT) {
    throw new RangeError(`${label} needs exactly ${OCTAVE_BAND_COUNT} band gains`);
  }
  for (const gain of gains) {
    if (typeof gain !== "number" || !Number.isFinite(gain) || gain < 0 || gain > 1) {
      throw new RangeError(`${label} band gains must be finite numbers in [0, 1]`);
    }
  }
  return Object.freeze([...gains]);
}

/** @internal Linear gain to dB, with 0 mapping to -Infinity. */
export function linearToDb(gain: number): number {
  return gain > 0 ? 20 * Math.log10(gain) : Number.NEGATIVE_INFINITY;
}
