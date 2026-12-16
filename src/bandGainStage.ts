import { BAND_SECTIONS, designBandGains, linearToDb, OCTAVE_BAND_COUNT } from "./bandGains";
import type { AudioNode, AudioParam, BaseContext, BiquadFilterNode, GainNode } from "./context";
import { noteAutomation } from "./idleSuspend";

/**
 * Rendered response at a band whose target is at or below -30 dB is designed at
 * this level, so it stays at or below -30 dB while section gains stay bounded.
 */
export const BAND_FLOOR_DB = -36;

/**
 * @internal Owned linear ramps of several AudioParams that can be interrupted.
 * cancelScheduledValues removes a ramp's endpoint and AudioParam.value cannot
 * reliably recover an interrupted ramp, so start and target values are tracked.
 */
export class TrackedRamps {
  private readonly start: Float64Array;
  private readonly target: Float64Array;
  private startTime = 0;
  private endTime = 0;

  constructor(
    private readonly context: BaseContext,
    private readonly params: AudioParam[],
    initial: ArrayLike<number>,
  ) {
    this.start = Float64Array.from(initial);
    this.target = Float64Array.from(initial);
    params.forEach((param, i) => {
      param.value = initial[i];
    });
  }

  /** The value each param holds now on its current ramp. */
  current(): Float64Array {
    const now = this.context.currentTime;
    const fraction = this.endTime <= now ? 1 : Math.max(0, (now - this.startTime) / (this.endTime - this.startTime));
    return this.start.map((s, i) => s + (this.target[i] - s) * fraction);
  }

  /** Ramp every param from its current value to `values` over `durationMs` (0 = immediate). */
  rampTo(values: ArrayLike<number>, durationMs: number): void {
    const now = this.context.currentTime;
    const from = this.current();
    this.start.set(from);
    this.target.set(Array.from(values));
    this.startTime = now;
    this.endTime = now + durationMs / 1000;
    if (durationMs > 0) noteAutomation(this.context, this.endTime);
    this.params.forEach((param, i) => {
      param.cancelScheduledValues(now);
      if (durationMs <= 0) {
        param.setValueAtTime(this.target[i], now);
      } else {
        param.setValueAtTime(from[i], now);
        param.linearRampToValueAtTime(this.target[i], this.endTime);
      }
    });
  }

  cancel(): void {
    const now = this.context.currentTime;
    for (const param of this.params) param.cancelScheduledValues(now);
  }
}

/**
 * @internal A broadband gain followed by the eight-section band cascade of
 * {@link designBandGains}. Section gains and the level glide with linear
 * AudioParam ramps (dB for sections, linear amplitude for the level).
 */
export class BandGainStage {
  /** Head of the stage; connect the signal here. */
  readonly input: GainNode;
  private filters: BiquadFilterNode[] = [];
  private readonly level: TrackedRamps;
  private sections?: TrackedRamps;
  private sectionGainsDb = new Float64Array(OCTAVE_BAND_COUNT);
  private output?: AudioNode;

  constructor(
    private readonly context: BaseContext,
    output?: AudioNode,
  ) {
    this.input = context.createGain();
    this.level = new TrackedRamps(context, [this.input.gain], [1]);
    if (output) this.setOutput(output);
  }

  // Flat responses need only the level. Keep that ramp alive when the first
  // shaped response arrives, and retain the sections for subsequent glides.
  private addSections(): void {
    const { context } = this;
    this.filters = BAND_SECTIONS.map((section) => {
      const filter = context.createBiquadFilter();
      filter.type = section.type;
      filter.frequency.value = Math.min(section.frequency, context.sampleRate / 2);
      filter.Q.value = section.Q;
      return filter;
    });
    if (this.output) this.input.disconnect(this.output);
    let previous: AudioNode = this.input;
    for (const filter of this.filters) {
      previous.connect(filter);
      previous = filter;
    }
    if (this.output) previous.connect(this.output);
    this.sections = new TrackedRamps(
      context,
      this.filters.map((f) => f.gain),
      this.sectionGainsDb,
    );
  }

  /** The level until the first non-flat design, then the last section. */
  get tail(): AudioNode {
    return this.filters.at(-1) ?? this.input;
  }

  setOutput(output: AudioNode): void {
    if (output === this.output) return;
    if (this.output) this.tail.disconnect(this.output);
    this.output = output;
    this.tail.connect(output);
  }

  /**
   * Render linear per-band gains (any non-negative values) over `durationMs`.
   * `scale` multiplies every band (an image's distance gain, for example).
   */
  setGains(gains: readonly number[], durationMs: number, scale = 1): void {
    const targetDb = gains.map((g) => linearToDb(g * scale));
    const design = designBandGains(targetDb, this.context.sampleRate, BAND_FLOOR_DB, this.sectionGainsDb);
    if (!this.sections && design.sectionGainsDb.some((gain) => gain !== 0)) this.addSections();
    this.sectionGainsDb = design.sectionGainsDb;
    const level = design.levelDb === Number.NEGATIVE_INFINITY ? 0 : 10 ** (design.levelDb / 20);
    this.level.rampTo([level], durationMs);
    this.sections?.rampTo(design.sectionGainsDb, durationMs);
  }

  destroy(): void {
    this.level.cancel();
    this.sections?.cancel();
    this.input.disconnect();
    for (const filter of this.filters) filter.disconnect();
  }
}
