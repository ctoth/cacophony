/*
 * FDN reverb processor core — context-free DSP math for a Feedback Delay
 * Network (FDN) reverberator with a Delay Feedback Matrix (scattering) and
 * per-delay-line velvet-noise diffusion.
 *
 * Implements the canonical FDN recursion and a lossless (paraunitary) feedback
 * matrix from:
 *   S. J. Schlecht, E. A. P. Habets, "Scattering in Feedback Delay Networks",
 *   IEEE/ACM Trans. Audio, Speech, Lang. Process., Vol. 28, 2020 (arXiv
 *   1912.08888). [hereafter "Schlecht 2020"]
 *
 * and the multiplication-free per-delay-line velvet-noise diffusion FIR from:
 *   J. Fagerström, B. Alary, S. J. Schlecht, V. Välimäki,
 *   "Velvet-Noise Feedback Delay Network", Proc. DAFx 2020, pp. 219-226.
 *   [hereafter "Fagerström 2020"]
 *
 * Frequency-dependent decay (T60) is set by per-delay-line absorption filters,
 * NOT by the feedback matrix, following the standard FDN design recipe of:
 *   J.-M. Jot, A. Chaigne, "Digital delay networks for designing artificial
 *   reverberators", AES Convention 90, 1991. [hereafter "Jot 1991"]
 *
 * ── Structure (Schlecht 2020 §II; Fagerström 2020 eqs. 1-3) ──
 * An FDN of N delay lines z^{-m_i} mixed through an N×N feedback matrix A(z),
 * with input gains b, output gains c, and direct (dry) gain d. The transfer is
 *   H(z) = cᵀ (D_m(z)^{-1} − A(z))^{-1} b + d ,  D_m(z) = diag(z^{-m_1}…z^{-m_N})
 * (Schlecht 2020 §II; Fagerström 2020 eq. 3). Per-sample, with q_i(n) the
 * output of delay line i (Fagerström 2020 eqs. 1-2):
 *   y(n)            = Σ_i c_i q_i(n) + d·x(n)
 *   s_i(n + m_i)    = Σ_j A_{ij} q_j(n) + b_i·x(n)
 *
 * ── Scattering: Delay Feedback Matrix, DFM (Schlecht 2020 §IV-A, eq. 14) ──
 * The classic FDN uses a SCALAR feedback matrix A (degree-0 paraunitary). That
 * is the lowest-echo-density baseline (Schlecht 2020 Fig. 4a "Scalar/EBFM"). To
 * scatter echoes inside the feedback path WITHOUT adding delay lines, Schlecht
 * 2020 generalizes A to a *filter feedback matrix* A(z). The cheapest such
 * construction is the **Delay Feedback Matrix** (Schlecht 2020 eq. 14):
 *   A(z) = U · D_κ(z) ,   D_κ(z) = diag(z^{-κ_1}, …, z^{-κ_N})
 * where U is a scalar orthogonal/unitary matrix (here a normalized Hadamard;
 * with `minDelay`, its columns cyclically shifted, see cyclicColumnShift)
 * and D_κ(z) is a diagonal of *pure integer delays* κ_i on the feedback paths.
 * It is paraunitary — a unitary U times a diagonal of pure delays is lossless,
 * Ã(z)A(z) = D_κ(z^{-1}) Uᵀ U D_κ(z) = I (Schlecht 2020 §III, §IV-A) — so the
 * recursive core still has all poles on the unit circle. Each pre-mix delay κ_i
 * spreads the echo each delay-line output produces across the feedback paths,
 * raising echo density per traversal (Schlecht 2020 §VI, eq. 36: echo gain is a
 * PRODUCT over the path so each extra internal delay multiplies the echo
 * count). Setting all κ_i = 0 recovers the scalar Hadamard baseline. This core
 * uses small, mutually-spread κ_i so the DFM genuinely scatters.
 *
 * ── Per-line velvet diffusion: VFDN "single" (Fagerström 2020 §3, Fig. 4) ──
 * Fagerström 2020's VFDN inserts velvet-noise FIRs into the FDN. This core
 * applies a DISTINCT per-line VNS to the INPUT injection of each delay line —
 * the single input-set placement (Fagerström 2020 eq. 11): each line is
 * decorrelated and early echo density rises to ~M sparse echoes per line.
 * NOTE — honest scope: this core does NOT place VNS on the output branch or
 * inside the feedback loop, so the density does NOT compound to the ≈ M² of the
 * full input+output configuration (eq. 12) — that would require additional VNS
 * sets not implemented here. A VNS has taps ∈ {+1, 0, −1}, so the convolution is
 * a sum of signed delayed samples — multiplication-free (Fagerström 2020 eq. 8).
 * Distinct per-line filters (the "VFDN single" configuration) decorrelate the
 * lines, instead of one shared diffuser writing the same value into every line. Grid size
 * T_d = fs/ρ_d (eq. 4), M = L_s/T_d impulses (eq. 5), tap location
 * k(m) = round(m·T_d + r₂(m)(T_d − 1)) (eq. 7), sign s₁(m) = 2·round(r₁) − 1
 * ∈ {+1,−1} (eq. 6). Jittered locations avoid comb coloration (Fagerström 2020
 * §2.3). The per-line diffusion is parameterized by `diffusion` (0 = bypass).
 *
 * ── Decay per octave band (Jot 1991; Schlecht & Habets 2017) ──
 * The reverberation time is given per octave band (125 Hz … 16 kHz). Each delay
 * line i carries an absorption filter whose magnitude at band center ω is
 *   |h_i(ω)| = 10^{-3 L_i / (fs · T60(ω))}  (dB: −60 L_i / (fs · T60(ω))),
 * the per-sample attenuation δ(ω) = −60 / (fs · T60(ω)) dB of S. J. Schlecht and
 * E. A. P. Habets, "Accurate reverberation time control in feedback delay
 * networks", Proc. DAFx 2017, applied over the line's loop delay L_i. Here
 * L_i = m_i + κ_i: a signal leaving line i also passes its DFM feedback delay
 * κ_i before re-entering a line, so every loop is attenuated for its full
 * length and the decay is the same along every path. The filter is the octave
 * cascade of ../bandGains (a broadband gain, a low shelf, six peaking filters, a
 * high shelf; Välimäki & Liski 2017 interaction-corrected design), solved once
 * per change of the decay times, never per sample. No tonal-correction filter
 * follows: as in a real room, the reverberant energy at each band stays
 * proportional to that band's T60.
 *
 * This file holds ONLY pure numeric math (plain numbers and Float32Array). It
 * has NO AudioWorklet / global dependencies so it can be unit-tested directly;
 * the worklet shell in fdn-reverb.ts delegates to it.
 */

import { BAND_SECTIONS, designBandGains, OCTAVE_BAND_COUNT, sectionCoefficients } from "../bandGains";

/** Parameters consumed per processing block. */
export interface FdnReverbParams {
  /** Reverberation time T60 (s) per octave band of OCTAVE_BAND_CENTERS (8 values). */
  decayTimes: ArrayLike<number>;
  /** Pre-delay before the wet path (s). */
  preDelay: number;
  /** Velvet-noise diffusion amount in [0,1]; 0 = bypass. */
  diffusion: number;
  /** Wet/dry mix in [0,1]; 0 = fully dry, 1 = fully wet. */
  mix: number;
}

/** AudioParam name carrying the T60 of the octave band centered at `center` Hz. */
export function fdnDecayParamName(center: number): string {
  return `decayTime${center}`;
}

/** Smallest and largest T60 (s) honored per band. */
export const MIN_DECAY_TIME = 1e-3;
export const MAX_DECAY_TIME = 20;

/**
 * A band attenuated this much more than the least-attenuated band in one loop
 * is designed at this depth: 60 dB per loop already silences it in one pass.
 */
const LINE_FLOOR_BELOW_LEVEL_DB = 60;

/**
 * Default delay-line lengths in samples (N = 8), mutually coprime / spread to
 * avoid coincident echoes (Schlecht 2020 §II design lore: "choose N delay
 * lengths coprime/spread"). These primes span ~13–58 ms at 48 kHz, a typical
 * medium-room set. Scaled to the actual sample rate at construction.
 */
const DEFAULT_DELAYS_AT_48K = [617, 769, 919, 1097, 1259, 1429, 1607, 1789];

/**
 * Extra samples (at 48 kHz) added to each delay line per output channel beyond
 * the first, so the channels of a multichannel reverb have different echo
 * patterns (the stereo-spread idea of Freeverb, with a different prime per line).
 */
const CHANNEL_DELAY_SPREAD_AT_48K = [13, 17, 19, 23, 29, 31, 37, 41];

/**
 * Default DFM feedback-path delays κ_i in samples at 48 kHz (Schlecht 2020 eq.
 * 14, D_κ(z) = diag(z^{-κ_i})). Small, mutually-spread coprime integers so each
 * feedback path is delayed by a different short amount before the Hadamard mix,
 * scattering each echo across the lines (Schlecht 2020 §IV-A, §VI). Kept small
 * (sub-ms to a few ms) so the DFM scatters early reflections without smearing
 * the broadband decay. All-zero would collapse the DFM to the scalar baseline.
 */
const DEFAULT_FEEDBACK_DELAYS_AT_48K = [7, 13, 23, 31, 41, 53, 61, 73];

/**
 * Build a normalized Hadamard matrix H/√N for N a power of two via the
 * Sylvester construction. H has ±1 entries and HᵀH = N·I, so H/√N is
 * orthogonal — the scalar unitary U of the Delay Feedback Matrix A(z) =
 * U·D_κ(z) (Schlecht 2020 eq. 14), a paraunitary FFM. Orthogonality of U plus a
 * pure-delay diagonal ⇒ the FDN feedback core is lossless ⇒ poles on the unit
 * circle ⇒ stable, with decay supplied separately by the absorption filters.
 *
 * @param n Number of delay lines (must be a power of two).
 * @returns Flat row-major N×N matrix, scaled by 1/√N (so it is orthonormal).
 */
export function buildHadamardMatrix(n: number): Float32Array {
  if (n < 1 || (n & (n - 1)) !== 0) {
    throw new Error(`Hadamard matrix requires a power-of-two size, got ${n}`);
  }
  // Sylvester: H_1 = [1]; H_{2k} = [[H_k, H_k], [H_k, −H_k]].
  const h = new Float32Array(n * n);
  h[0] = 1;
  for (let size = 1; size < n; size <<= 1) {
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const v = h[r * n + c];
        h[r * n + (c + size)] = v;
        h[(r + size) * n + c] = v;
        h[(r + size) * n + (c + size)] = -v;
      }
    }
  }
  const norm = 1 / Math.sqrt(n);
  for (let i = 0; i < n * n; i++) h[i] *= norm;
  return h;
}

/**
 * The matrix with its columns cyclically shifted by one: column c of the result
 * is column (c + 1) mod N of `matrix`. A column permutation keeps the matrix
 * orthogonal with the same entries (±1/√N for a Hadamard matrix), so the DFM
 * stays lossless. The Sylvester Hadamard matrix is symmetric and its own
 * inverse (H² = I), and in this FDN the tail repeats at line 0's loop. Over ten
 * velvet seeds (decay-normalized tail 50-400 ms, normalized autocorrelation),
 * with the shortest line at 6.8 ms: 0.19 at that loop and largest peak (5-80
 * ms) 0.22 with H; 0.06 and 0.17 with this shift, which is neither symmetric
 * nor an involution, and a flatter tail spectrum. The bank uses it for its
 * `minDelay` lines; the default lines keep H.
 */
export function cyclicColumnShift(matrix: Float32Array, n: number): Float32Array {
  const shifted = new Float32Array(n * n);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) shifted[r * n + c] = matrix[r * n + ((c + 1) % n)];
  }
  return shifted;
}

/**
 * A velvet-noise tap: a location (samples) and a sign (±1). Sign is stored as a
 * number so the convolution is a signed add (no multiply) — Fagerström 2020
 * eq. 8: z*s(n) = Σ_m s₁(m)·x(n − k(m)), s₁(m) ∈ {+1,−1}.
 */
export interface VelvetTap {
  location: number;
  sign: 1 | -1;
}

/**
 * Construct a velvet-noise sequence (Fagerström 2020 §2.3, eqs. 4-7).
 *
 * Grid size T_d = fs/ρ_d (eq. 4); number of impulses M = L_s/T_d (eq. 5); one
 * jittered impulse per grid cell at k(m) = round(m·T_d + r₂(m)(T_d − 1)) (eq.
 * 7) with sign s₁(m) = 2·round(r₁(m)) − 1 ∈ {+1,−1} (eq. 6). The jitter avoids
 * the periodic comb coloration a regular pulse train would cause (Fagerström
 * 2020 §2.3 design rationale). All non-tap positions are implicitly 0, so the
 * sequence has exactly M non-zero ±1 entries — every value is +1, 0, or −1.
 *
 * @param lengthSamples L_s, total length of the sequence in samples.
 * @param density ρ_d, pulse density in impulses/second.
 * @param sampleRate fs in Hz.
 * @param rng A function returning a uniform random number in [0,1). Injected so
 *   tests are deterministic.
 * @returns The sparse tap list (length M), sorted by location.
 */
export function buildVelvetNoise(
  lengthSamples: number,
  density: number,
  sampleRate: number,
  rng: () => number = Math.random,
): VelvetTap[] {
  const gridSize = sampleRate / density; // T_d (eq. 4)
  const m = Math.max(0, Math.floor(lengthSamples / gridSize)); // M (eq. 5)
  const taps: VelvetTap[] = [];
  for (let i = 0; i < m; i++) {
    const r1 = rng();
    const r2 = rng();
    // k(m) = round(m·T_d + r₂·(T_d − 1)) (eq. 7).
    const location = Math.round(i * gridSize + r2 * (gridSize - 1));
    if (location >= lengthSamples) continue;
    // s₁(m) = 2·round(r₁) − 1 ∈ {+1,−1} (eq. 6).
    const sign: 1 | -1 = 2 * Math.round(r1) - 1 >= 0 ? 1 : -1;
    taps.push({ location, sign });
  }
  return taps;
}

/**
 * A multiplication-free velvet-noise FIR filter (Fagerström 2020 eq. 8). Holds
 * its own sparse ±1 tap list and a power-of-two ring buffer of recent inputs so
 * `process(x)` returns Σ_m s₁(m)·x(n − k(m)) — a sum of signed delayed samples,
 * no multiplications. One of these lives on each FDN delay line in the VFDN
 * "single" configuration (input-set placement), so each line is decorrelated and
 * early echo density rises (input injection only — no M² loop compounding).
 */
class VelvetFilter {
  private readonly taps: VelvetTap[];
  private readonly buffer: Float32Array;
  private readonly mask: number;
  private write = 0;
  private readonly norm: number;

  constructor(taps: VelvetTap[], spanSamples: number) {
    this.taps = taps;
    const pow2 = 2 ** Math.ceil(Math.log2(Math.max(2, spanSamples + 1)));
    this.buffer = new Float32Array(pow2);
    this.mask = pow2 - 1;
    // Normalize by √M so the diffuser is ~unit-energy (a VNS of M unit taps has
    // expected energy M); keeps the per-line injection level comparable to the
    // undiffused path so `diffusion` is a clean dry↔wet blend.
    this.norm = taps.length > 0 ? 1 / Math.sqrt(taps.length) : 1;
  }

  /** Number of nonzero taps M (echo-density multiplier of this filter). */
  get tapCount(): number {
    return this.taps.length;
  }

  /**
   * Convolve one input sample with the VNS (Fagerström 2020 eq. 8): push x into
   * the ring, then accumulate Σ_m s₁(m)·x(n − k(m)) as signed adds. Returns the
   * √M-normalized result. Multiplication-free: each term adds or subtracts a
   * stored sample.
   */
  process(x: number): number {
    this.buffer[this.write] = x;
    let acc = 0;
    for (let i = 0; i < this.taps.length; i++) {
      const tap = this.taps[i];
      const idx = (this.write - tap.location) & this.mask;
      acc += tap.sign === 1 ? this.buffer[idx] : -this.buffer[idx];
    }
    this.write = (this.write + 1) & this.mask;
    return acc * this.norm;
  }

  reset(): void {
    this.buffer.fill(0);
    this.write = 0;
  }
}

/**
 * A broadband gain followed by a cascade of biquad sections in transposed
 * direct form II: the octave-band filter of a {@link designBandGains} design.
 */
class BandCascade {
  /** Section coefficients, 5 per active section: b0, b1, b2, a1, a2 (a0 = 1). */
  private coefficients = new Float64Array(0);
  /** Transposed-DF-II state, 2 per active section. */
  private state = new Float64Array(0);
  private level = 1;

  /** Install a new design; filter state carries over where the section count is unchanged. */
  set(level: number, coefficients: Float64Array): void {
    this.level = level;
    if (coefficients.length !== this.coefficients.length) this.state = new Float64Array((coefficients.length / 5) * 2);
    this.coefficients = coefficients;
  }

  process(input: number): number {
    let x = input * this.level;
    const c = this.coefficients;
    const z = this.state;
    for (let k = 0, j = 0; k < c.length; k += 5, j += 2) {
      const y = c[k] * x + z[j];
      z[j] = c[k + 1] * x - c[k + 3] * y + z[j + 1];
      z[j + 1] = c[k + 2] * x - c[k + 4] * y;
      x = y;
    }
    return x;
  }

  reset(): void {
    this.state.fill(0);
  }
}

/**
 * A single delay line with an integrated octave-band absorption filter (Jot
 * 1991; Schlecht & Habets 2017): a {@link BandCascade} designed by
 * {@link designLineAbsorption}. Backed by a power-of-two ring buffer for cheap
 * bitmask wrapping (mirrors dattorro-reverb.ts).
 */
class AbsorbingDelayLine {
  private readonly buffer: Float32Array;
  private readonly mask: number;
  private writeIndex = 0;
  private readonly absorption = new BandCascade();
  readonly length: number;

  constructor(lengthSamples: number) {
    this.length = Math.max(1, Math.floor(lengthSamples));
    const pow2 = 2 ** Math.ceil(Math.log2(this.length + 1));
    this.buffer = new Float32Array(pow2);
    this.mask = pow2 - 1;
  }

  /** Read the sample delayed by `length` (the tail of the line). */
  read(): number {
    return this.buffer[(this.writeIndex - this.length) & this.mask];
  }

  /** Install a new absorption design; filter state carries over where the section count is unchanged. */
  setAbsorption(level: number, coefficients: Float64Array): void {
    this.absorption.set(level, coefficients);
  }

  /** Apply the absorption filter to one tail sample. */
  absorb(tail: number): number {
    return this.absorption.process(tail);
  }

  /** Write the feedback-mixed input and advance the write head one sample. */
  write(value: number): void {
    this.buffer[this.writeIndex] = value;
    this.writeIndex = (this.writeIndex + 1) & this.mask;
  }

  reset(): void {
    this.buffer.fill(0);
    this.writeIndex = 0;
    this.absorption.reset();
  }
}

/**
 * Design one line's absorption: target attenuation −60 L/(fs·T60(f)) dB at each
 * band center for a loop of `loopSamples` samples (Schlecht & Habets 2017).
 * Returns the broadband level and the coefficients of the non-flat sections.
 */
export function designLineAbsorption(
  loopSamples: number,
  decayTimes: ArrayLike<number>,
  sampleRate: number,
): { level: number; coefficients: Float64Array } {
  const target = new Float64Array(OCTAVE_BAND_COUNT);
  let top = Number.NEGATIVE_INFINITY;
  for (let b = 0; b < OCTAVE_BAND_COUNT; b++) {
    const t60 = Math.min(MAX_DECAY_TIME, Math.max(MIN_DECAY_TIME, decayTimes[b]));
    target[b] = (-60 * loopSamples) / (sampleRate * t60);
    top = Math.max(top, target[b]);
  }
  const design = designBandGains(target, sampleRate, top - LINE_FLOOR_BELOW_LEVEL_DB);
  return { level: 10 ** (design.levelDb / 20), coefficients: designCoefficients(design, sampleRate) };
}

/** Coefficients of the non-flat sections of a band design. */
function designCoefficients(design: { sectionGainsDb: ArrayLike<number> }, sampleRate: number): Float64Array {
  const sections: number[] = [];
  for (let k = 0; k < OCTAVE_BAND_COUNT; k++) {
    const gain = design.sectionGainsDb[k];
    if (gain === 0) continue;
    sections.push(...sectionCoefficients(BAND_SECTIONS[k], gain, sampleRate));
  }
  return Float64Array.from(sections);
}

/**
 * Impulse-response energy of an FDN, up to a factor common to every line set,
 * in the diffuse (mean-field) approximation: the lossless mix spreads energy
 * evenly over the lines, a pass through line i keeps g_i² of it with
 * g_i = 10^{-3 L_i / (fs T60)} for loop length L_i, so the output energy is
 * proportional to ḡ²/(1 − ḡ²) with ḡ² the mean of g_i². The ratio of this value
 * between two line sets at the same T60 matched measured FDN energies within
 * 0.1 dB from 0.2 to 8 s.
 */
export function fdnEnergyFactor(loopSamples: readonly number[], t60: number, sampleRate: number): number {
  let mean = 0;
  for (const loop of loopSamples) mean += 10 ** ((-6 * loop) / (sampleRate * t60));
  mean /= loopSamples.length;
  return mean / (1 - mean);
}

/**
 * Measured impulse energy of the default line set (diffusion 0.5, mix 1, a mono
 * unit impulse, mean of the two output channels) at a flat T60 in every band:
 * [T60 s, energy]. Senders calibrate their level against this table.
 */
const FDN_DEFAULT_ENERGY_TABLE: readonly (readonly [number, number])[] = [
  [0.2, 0.01555],
  [0.5, 0.0645],
  [1, 0.15385],
  [2, 0.33775],
  [4, 0.7086],
  [8, 1.4522],
];

/** {@link fdnEnergyFactor} of the default lines at 48 kHz, mean of output channels 0 and 1. */
function defaultLinesEnergyFactor(t60: number): number {
  let sum = 0;
  for (let channel = 0; channel < 2; channel++) {
    const loops = DEFAULT_DELAYS_AT_48K.map(
      (d, i) => d + channel * CHANNEL_DELAY_SPREAD_AT_48K[i] + DEFAULT_FEEDBACK_DELAYS_AT_48K[i],
    );
    sum += fdnEnergyFactor(loops, t60, 48000);
  }
  return sum / 2;
}

/**
 * Impulse energy per output channel of the FDN's default line set at a flat
 * T60 (s), mix 1: linear between the measured table's entries (0.2 to 8 s), and
 * outside them the mean-field {@link fdnEnergyFactor} scaled to meet the nearest
 * entry. The energy does not depend on the sample rate (the lines scale with it).
 */
export function fdnDefaultEnergy(t60: number): number {
  const t = Math.min(MAX_DECAY_TIME, Math.max(MIN_DECAY_TIME, t60));
  const table = FDN_DEFAULT_ENERGY_TABLE;
  const [firstT, firstK] = table[0];
  const [lastT, lastK] = table[table.length - 1];
  if (t <= firstT) return (firstK * defaultLinesEnergyFactor(t)) / defaultLinesEnergyFactor(firstT);
  if (t >= lastT) return (lastK * defaultLinesEnergyFactor(t)) / defaultLinesEnergyFactor(lastT);
  let i = 1;
  while (table[i][0] < t) i++;
  const [t0, k0] = table[i - 1];
  const [t1, k1] = table[i];
  return k0 + ((k1 - k0) * (t - t0)) / (t1 - t0);
}

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

/**
 * Integers as close as possible to `targets` (rounded, searched outward one
 * sample at a time) that are pairwise coprime, so no two delay lines share a
 * common period. The first target is kept exactly.
 */
export function coprimeNear(targets: readonly number[]): number[] {
  const chosen: number[] = [];
  for (const target of targets) {
    const center = Math.max(1, Math.round(target));
    for (let step = 0; ; step++) {
      const candidate = center + (step % 2 === 1 ? (step + 1) / 2 : -step / 2);
      if (candidate < 1) continue;
      if (chosen.every((c) => gcd(c, candidate) === 1)) {
        chosen.push(candidate);
        break;
      }
    }
  }
  return chosen;
}

/**
 * A pure-delay ring buffer: the diagonal pure-delay element z^{-κ} of the Delay
 * Feedback Matrix (Schlecht 2020 eq. 14, D_κ(z) = diag(z^{-κ_i})). Applied to a
 * feedback path before the Hadamard mix. A κ of 0 is a transparent pass-through
 * (recovers the scalar feedback matrix). No filtering, no gain — paraunitarity
 * is preserved because a pure integer delay is allpass/lossless.
 */
class PureDelay {
  private readonly buffer: Float32Array;
  private readonly mask: number;
  private write = 0;
  readonly delay: number;

  constructor(delaySamples: number) {
    this.delay = Math.max(0, Math.floor(delaySamples));
    const pow2 = 2 ** Math.ceil(Math.log2(Math.max(2, this.delay + 1)));
    this.buffer = new Float32Array(pow2);
    this.mask = pow2 - 1;
  }

  /** Push x, return the sample delayed by κ (κ=0 returns x just written). */
  process(x: number): number {
    this.buffer[this.write] = x;
    const out = this.buffer[(this.write - this.delay) & this.mask];
    this.write = (this.write + 1) & this.mask;
    return out;
  }

  reset(): void {
    this.buffer.fill(0);
    this.write = 0;
  }
}

/**
 * Feedback Delay Network reverberator core.
 *
 * N parallel {@link AbsorbingDelayLine}s mixed by a lossless Delay Feedback Matrix
 * A(z) = U·D_κ(z) (Schlecht 2020 eq. 14: a Hadamard U, or with `minDelay` its column shift H·P, scattered by per-path pure
 * delays D_κ), with per-line absorption filters setting T60 (Jot 1991) and a
 * per-delay-line velvet-noise diffuser (Fagerström 2020 VFDN "single"). Pure:
 * operates on numbers / Float32Array, no globals.
 */
export class FdnReverbProcessor {
  private readonly sampleRate: number;
  private readonly n: number;
  private readonly lines: AbsorbingDelayLine[];
  private readonly matrix: Float32Array; // row-major N×N, orthonormal (U)
  private readonly fbDelays: PureDelay[]; // D_κ(z): per-path pure delays (DFM)
  private readonly velvets: VelvetFilter[]; // per-line VNS (Fagerström VFDN single)
  private readonly feedback: Float32Array; // scratch: matrix·delayed-tail
  private readonly scattered: Float32Array; // scratch: D_κ(z)·tail
  private readonly tail: Float32Array; // scratch: per-line tail reads
  /** Decay times the line filters were last designed for. */
  private readonly designedDecayTimes = new Float64Array(OCTAVE_BAND_COUNT).fill(Number.NaN);
  /** Loop lengths (line + DFM delay) whose output energy this core matches, if any. */
  private readonly referenceLoops?: number[];
  /** Per-band output correction toward the reference energy; present only with a reference. */
  private readonly correction?: BandCascade;

  // Pre-delay ring buffer (Schlecht 2020 §II input path).
  private preDelayBuffer: Float32Array;
  private preDelayWrite = 0;

  /**
   * @param sampleRate fs in Hz.
   * @param n Number of delay lines; must be a power of two in [4,8]. Default 8.
   * @param rng Injected RNG for the velvet-noise sequences (deterministic
   *   tests). Each delay line draws a DISTINCT VNS from this stream, so the
   *   lines are decorrelated (Fagerström 2020 VFDN single).
   * @param delaysOverride Optional explicit delay-line lengths (samples), for
   *   tests; defaults to the coprime 48 kHz set scaled to `sampleRate`.
   * @param feedbackDelaysOverride Optional explicit DFM feedback-path delays κ_i
   *   (samples), for tests. All-zero collapses the DFM to the scalar Hadamard
   *   baseline (Schlecht 2020 eq. 14 with D_κ = I). Defaults to a small spread.
   * @param referenceDelays Optional delay-line lengths (samples) whose impulse
   *   energy per octave band this core should reproduce at every decay time. A
   *   per-band output correction (the {@link fdnEnergyFactor} ratio of the two
   *   line sets at each band's T60) is designed whenever the decay times change.
   * @param matrixOverride Optional orthogonal N×N feedback matrix U (row-major);
   *   defaults to the normalized Hadamard matrix.
   */
  constructor(
    sampleRate: number,
    n = 8,
    rng: () => number = Math.random,
    delaysOverride?: number[],
    feedbackDelaysOverride?: number[],
    referenceDelays?: number[],
    matrixOverride?: Float32Array,
  ) {
    if (n !== 4 && n !== 8) {
      throw new Error(`FdnReverbProcessor supports N ∈ {4, 8}, got ${n}`);
    }
    this.sampleRate = sampleRate;
    this.n = n;

    const baseDelays = delaysOverride ?? DEFAULT_DELAYS_AT_48K.slice(0, n);
    const scale = delaysOverride ? 1 : sampleRate / 48000;
    this.lines = baseDelays.slice(0, n).map((d) => new AbsorbingDelayLine(Math.max(1, Math.round(d * scale))));

    this.matrix = matrixOverride ?? buildHadamardMatrix(n); // scalar unitary U of A(z)=U·D_κ(z)

    // DFM feedback-path pure delays D_κ(z) (Schlecht 2020 eq. 14). Scaled to fs
    // unless an explicit override is given (tests may pass all-zero to compare
    // against the scalar-Hadamard baseline).
    const baseFbDelays = feedbackDelaysOverride ?? DEFAULT_FEEDBACK_DELAYS_AT_48K.slice(0, n);
    const fbScale = feedbackDelaysOverride ? 1 : sampleRate / 48000;
    this.fbDelays = baseFbDelays.slice(0, n).map((k) => new PureDelay(Math.max(0, Math.round(k * fbScale))));
    if (referenceDelays) {
      if (referenceDelays.length !== n) throw new RangeError(`FDN reference needs ${n} delay lengths`);
      this.referenceLoops = referenceDelays.map((d, i) => Math.max(1, Math.round(d)) + this.fbDelays[i].delay);
      this.correction = new BandCascade();
    }

    this.feedback = new Float32Array(n);
    this.scattered = new Float32Array(n);
    this.tail = new Float32Array(n);

    // Pre-delay: up to 1 second.
    const preLen = Math.max(1, sampleRate);
    this.preDelayBuffer = new Float32Array(preLen);

    // Per-delay-line velvet-noise diffusers (Fagerström 2020 VFDN "single").
    // Each line gets its OWN distinct VNS (~20 ms span, ρ_d = 1000 pulses/s ⇒
    // ~20 taps), drawn from the shared RNG stream so the N filters differ. With
    // a distinct filter per line, each line's input injection is decorrelated
    // (single input-set, ~M echoes/line; NOT the M² input+output case, eq. 12).
    const velvetLen = Math.max(1, Math.round(0.02 * sampleRate));
    this.velvets = [];
    for (let i = 0; i < n; i++) {
      this.velvets.push(new VelvetFilter(buildVelvetNoise(velvetLen, 1000, sampleRate, rng), velvetLen));
    }
  }

  /** Number of delay lines. */
  get size(): number {
    return this.n;
  }

  /** The scalar unitary U (row-major) of the DFM A(z)=U·D_κ(z), for verification. */
  get feedbackMatrix(): Float32Array {
    return this.matrix;
  }

  /** The DFM feedback-path delays κ_i (samples), for verification. */
  get feedbackDelays(): number[] {
    return this.fbDelays.map((d) => d.delay);
  }

  /** Per-line velvet tap counts M_i (echo-density multipliers), for verification. */
  get velvetTapCounts(): number[] {
    return this.velvets.map((v) => v.tapCount);
  }

  /**
   * Redesign every line's absorption filter when the decay times change
   * (once per parameter change, never per sample).
   */
  private updateAbsorption(decayTimes: ArrayLike<number>): void {
    if (decayTimes.length !== OCTAVE_BAND_COUNT) {
      throw new RangeError(`FDN decay times need exactly ${OCTAVE_BAND_COUNT} values, got ${decayTimes.length}`);
    }
    let changed = false;
    for (let b = 0; b < OCTAVE_BAND_COUNT; b++) {
      if (decayTimes[b] !== this.designedDecayTimes[b]) changed = true;
    }
    if (!changed) return;
    for (let b = 0; b < OCTAVE_BAND_COUNT; b++) this.designedDecayTimes[b] = decayTimes[b];
    for (let i = 0; i < this.n; i++) {
      const loop = this.lines[i].length + this.fbDelays[i].delay;
      const { level, coefficients } = designLineAbsorption(loop, decayTimes, this.sampleRate);
      this.lines[i].setAbsorption(level, coefficients);
    }
    if (this.correction && this.referenceLoops) {
      const loops = this.lines.map((line, i) => line.length + this.fbDelays[i].delay);
      const target = new Float64Array(OCTAVE_BAND_COUNT);
      for (let b = 0; b < OCTAVE_BAND_COUNT; b++) {
        const t60 = Math.min(MAX_DECAY_TIME, Math.max(MIN_DECAY_TIME, decayTimes[b]));
        const ratio =
          fdnEnergyFactor(this.referenceLoops, t60, this.sampleRate) / fdnEnergyFactor(loops, t60, this.sampleRate);
        target[b] = 10 * Math.log10(ratio);
      }
      const design = designBandGains(target, this.sampleRate, Math.min(...target) - LINE_FLOOR_BELOW_LEVEL_DB);
      this.correction.set(10 ** (design.levelDb / 20), designCoefficients(design, this.sampleRate));
    }
  }

  /**
   * Process a block of mono samples. `input` and `output` must be the same
   * length; output may alias input. Stateful across calls (ring buffers and
   * absorption memory persist), so streaming callers reuse one instance.
   *
   * Per sample (Fagerström 2020 eqs. 1-2; Schlecht 2020 §II, eq. 14):
   *   1. read pre-delayed dry sample → s
   *   2. tail_i  = h_i * read_i                        (per-band absorption filter)
   *   3. wet     = (1/√N) Σ_i tail_i                    (output gain c)
   *   4. scat_i  = z^{-κ_i}·tail_i                       (DFM delays D_κ, Schlecht)
   *   5. fb      = U · scat                              (lossless mix U)
   *   6. inj_i   = b · VNS_i(s)                          (per-line velvet, Fagerström)
   *   7. write line i ← fb_i + inj_i                     (input injection)
   *   8. out     = (1−mix)·dry + mix·wet
   */
  process(input: Float32Array, output: Float32Array, params: FdnReverbParams): void {
    const len = Math.min(input.length, output.length);
    const diffusion = clamp01(params.diffusion);
    const mix = clamp01(params.mix);
    const preDelaySamples = Math.min(
      this.preDelayBuffer.length - 1,
      Math.max(0, Math.round(params.preDelay * this.sampleRate)),
    );

    this.updateAbsorption(params.decayTimes);

    const outGain = 1 / Math.sqrt(this.n); // output gain c (energy-normalized sum)
    const inGain = 1 / Math.sqrt(this.n); // input gain b (spread equally)

    for (let s = 0; s < len; s++) {
      const dry = input[s];

      // Pre-delay (Schlecht 2020 §II input path). Write the current sample,
      // then read `preDelaySamples` back from it; preDelay=0 returns the
      // just-written sample (no spurious one-buffer-length latency).
      const preLen = this.preDelayBuffer.length;
      this.preDelayBuffer[this.preDelayWrite] = dry;
      const readIdx = (this.preDelayWrite - preDelaySamples + preLen) % preLen;
      const preDelayed = this.preDelayBuffer[readIdx];
      this.preDelayWrite = (this.preDelayWrite + 1) % preLen;

      // Read + absorb each delay-line tail (per-band decay, Schlecht & Habets 2017).
      let wet = 0;
      for (let i = 0; i < this.n; i++) {
        const t = this.lines[i].absorb(this.lines[i].read());
        this.tail[i] = t;
        wet += t;
      }
      wet *= outGain;
      if (this.correction) wet = this.correction.process(wet);

      // DFM scattering: apply the per-path pure delays z^{-κ_i} BEFORE the
      // mix (Schlecht 2020 eq. 14, D_κ(z)). Each feedback path is delayed by a
      // different κ_i, spreading the echo each line produces across the lines.
      for (let i = 0; i < this.n; i++) {
        this.scattered[i] = this.fbDelays[i].process(this.tail[i]);
      }

      // Lossless mix fb = U·scat (Schlecht 2020 eq. 14, the unitary U).
      for (let i = 0; i < this.n; i++) {
        let acc = 0;
        const row = i * this.n;
        for (let j = 0; j < this.n; j++) {
          acc += this.matrix[row + j] * this.scattered[j];
        }
        this.feedback[i] = acc;
      }

      // Per-line velvet diffusion of the injected input (Fagerström 2020 VFDN
      // single, eq. 8). Each line gets its OWN VNS-filtered copy of the input
      // (multiplication-free), blended dry↔diffused by `diffusion`, then added
      // to that line's feedback. Distinct per-line filters decorrelate the
      // lines and raise early echo density (input-set placement; not M² loop compounding).
      for (let i = 0; i < this.n; i++) {
        const diffused = this.velvets[i].process(preDelayed);
        const injected = ((1 - diffusion) * preDelayed + diffusion * diffused) * inGain;
        this.lines[i].write(this.feedback[i] + injected);
      }

      // Wet/dry mix.
      output[s] = (1 - mix) * dry + mix * wet;
    }
  }

  /** Clear all internal state (delay lines, pre-delay, DFM delays, diffusers). */
  reset(): void {
    for (const line of this.lines) line.reset();
    for (const d of this.fbDelays) d.reset();
    for (const v of this.velvets) v.reset();
    this.correction?.reset();
    this.preDelayBuffer.fill(0);
    this.preDelayWrite = 0;
  }
}

/**
 * Channel layer over {@link FdnReverbProcessor}: one stateful core per OUTPUT
 * channel, all excited by the mono sum of the input.
 *
 * A reverb's wet field is diffuse, so it must not inherit the input's
 * left/right image; each core's distinct velvet sequences decorrelate the
 * channels instead. The dry part of the mix keeps its per-channel image. Every
 * core advances on every block, with silence when the input has gone away, so
 * the tail decays instead of freezing when upstream sources end or disconnect.
 */
export class FdnReverbBank {
  private readonly cores: FdnReverbProcessor[] = [];
  private excitation = new Float32Array(0);
  private wet = new Float32Array(0);
  private readonly wetParams: FdnReverbParams = {
    decayTimes: new Float64Array(OCTAVE_BAND_COUNT),
    preDelay: 0,
    diffusion: 0,
    mix: 1,
  };

  /**
   * @param sampleRate fs in Hz.
   * @param rngForChannel Supplies the velvet-noise RNG for one channel's core
   *   (injected for deterministic tests).
   * @param minDelay Optional length in seconds of channel 0's shortest delay
   *   line, so the first reverberant output arrives this long after the
   *   (pre-delayed) input. Every line is scaled by the same factor and kept
   *   pairwise coprime; each core's output is corrected per octave band so its
   *   impulse energy matches the default line set at the same decay times.
   */
  constructor(
    private readonly sampleRate: number,
    private readonly rngForChannel: (channel: number) => () => number = () => Math.random,
    private readonly minDelay?: number,
  ) {
    if (minDelay !== undefined) validateFdnMinDelay(minDelay);
  }

  /**
   * Channel 0 uses the default delay set. Every further channel lengthens each
   * line by a different amount, so the channels differ in their echo pattern
   * itself and stay decorrelated even with `diffusion` at 0, where the velvet
   * sequences contribute nothing.
   */
  private createCore(channel: number): FdnReverbProcessor {
    const scale = this.sampleRate / 48000;
    const exact = DEFAULT_DELAYS_AT_48K.map((d, i) => (d + channel * CHANNEL_DELAY_SPREAD_AT_48K[i]) * scale);
    const delays = exact.map((d) => Math.max(1, Math.round(d)));
    if (this.minDelay === undefined) {
      return new FdnReverbProcessor(this.sampleRate, delays.length, this.rngForChannel(channel), delays);
    }
    const factor = (this.minDelay * this.sampleRate) / (DEFAULT_DELAYS_AT_48K[0] * scale);
    const scaled = coprimeNear(exact.map((d) => d * factor));
    const feedback = DEFAULT_FEEDBACK_DELAYS_AT_48K.map((k) => Math.max(0, Math.round(k * scale)));
    const n = scaled.length;
    const matrix = cyclicColumnShift(buildHadamardMatrix(n), n);
    return new FdnReverbProcessor(this.sampleRate, n, this.rngForChannel(channel), scaled, feedback, delays, matrix);
  }

  /**
   * Render one block. `input` may have any number of channels, including none;
   * every channel of `output` is written.
   */
  process(input: readonly Float32Array[], output: Float32Array[], params: FdnReverbParams): void {
    if (output.length === 0) return;
    const len = output[0].length;
    if (this.excitation.length !== len) {
      this.excitation = new Float32Array(len);
      this.wet = new Float32Array(len);
    }

    const excitation = this.excitation;
    excitation.fill(0);
    for (const channel of input) {
      for (let s = 0; s < len; s++) excitation[s] += channel[s];
    }
    if (input.length > 1) {
      for (let s = 0; s < len; s++) excitation[s] /= input.length;
    }

    const mix = clamp01(params.mix);
    // Reused across blocks: no allocation on the audio thread in the steady state.
    const wetParams = this.wetParams;
    wetParams.decayTimes = params.decayTimes;
    wetParams.preDelay = params.preDelay;
    wetParams.diffusion = params.diffusion;
    // Dry keeps its own channel; a mono input (or a mono output) uses the sum.
    const dryPerChannel = output.length > 1 && input.length > 1;
    for (let ch = 0; ch < output.length; ch++) {
      if (!this.cores[ch]) this.cores[ch] = this.createCore(ch);
      this.cores[ch].process(excitation, this.wet, wetParams);
      const dry = dryPerChannel ? input[ch] : excitation;
      const out = output[ch];
      for (let s = 0; s < len; s++) {
        out[s] = (1 - mix) * (dry ? dry[s] : 0) + mix * this.wet[s];
      }
    }
  }
}

/**
 * @throws {RangeError} Unless `decayTimes` is exactly one finite T60 per octave band, each
 *   within [MIN_DECAY_TIME, MAX_DECAY_TIME] seconds. `label` names the effect in the message.
 */
export function validateDecayTimes(decayTimes: unknown, label: string): void {
  if (
    !Array.isArray(decayTimes) ||
    decayTimes.length !== OCTAVE_BAND_COUNT ||
    !decayTimes.every((t) => typeof t === "number" && Number.isFinite(t) && t >= MIN_DECAY_TIME && t <= MAX_DECAY_TIME)
  ) {
    throw new RangeError(
      `${label} decayTimes must be ${OCTAVE_BAND_COUNT} finite values in ${MIN_DECAY_TIME}..${MAX_DECAY_TIME} seconds`,
    );
  }
}

/** Shortest and longest honored `minDelay` (s). */
export const MIN_FDN_MIN_DELAY = 0.001;
export const MAX_FDN_MIN_DELAY = 0.1;

/** @throws {RangeError} Unless `minDelay` is finite and within [MIN_FDN_MIN_DELAY, MAX_FDN_MIN_DELAY] seconds. */
export function validateFdnMinDelay(minDelay: number): void {
  if (!Number.isFinite(minDelay) || minDelay < MIN_FDN_MIN_DELAY || minDelay > MAX_FDN_MIN_DELAY) {
    throw new RangeError(
      `FDN reverb minDelay must be finite and within ${MIN_FDN_MIN_DELAY}..${MAX_FDN_MIN_DELAY} seconds`,
    );
  }
}

/** Clamp x to [0,1]. */
function clamp01(x: number): number {
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}
