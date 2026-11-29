import { OCTAVE_BAND_CENTERS, OCTAVE_BAND_COUNT } from "../bandGains";
import { FdnReverbBank, type FdnReverbParams, fdnDecayParamName } from "./fdn-reverb-core";
import { registerEffectProcessor } from "./register-effect";

/*
 * FDN reverb AudioWorklet shell — a thin AudioWorkletProcessor that delegates
 * ALL DSP math to the context-free FdnReverbProcessor in fdn-reverb-core.ts.
 * Mirrors the dattorro-reverb.ts / dynamics.ts core/shell split: this file owns
 * only the worklet plumbing (parameterDescriptors, process(), the
 * registerProcessor call); the algorithm lives in the unit-tested core.
 *
 * Algorithm: a Feedback Delay Network reverberator with a lossless Delay
 * Feedback Matrix A(z)=H·D_κ(z) — a Hadamard matrix scattered by per-feedback-
 * path pure delays (Schlecht & Habets 2020, "Scattering in Feedback Delay
 * Networks", §IV-A eq. 14) — per-delay-line octave-band absorption filters setting
 * the T60 of each band (Jot & Chaigne 1991; Schlecht & Habets 2017), and a multiplication-free velvet-noise diffuser on EACH delay
 * line, the VFDN "single" configuration (Fagerström, Alary, Schlecht & Välimäki
 * 2020, "Velvet-Noise Feedback Delay Network", §3). See fdn-reverb-core.ts for
 * the full citation and per-equation comments.
 */

const WORKLET_LOG_PREFIX = "[cacophony/worklet:fdn-reverb]";

export class FdnReverbWorkletProcessor extends AudioWorkletProcessor {
  // One stateful core per output channel, excited by the mono sum of the input
  // and advanced every block (see FdnReverbBank).
  private readonly bank: FdnReverbBank;
  private readonly decayTimes = new Float64Array(OCTAVE_BAND_COUNT);
  private readonly params: FdnReverbParams = { decayTimes: this.decayTimes, preDelay: 0, diffusion: 0, mix: 0 };

  /** `processorOptions.minDelay` (s), when given, sets the shortest delay line (see FdnReverbBank). */
  constructor(options?: AudioWorkletNodeOptions) {
    super(options);
    const { minDelay } = (options?.processorOptions ?? {}) as { minDelay?: number };
    this.bank = new FdnReverbBank(sampleRate, undefined, minDelay);
  }

  static get parameterDescriptors(): AudioParamDescriptor[] {
    // Defaults: a moderate room. One T60 in seconds per octave band
    // (decayTime125 … decayTime16000); preDelay in seconds; diffusion/mix
    // normalized to [0,1].
    return [
      ...OCTAVE_BAND_CENTERS.map((center) => [fdnDecayParamName(center), 1.5, 0.001, 20, "k-rate"]),
      ["preDelay", 0, 0, 1, "k-rate"],
      ["diffusion", 0.5, 0, 1, "k-rate"],
      ["mix", 0.3, 0, 1, "k-rate"],
    ].map(([name, defaultValue, minValue, maxValue, automationRate]) => ({
      name: name as string,
      defaultValue: defaultValue as number,
      minValue: minValue as number,
      maxValue: maxValue as number,
      automationRate: automationRate as AutomationRate,
    }));
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
    // No input channels means every upstream source has ended or disconnected;
    // the tail still has to be rendered.
    const input = inputs[0] ?? [];
    const output = outputs[0];

    if (!output || output.length === 0) {
      return true;
    }

    // k-rate params: take the first (constant-over-block) value.
    const params = this.params;
    for (let b = 0; b < OCTAVE_BAND_COUNT; b++) {
      this.decayTimes[b] = parameters[fdnDecayParamName(OCTAVE_BAND_CENTERS[b])][0];
    }
    params.preDelay = parameters.preDelay[0];
    params.diffusion = parameters.diffusion[0];
    params.mix = parameters.mix[0];

    this.bank.process(input, output, params);
    return true;
  }
}

console.info(`${WORKLET_LOG_PREFIX} module evaluating`);
try {
  registerEffectProcessor("fdn-reverb", FdnReverbWorkletProcessor);
  console.info(`${WORKLET_LOG_PREFIX} registerProcessor complete`);
} catch (error) {
  console.error(`${WORKLET_LOG_PREFIX} registerProcessor failed`, error);
  throw error;
}
