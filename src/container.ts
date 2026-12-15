import type { BasePlayback } from "./basePlayback";
import type { Cacophony, FadeType, PanType, PlayOptions, Position } from "./cacophony";
import type { BiquadFilterNode } from "./context";
import type { FilterManager } from "./filters";
import type { HrtfPannerOptions, ThreeDOptions } from "./pannerMixin";
import { type SpatialOptions, validateSpatialOptions } from "./playOptions";
import { validateSpatialSmoothingTau } from "./spatialAutomation";

type Constructor<T = FilterManager> = abstract new (...args: any[]) => T;

/**
 * Fully populated HRTF configuration defaults, independent of the source's mode.
 */
const defaultHrtfThreeDOptions: ThreeDOptions = {
  panType: "HRTF",
  coneInnerAngle: 360,
  coneOuterAngle: 360,
  coneOuterGain: 0,
  distanceModel: "inverse",
  maxDistance: 10000,
  channelCount: 2,
  channelCountMode: "clamped-max",
  channelInterpretation: "speakers",
  panningModel: "HRTF",
  refDistance: 1,
  rolloffFactor: 1,
  positionX: 0,
  positionY: 0,
  positionZ: 0,
  orientationX: 0,
  orientationY: 0,
  orientationZ: 0,
};

/**
 * Public structural contract of the class returned by the {@link PlaybackContainer}
 * mixin factory. Describes the surface that consumers can rely on when they hold
 * a reference to a container (for example, `BasePlayback.origin`).
 *
 * `stereoPan` is `number` (centered = `0`); the storage and setter only ever
 * carry a number, so the public read shape matches.
 */
export interface PlaybackContainer {
  cacophony?: Cacophony;
  readonly panType: PanType;
  playbacks: BasePlayback[];
  _position: Position;
  _stereoPan: number;
  _threeDOptions: ThreeDOptions;
  _volume: number;
  /** Spatial time constant in seconds; assigning changes current and future voices. */
  spatialSmoothingTau: number;
  /** @internal Validate a broadcast, including every voice, without mutation. */
  _validateSpatialOptions(options: SpatialOptions): void;
  preplay(): BasePlayback[];
  play(options?: PlayOptions): BasePlayback[];
  stop(): void;
  pause(): void;
  addFilter(filter: BiquadFilterNode): void;
  removeFilter(filter: BiquadFilterNode): void;
  get isPlaying(): boolean;
  get position(): Position;
  set position(position: Position);
  get threeDOptions(): ThreeDOptions;
  set threeDOptions(options: ThreeDOptions | Partial<HrtfPannerOptions>);
  get stereoPan(): number;
  set stereoPan(value: number);
  get volume(): number;
  set volume(volume: number);
  fadeTo(value: number, duration: number, type?: FadeType): Promise<void>;
  fadeIn(duration: number, type?: FadeType): Promise<void>;
  fadeOut(duration: number, type?: FadeType): Promise<void>;
  stopWithFade(duration: number, type?: FadeType): Promise<void>;
}

type PlaybackContainerConstructor<TBase extends Constructor> = TBase &
  (abstract new (
    ...args: any[]
  ) => PlaybackContainer);

export function PlaybackContainer<TBase extends Constructor>(Base: TBase): PlaybackContainerConstructor<TBase>;
export function PlaybackContainer<TBase extends Constructor>(Base: TBase) {
  abstract class PlaybackContainer extends Base {
    declare readonly cacophony?: Cacophony;
    abstract readonly panType: PanType;
    playbacks: BasePlayback[] = [];
    _position: Position = [0, 0, 0];
    _stereoPan: number = 0;
    /**
     * HRTF configuration for future voices. The source's panType selects the mode;
     * this configuration cannot switch it.
     */
    _threeDOptions: ThreeDOptions = { ...defaultHrtfThreeDOptions };
    _volume: number = 1;
    private _spatialSmoothingTau?: number;

    /**
     * Spatial time constant in seconds, inherited from the owning Cacophony (default 0).
     * Setting it changes current and future voices; a voice can override it individually
     * until the next container assignment. Initial poses remain immediate.
     * @throws RangeError for negative or non-finite values.
     */
    get spatialSmoothingTau(): number {
      return this._spatialSmoothingTau ?? this.cacophony?.spatialSmoothingTau ?? 0;
    }

    set spatialSmoothingTau(tau: number) {
      validateSpatialSmoothingTau(tau);
      this._spatialSmoothingTau = tau;
      this.playbacks.forEach((playback) => {
        playback.spatialSmoothingTau = tau;
      });
    }

    abstract preplay(): BasePlayback[];

    /** @internal */
    _validateSpatialOptions(options: SpatialOptions): void {
      validateSpatialOptions(options, this.panType);
      for (const playback of this.playbacks) playback._validateSpatialOptions(options);
    }

    /**
     * Starts playback of the sound and returns a Playback instance representing this particular playback.
     * Multiple Playback instances can be created by calling this method multiple times,
     * allowing for the same sound to be played concurrently with different settings.
     */

    play(options?: PlayOptions): BasePlayback[] {
      const existingVoices = new Set(this.playbacks);
      const playback = this.preplay();
      try {
        playback.forEach((p) => p.play(options));
      } catch (error) {
        for (const voice of playback) {
          if (existingVoices.has(voice)) continue;
          voice.stop();
          voice.cleanup();
          const index = this.playbacks.indexOf(voice);
          if (index !== -1) this.playbacks.splice(index, 1);
        }
        throw error;
      }
      return playback;
    }

    /**
     * Stops all current playbacks of the sound immediately. This will halt the sound regardless of how many times it has been played.
     */

    stop() {
      const voices = this.playbacks;
      this.playbacks = [];
      voices.forEach((p) => {
        p.stop();
        p.cleanup();
      });
    }

    /**
     * Pauses all current playbacks of the sound.
     */

    pause(): void {
      this.playbacks.forEach((playback) => playback.pause());
    }

    /**
     * Adds a BiquadFilterNode to the container's filter chain.
     * Filters are cloned when creating new playbacks - existing playbacks are not affected.
     * Each playback gets independent filter instances for isolated processing.
     */

    addFilter(filter: BiquadFilterNode): void {
      super.addFilter(filter);
      // Note: Filters are cloned when creating new playbacks.
      // Existing playbacks remain unchanged to maintain independent filter chains.
    }

    /**
     * Removes a BiquadFilterNode from the container's filter chain.
     * Only affects future playbacks - existing playbacks retain their cloned filters.
     * @throws {Error} If the filter was never added to this container.
     */

    removeFilter(filter: BiquadFilterNode): void {
      super.removeFilter(filter);
      // Note: Existing playbacks have cloned filter instances and are not affected.
    }

    /**
     * Returns a boolean indicating whether the object is currently playing.
     * an object is playing if any of its playbacks are currently playing.
     */

    get isPlaying(): boolean {
      return this.playbacks.some((p) => p.isPlaying);
    }

    /**
     * Retrieves the current 3D spatial position of the sound in the audio context.
     * The position is returned as an array of three values[x, y, z].
     */

    get position(): Position {
      return [this._threeDOptions.positionX, this._threeDOptions.positionY, this._threeDOptions.positionZ];
    }

    /**
     * Sets the 3D spatial position of the sound in the audio context.
     * The position is an array of three values[x, y, z].
     * This method updates the position of all active playbacks of the sound.
     */

    set position(position: Position) {
      this._validateSpatialOptions({ position });
      this._threeDOptions.positionX = position[0];
      this._threeDOptions.positionY = position[1];
      this._threeDOptions.positionZ = position[2];
      this.playbacks.forEach((p) => (p.position = position));
    }

    /**
     * Returns a fresh copy of the canonical 3D-audio configuration. The clone
     * prevents callers from mutating the container's internal state via the
     * returned reference (previously the raw `_threeDOptions` object leaked).
     */
    get threeDOptions(): ThreeDOptions {
      return { ...this._threeDOptions };
    }

    /**
     * Configures HRTF panning without switching modes. Omitted fields retain
     * their current values. Rejects incompatible sources or voices before mutation.
     */
    set threeDOptions(options: ThreeDOptions | Partial<HrtfPannerOptions>) {
      this._validateSpatialOptions({ threeDOptions: options });
      for (const [key, value] of Object.entries(options)) {
        if (value !== undefined && Object.hasOwn(defaultHrtfThreeDOptions, key)) {
          Object.assign(this._threeDOptions, { [key]: value });
        }
      }
      if ("position" in options && options.position !== undefined) {
        [this._threeDOptions.positionX, this._threeDOptions.positionY, this._threeDOptions.positionZ] =
          options.position;
      }
      this.playbacks.forEach((p) => (p.threeDOptions = options));
    }

    get stereoPan(): number {
      return this._stereoPan;
    }

    set stereoPan(value: number) {
      this._validateSpatialOptions({ stereoPan: value });
      this._stereoPan = value;
      this.playbacks.forEach((p) => (p.stereoPan = value));
    }

    /***
     * Gets the volume of the sound. This volume level affects all current and future playbacks of this sound instance.
     * The volume is specified as a linear value between 0 (silent) and 1 (full volume).
     */

    get volume(): number {
      return this._volume;
    }

    /***
     * Sets the volume of the sound. This volume level affects all current and future playbacks of this sound instance.
     * The volume is specified as a linear value between 0 (silent) and 1 (full volume).
     */

    set volume(volume: number) {
      this._volume = volume;
      this.playbacks.forEach((p) => (p.volume = volume));
    }

    /**
     * Fades the volume of all playbacks to a target value over a duration.
     * @param {number} value - The target volume (0 to 1).
     * @param {number} duration - The fade duration in milliseconds.
     * @param {FadeType} type - The fade curve type. Defaults to "linear".
     * @returns {Promise<void>} Resolves when all fades complete.
     */
    fadeTo(value: number, duration: number, type?: FadeType): Promise<void> {
      this._volume = value;
      return Promise.all(this.playbacks.map((p) => p.fadeTo(value, duration, type))).then(() => {});
    }

    /**
     * Fades in all playbacks from silence to their current volume.
     * @param {number} duration - The fade duration in milliseconds.
     * @param {FadeType} type - The fade curve type. Defaults to "linear".
     * @returns {Promise<void>} Resolves when all fades complete.
     */
    fadeIn(duration: number, type?: FadeType): Promise<void> {
      return Promise.all(this.playbacks.map((p) => p.fadeIn(duration, type))).then(() => {});
    }

    /**
     * Fades out all playbacks from their current volume to silence.
     * @param {number} duration - The fade duration in milliseconds.
     * @param {FadeType} type - The fade curve type. Defaults to "linear".
     * @returns {Promise<void>} Resolves when all fades complete.
     */
    fadeOut(duration: number, type?: FadeType): Promise<void> {
      return Promise.all(this.playbacks.map((p) => p.fadeOut(duration, type))).then(() => {});
    }

    /**
     * Fades out all playbacks then stops them.
     * @param {number} duration - The fade-out duration in milliseconds.
     * @param {FadeType} type - The fade curve type. Defaults to "linear".
     * @returns {Promise<void>} Resolves after stopping, or after scheduling fades and stops offline.
     */
    stopWithFade(duration: number, type?: FadeType): Promise<void> {
      const starts = new Map(this.playbacks.map((voice) => [voice, voice._startGeneration]));
      const fade = this.fadeOut(duration, type);
      for (const [voice, generation] of starts) {
        if (voice._startGeneration === generation && voice._scheduleOfflineFadeStop(duration)) starts.delete(voice);
      }
      return fade.then(() => {
        if (!starts.size) return;
        if (this.playbacks.every((voice) => starts.get(voice) === voice._startGeneration)) {
          this.stop();
          return;
        }
        for (const [voice, generation] of starts) {
          if (voice._startGeneration !== generation || !this.playbacks.includes(voice)) continue;
          voice.stop();
          if (voice._startGeneration !== generation) continue;
          voice.cleanup();
          const index = this.playbacks.indexOf(voice);
          if (index !== -1) this.playbacks.splice(index, 1);
        }
      });
    }
  }
  return PlaybackContainer;
}
