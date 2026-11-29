/*
 * Diffuse room-reverb impulse response: a late tail made of decaying Gaussian
 * noise per octave band, for the native ConvolverNode of a
 * {@link import('./effects').DiffuseReverbEffect}.
 *
 * A room's late reverberation is, to a very good approximation, Gaussian noise
 * whose envelope decays exponentially with a frequency-dependent rate: the
 * modal overlap of a real room is in the hundreds, so its tail has no audible
 * mode structure. A feedback delay network with eight lines has a modal overlap
 * below one in a medium room and rings; a convolution with decaying noise does
 * not.
 *
 * Generation, per output channel (each channel its own noise, so the channels
 * are decorrelated):
 *   1. Gaussian white noise from a fixed seed (mulberry32 + Box-Muller), so the
 *      response is the same on every build.
 *   2. Per band, the noise times that band's decay envelope (step 3), then an
 *      octave filter bank whose eight bands sum exactly to the input: in the
 *      frequency domain each band is a real, zero-phase weight, the weights a
 *      partition of unity (they add to 1 at every frequency), with a
 *      raised-cosine crossover {@link DIFFUSE_CROSSOVER_WIDTH} wide centred on
 *      the geometric midpoint between adjacent OCTAVE_BAND_CENTERS. Outside
 *      the crossovers a band holds nothing of its neighbours, so a band that
 *      decays fast is not masked by a slow neighbour's skirt, as it is with
 *      recursive crossovers (an eighth-order Linkwitz-Riley tree left the
 *      Bathroom's 250 Hz band 17.6 dB under the 125 Hz band at 125 Hz, which
 *      doubled the measured 125 Hz T60).
 *   3. Each band times its decay envelope exp(−3 ln10 · t / T60) (−60 dB at
 *      t = T60) and an onset ramp; the bands are summed.
 *   4. Calibration: each band is scaled so its energy is the FDN default
 *      lines' impulse energy at that band's T60 ({@link fdnDefaultEnergy})
 *      times the band's share of white-noise power; then the energy of the sum
 *      in each band is measured (Parseval, the same weights) and each band's
 *      gain corrected toward its target (two passes), since adjacent bands
 *      overlap in the crossovers. A flat T60 therefore gives the default FDN's
 *      total energy, and a send calibrated for the FDN keeps its level band by
 *      band.
 */

import FFT from "fft.js";

import { OCTAVE_BAND_CENTERS, OCTAVE_BAND_COUNT } from "./bandGains";
import { fdnDefaultEnergy, MAX_DECAY_TIME, MIN_DECAY_TIME } from "./processors/fdn-reverb-core";

/**
 * Onset ramp of the tail (s), a raised-cosine fade-in. The tail's first sample
 * would otherwise jump from silence to its full level in every band at once, a
 * click at the start of every reverberant response; 1 ms removes the step while
 * staying short against the tail's first arrival (the mean free time of a room,
 * several milliseconds). With the response starting at zero, an input that is
 * cut off also leaves a continuous output.
 */
export const DIFFUSE_ONSET_RAMP = 0.001;

/**
 * Longest impulse response (s). The response runs until its slowest band is
 * 60 dB down, which is that band's T60; the cap equals the longest accepted T60,
 * so no band is ever cut short.
 */
export const DIFFUSE_MAX_LENGTH = MAX_DECAY_TIME;

/**
 * Width of each crossover between adjacent bands, in octaves: the band weights
 * cross from 1 to 0 over this span around the band edge. Narrow, so a band
 * whose neighbour decays far more slowly keeps its own decay (a third of an
 * octave let the Bathroom's 250 Hz band, 0.459 s, lengthen the 125 Hz band's
 * 0.177 s by 12 to 120%); still several FFT bins wide at the lowest edge for
 * any response over 0.1 s, so the weights stay smooth.
 */
export const DIFFUSE_CROSSOVER_WIDTH = 1 / 12;

/** Default seed of channel 0's noise. */
const DIFFUSE_SEED = 0x2f6b9d13;

/** Band edges: the geometric midpoints between adjacent OCTAVE_BAND_CENTERS. */
function bandEdges(): number[] {
  const edges: number[] = [];
  for (let b = 0; b + 1 < OCTAVE_BAND_COUNT; b++) {
    edges.push(Math.sqrt(OCTAVE_BAND_CENTERS[b] * OCTAVE_BAND_CENTERS[b + 1]));
  }
  return edges;
}

/**
 * The eight band weights at the one-sided bins 0..size/2 of a `size`-point FFT:
 * real, non-negative, adding to exactly 1 at every bin.
 */
export function octaveBandWeights(size: number, sampleRate: number): Float64Array[] {
  const bins = size / 2 + 1;
  const half = DIFFUSE_CROSSOVER_WIDTH / 2;
  // below[e][k]: the weight below edge e (1 well under it, 0 well over it).
  const below = bandEdges().map((edge) => {
    const weights = new Float64Array(bins);
    for (let k = 0; k < bins; k++) {
      const x = k === 0 ? Number.NEGATIVE_INFINITY : Math.log2((k * sampleRate) / size / edge);
      weights[k] = x <= -half ? 1 : x >= half ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * (x + half)) / (2 * half));
    }
    return weights;
  });
  const bands: Float64Array[] = [];
  for (let b = 0; b < OCTAVE_BAND_COUNT; b++) {
    const upper = b < below.length ? below[b] : undefined;
    const lower = b > 0 ? below[b - 1] : undefined;
    bands.push(Float64Array.from({ length: bins }, (_, k) => (upper ? upper[k] : 1) - (lower ? lower[k] : 0)));
  }
  return bands;
}

/** Share of the power of white noise in each band: the mean over all bins (both sides) of the squared weight. */
function bandShares(weights: readonly Float64Array[], size: number): Float64Array {
  return Float64Array.from(weights, (w) => {
    let sum = w[0] * w[0] + w[size / 2] * w[size / 2];
    for (let k = 1; k < size / 2; k++) sum += 2 * w[k] * w[k];
    return sum / size;
  });
}

/** Energy of the real signal with spectrum `spectrum` (complete, interleaved) in each band (Parseval). */
function bandEnergies(spectrum: ArrayLike<number>, weights: readonly Float64Array[], size: number): Float64Array {
  return Float64Array.from(weights, (w) => {
    const power = (k: number) => spectrum[2 * k] ** 2 + spectrum[2 * k + 1] ** 2;
    let sum = w[0] * w[0] * power(0) + w[size / 2] * w[size / 2] * power(size / 2);
    for (let k = 1; k < size / 2; k++) sum += 2 * w[k] * w[k] * power(k);
    return sum / size;
  });
}

/** mulberry32: a small, fast, seedable uniform generator on [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianNoise(length: number, seed: number): Float64Array {
  const uniform = mulberry32(seed);
  const out = new Float64Array(length);
  for (let n = 0; n < length; n += 2) {
    const u1 = 1 - uniform(); // (0, 1]: log is finite
    const u2 = uniform();
    const r = Math.sqrt(-2 * Math.log(u1));
    out[n] = r * Math.cos(2 * Math.PI * u2);
    if (n + 1 < length) out[n + 1] = r * Math.sin(2 * Math.PI * u2);
  }
  return out;
}

function clampDecay(t60: number): number {
  return Math.min(MAX_DECAY_TIME, Math.max(MIN_DECAY_TIME, t60));
}

/** Length in samples of the response for these decay times. */
export function diffuseImpulseLength(decayTimes: ArrayLike<number>, sampleRate: number): number {
  let longest = MIN_DECAY_TIME;
  for (let b = 0; b < OCTAVE_BAND_COUNT; b++) longest = Math.max(longest, clampDecay(decayTimes[b]));
  return Math.max(1, Math.ceil(Math.min(DIFFUSE_MAX_LENGTH, longest) * sampleRate));
}

function mixBands(bands: readonly Float64Array[], gains: Float64Array, size: number): Float64Array {
  const sum = new Float64Array(size);
  bands.forEach((band, b) => {
    const gain = gains[b];
    for (let n = 0; n < band.length; n++) sum[n] += gain * band[n];
  });
  return sum;
}

/**
 * Generate the diffuse impulse response: `channels` independent channels of
 * octave-band decaying Gaussian noise, starting at sample 0 (the caller delays
 * it by the tail's first arrival). Deterministic for given arguments.
 *
 * @param decayTimes T60 (s) per band of OCTAVE_BAND_CENTERS, 8 values.
 * @param sampleRate fs in Hz.
 * @param channels Number of output channels (default 2).
 * @param seed Seed of channel 0's noise; channel c uses seed + c. The effect
 *   always uses the default, so its response never changes; tests vary it to
 *   average over noise realizations.
 */
export function generateDiffuseImpulse(
  decayTimes: ArrayLike<number>,
  sampleRate: number,
  channels = 2,
  seed = DIFFUSE_SEED,
): Float32Array[] {
  const length = diffuseImpulseLength(decayTimes, sampleRate);
  // Zero-padded to twice the length, so a zero-phase band's spread before
  // t = 0 lands past the response and nothing wraps into it.
  const size = Math.max(4, 2 ** Math.ceil(Math.log2(2 * length)));
  const fft = new FFT(size);
  const weights = octaveBandWeights(size, sampleRate);
  const shares = bandShares(weights, size);
  const target = Float64Array.from({ length: OCTAVE_BAND_COUNT }, (_, b) => {
    return fdnDefaultEnergy(clampDecay(decayTimes[b])) * shares[b];
  });
  const ramp = Math.max(1, Math.round(DIFFUSE_ONSET_RAMP * sampleRate));
  const input = new Float64Array(size);
  const spectrum = new Float64Array(2 * size);
  const time = new Float64Array(2 * size);
  const result: Float32Array[] = [];
  for (let channel = 0; channel < channels; channel++) {
    const noise = gaussianNoise(length, seed + channel);
    const gains = new Float64Array(OCTAVE_BAND_COUNT);
    // Each band: the noise under that band's decay envelope, THEN the band's
    // zero-phase weight. Filtering after the envelope keeps every band inside
    // its own weight: an envelope applied after the filter widens the band by
    // the envelope's bandwidth, and a slow band so widened lengthens a fast
    // neighbour's decay (the Living Room's 125 Hz band, 0.159 s beside 0.279 s,
    // measured 25% long).
    const shaped = weights.map((w, b) => {
      const step = 10 ** (-3 / (sampleRate * clampDecay(decayTimes[b]))); // amplitude ratio per sample: -60 dB over T60
      let envelope = 1;
      input.fill(0);
      for (let n = 0; n < length; n++) {
        const onset = n < ramp ? 0.5 - 0.5 * Math.cos((Math.PI * n) / ramp) : 1;
        input[n] = noise[n] * envelope * onset;
        envelope *= step;
      }
      fft.realTransform(spectrum, input);
      fft.completeSpectrum(spectrum);
      for (let k = 0; k < size; k++) {
        const g = w[k <= size / 2 ? k : size - k];
        spectrum[2 * k] *= g;
        spectrum[2 * k + 1] *= g;
      }
      fft.inverseTransform(time, spectrum);
      const band = new Float64Array(length);
      let energy = 0;
      for (let n = 0; n < length; n++) {
        band[n] = time[2 * n];
        energy += band[n] * band[n];
      }
      gains[b] = energy > 0 ? Math.sqrt(target[b] / energy) : 0;
      return band;
    });
    // Adjacent bands overlap in the crossovers: measure the sum in each band
    // (Parseval, the same weights) and correct each gain toward its target.
    for (let pass = 0; pass < 2; pass++) {
      input.fill(0);
      input.set(mixBands(shaped, gains, length));
      fft.realTransform(spectrum, input);
      fft.completeSpectrum(spectrum);
      bandEnergies(spectrum, weights, size).forEach((energy, b) => {
        if (energy > 0) gains[b] *= Math.sqrt(target[b] / energy);
      });
    }
    result.push(Float32Array.from(mixBands(shaped, gains, length)));
  }
  return result;
}
