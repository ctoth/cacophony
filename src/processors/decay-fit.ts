/*
 * Reverberation time of measured impulse responses, for tests of the reverbs.
 */

/**
 * T60 from Schroeder backward integration of the summed band energy of
 * several responses (an ensemble average), line fit between -5 and -25 dB
 * (T20 extrapolated to 60 dB).
 */
export function schroederT60(bands: Float64Array[], fs: number): number {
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

/**
 * Band-pass around `center` spanning `octaves` (eighth-order Butterworth
 * high-pass and low-pass at center·2^(∓octaves/2)).
 */
export function bandAround(signal: Float32Array, center: number, fs: number, octaves: number): Float64Array {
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
