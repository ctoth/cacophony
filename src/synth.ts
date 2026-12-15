import type { BaseSound, Cacophony, PanType, PlayOptions, Position, SoundType } from "./cacophony";
import type { BaseContext, GainNode, OscillatorNode } from "./context";
import { TypedEventEmitter } from "./eventEmitter";
import type { SynthEvents } from "./events";
import type { FilterCloneOverrides } from "./filters";
import type { OscillatorCloneOverrides } from "./oscillatorMixin";
import type { PanCloneOverrides } from "./pannerMixin";
import { validatePlayOptions, validateSpatialOptions } from "./playOptions";
import { RoutableSource } from "./routableSource";
import { validateSpatialSmoothingTau } from "./spatialAutomation";
import { SynthPlayback } from "./synthPlayback";
import type { VolumeCloneOverrides } from "./volumeMixin";

type SynthCloneOverrides = FilterCloneOverrides & OscillatorCloneOverrides & PanCloneOverrides & VolumeCloneOverrides;

export class Synth extends RoutableSource implements BaseSound {
  _oscillatorOptions: Partial<OscillatorOptions>;
  playbacks: SynthPlayback[] = [];
  private eventEmitter: TypedEventEmitter<SynthEvents> = new TypedEventEmitter<SynthEvents>();
  /**
   * Register event listener.
   * @returns Cleanup function
   */
  on<K extends keyof SynthEvents>(event: K, listener: (data: SynthEvents[K]) => void): () => void {
    return this.eventEmitter.on(event, listener);
  }

  /**
   * Remove event listener.
   */
  off<K extends keyof SynthEvents>(event: K, listener: (data: SynthEvents[K]) => void): void {
    this.eventEmitter.off(event, listener);
  }

  protected emit<K extends keyof SynthEvents>(event: K, data: SynthEvents[K]): void {
    this.eventEmitter.emit(event, data);
  }

  protected async emitAsync<K extends keyof SynthEvents>(event: K, data: SynthEvents[K]): Promise<void> {
    return this.eventEmitter.emitAsync(event, data);
  }

  constructor(
    public context: BaseContext,
    protected globalGainNode: GainNode,
    public soundType: SoundType = "oscillator",
    public panType: PanType = "HRTF",
    oscillatorOptions: Partial<OscillatorOptions> = {},
    private _cacophony?: Cacophony,
  ) {
    super();
    this.context = context;
    this._oscillatorOptions = oscillatorOptions;
  }

  get cacophony(): Cacophony | undefined {
    return this._cacophony;
  }

  /**
   * Clones the current Synth instance, creating a deep copy with the option to override specific properties.
   * This method allows for the creation of a new, independent Synth instance based on the current one, with the
   * flexibility to modify certain attributes through the `overrides` parameter. This is particularly useful for
   * creating variations of a synth without affecting the original instance. The cloned instance includes all properties,
   * playback settings, and filters of the original, unless explicitly overridden.
   *
   * @param {SynthCloneOverrides} overrides - An object specifying properties to override in the cloned instance.
   *        This can include audio settings like volume, playback rate, and spatial positioning, as well as
   *        more complex configurations like 3D audio options and filter adjustments.
   */
  clone(overrides: Partial<SynthCloneOverrides> = {}): Synth {
    validateSpatialSmoothingTau(overrides.spatialSmoothingTau ?? this.spatialSmoothingTau);
    const panType = overrides.panType ?? this.panType;
    validateSpatialOptions(overrides, panType);
    const stereoPan = overrides.stereoPan !== undefined ? overrides.stereoPan : this.stereoPan;
    const volume = overrides.volume !== undefined ? overrides.volume : this.volume;
    const position = overrides.position !== undefined ? overrides.position : this.position;
    const filters = overrides.filters !== undefined ? overrides.filters : this._filters;
    const oscillatorOptions = { ...(overrides.oscillatorOptions ?? this._oscillatorOptions) };

    const clone = new Synth(
      this.context,
      this.globalGainNode,
      this.soundType,
      panType,
      oscillatorOptions,
      this._cacophony,
    );
    clone._volume = volume;
    clone.spatialSmoothingTau = overrides.spatialSmoothingTau ?? this.spatialSmoothingTau;
    clone._position = [...position] as Position;
    clone._stereoPan = stereoPan;
    // Apply HRTF override (if provided) through the canonical setter so the
    // discriminated `_threeDOptions` invariant is preserved. Without an override
    // the new clone keeps its default HRTF storage initialized in the container.
    if (overrides.threeDOptions !== undefined) {
      clone.threeDOptions = overrides.threeDOptions;
    } else if (panType === "HRTF" && this.panType === "HRTF") {
      clone.threeDOptions = this.threeDOptions;
    }
    if (panType === "HRTF") {
      clone.position = [...position] as Position;
    }
    clone.addFilters(filters);
    return clone;
  }

  /**
   * Generates a Playback instance for the synth without starting playback.
   * This allows for pre-configuration of playback properties such as volume and position before the synth is actually played.
   */
  preplay(): SynthPlayback[] {
    const oscillator = this.context.createOscillator();
    const playbacks = this.createPlayback(oscillator);
    return playbacks;
  }

  private createPlayback(oscillator: OscillatorNode): SynthPlayback[] {
    if (this.oscillatorOptions.detune !== undefined) oscillator.detune.value = this.oscillatorOptions.detune;
    if (this.oscillatorOptions.frequency !== undefined) oscillator.frequency.value = this.oscillatorOptions.frequency;
    if (this.oscillatorOptions.type) oscillator.type = this.oscillatorOptions.type;

    const gainNode = this.context.createGain();
    let playback: SynthPlayback | undefined;
    try {
      const primaryTargetNode = this._resolveRouteTargetNode();
      gainNode.connect(primaryTargetNode);
      playback = new SynthPlayback(this, oscillator, gainNode);
      this._preparePlayback(playback);
      playback.volume = this.volume;
      if (this.panType === "HRTF") {
        playback.threeDOptions = this.threeDOptions;
        playback.position = this.position;
      } else if (this.panType === "stereo") {
        playback.stereoPan = this.stereoPan;
      }
      this.playbacks.push(playback);
      return [playback];
    } catch (error) {
      playback?.cleanup();
      oscillator.disconnect();
      gainNode.disconnect();
      throw error;
    }
  }

  play(options?: PlayOptions): ReturnType<this["preplay"]> {
    validatePlayOptions(options, this.panType, "synth");
    const playbacks = super.play(options) as ReturnType<this["preplay"]>;
    this.emit("play", playbacks[0]);
    return playbacks;
  }

  stop(): void {
    super.stop();
    this.emit("stop", undefined);
  }

  cleanup(): void {
    super.stop();
    this.eventEmitter.removeAllListeners();
    super.cleanup();
  }

  pause(): void {
    super.pause();
    this.emit("pause", undefined);
  }

  resume(): void {
    this.playbacks.filter((playback) => playback.isPaused).forEach((playback) => playback.play());
    this.emit("resume", undefined);
  }

  get volume(): number {
    return super.volume;
  }

  set volume(volume: number) {
    super.volume = volume;
    this.emit("volumeChange", volume);
  }

  get oscillatorOptions(): Partial<OscillatorOptions> {
    return this._oscillatorOptions;
  }

  set oscillatorOptions(options: Partial<OscillatorOptions>) {
    this._oscillatorOptions = options;
    this.playbacks.forEach((p) => {
      if (p.source) {
        if (this.oscillatorOptions.detune !== undefined) p.source.detune.value = this.oscillatorOptions.detune;
        if (this.oscillatorOptions.frequency !== undefined) p.source.frequency.value = this.oscillatorOptions.frequency;
        if (this.oscillatorOptions.type) p.source.type = this.oscillatorOptions.type;
      }
    });
  }

  get frequency(): number {
    return (this.oscillatorOptions.frequency as number) ?? 440;
  }

  set frequency(frequency: number) {
    this._oscillatorOptions.frequency = frequency;
    this.playbacks.forEach((p) => (p.frequency = frequency));
    this.emit("frequencyChange", frequency);
  }

  get detune(): number {
    return this.oscillatorOptions.detune ?? 0;
  }

  set detune(detune: number) {
    this._oscillatorOptions.detune = detune;
    this.playbacks.forEach((p) => (p.detune = detune));
    this.emit("detuneChange", detune);
  }

  get type(): OscillatorType {
    return (this.oscillatorOptions.type as OscillatorType) ?? "sine";
  }

  set type(type: OscillatorType) {
    this._oscillatorOptions.type = type;
    this.playbacks.forEach((p) => (p.type = type));
    this.emit("typeChange", type);
  }
}
