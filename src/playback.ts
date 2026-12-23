/**
 * The Playback class encapsulates the functionality for playing audio in a web application.
 * It integrates with the repo's audio-context abstractions so playback works across native and mocked contexts.
 * This class allows for the manipulation of audio playback through various features such as:
 * - Playing and stopping audio
 * - Looping audio a specific number of times or infinitely
 * - Adjusting volume and playback rate
 * - Applying stereo or 3D (HRTF) panning
 * - Adding and removing filters to modify the audio output
 * - Handling audio looping with custom logic
 * - Fading audio in and out linearly or exponentially
 * - Seeking to specific points in the audio
 * - Checking if the audio is currently playing
 * - Cleaning up resources when the audio is no longer needed
 *
 * The class is designed to be flexible and can be used with different types of audio sources,
 * including buffer sources and media elements. It also provides detailed control over the audio's
 * spatial characteristics when using 3D audio.
 */

import { BandGainStage } from "./bandGainStage";
import { OCTAVE_BAND_COUNT, validateBandGains } from "./bandGains";
import { BasePlayback } from "./basePlayback";
import type { BaseSound, FadeType, LoopCount, PanType, PlayOptions } from "./cacophony";
import type {
  AudioBuffer,
  AudioNode,
  AudioParam,
  AudioWorkletNode,
  BaseContext,
  BiquadFilterNode,
  DelayNode,
  GainNode,
  PannerNode,
  SourceNode,
} from "./context";
import { noteAutomation } from "./idleSuspend";
import type { HrtfPannerOptions, PanCloneOverrides, ThreeDOptions } from "./pannerMixin";
import { applyPlayOptions, validatePlayOptions, validateSpatialOptions } from "./playOptions";
import { type ReflectionImage, Reflections, validateReflectionImages } from "./reflections";
import type { Sound } from "./sound";
import { validateSpatialSmoothingTau } from "./spatialAutomation";
import { WORKLETS } from "./worklets";

type PlaybackCloneOverrides = PanCloneOverrides & {
  loopCount: LoopCount;
  panType: PanType;
};

export interface PrepareSeekOptions {
  /** Cancel preparation without starting playback. */
  signal?: AbortSignal;
  /** Maximum readiness wait in milliseconds, default 10,000. Range: (0, 2^31 - 1]. */
  timeoutMs?: number;
}

export class Playback extends BasePlayback implements BaseSound {
  private context: BaseContext;
  public declare source?: SourceNode;
  loopCount: LoopCount = 0;
  currentLoop: number = 0;
  private buffer?: AudioBuffer;
  private _offset: number = 0;
  private _startTime: number = 0;
  private _playbackRate: number = 1;
  private _clipRegion?: Readonly<{ start: number; end: number }>;
  private _scheduledStop?: { source: SourceNode; at: number };
  /**
   * Promise that tracks an in-flight media-element `.play()` settlement.
   * Set when the media element's `play()` returns a pending promise; cleared
   * once that promise settles. Used by `loopEnded` to avoid racing source-state
   * mutations (`seek`/`play`) against the deferred state transition driven by
   * this promise.
   */
  private _mediaPlayPromise?: Promise<void>;
  private _cancelMediaStart?: () => void;
  private _cancelPrepareSeek?: () => void;
  /** Isolates paused media decoding (notably WebKit seek output) from the graph. */
  private _mediaPreparationGate?: GainNode;
  _fadeInConfig?: { duration: number; type: FadeType; perLoop: boolean; targetVolume: number };
  _fadeOutConfig?: { duration: number; type: FadeType };
  // Keep the terminal envelope independent of volume changes and fade-ins.
  private _endGain?: GainNode;
  /** Repeat window of a media element, in seconds; enforced by a timer that follows its cursor. */
  private _mediaRegion?: Readonly<{ start: number; end: number }>;
  private _mediaEndTimer?: ReturnType<typeof setTimeout>;
  /** Render-clock time at which the scheduled media end fade reaches silence. */
  private _mediaFadeEnd?: number;
  _loopEndCallback?: () => void;
  /**
   * Desired pitch-shift factor (1 = no shift, 2 = +1 octave, 0.5 = -1 octave).
   * Stored even before the worklet node exists so a value set on a cleaned-up /
   * not-yet-built playback is honoured once {@link setPitchShift} builds the node.
   */
  private _pitchFactor: number = 1;
  private _bandStage?: BandGainStage;
  private _bandGains: readonly number[] = UNITY_BAND_GAINS;
  private _reflections?: Reflections;
  /** The node the volume node currently feeds (reflection fan-out, band stage or panner). */
  private _volumeTarget?: AudioNode;
  /**
   * Unity node after the direct panner: the voice's direct path after effects,
   * volume, fades, band stage and panning, without early-reflection images.
   * Aux sends tap here. It outlives panner replacement and reflection changes.
   */
  private _directTap?: GainNode;
  /** Unity node aux sends connect from (`_sendTap`); fed by `wireSendFeed`. */
  private _sendNode?: GainNode;
  /** Whether anything has asked for the send tap; the feed is built only then. */
  private _sendFeedActive = false;
  /** The node that currently feeds the panner: the direct path before panning. */
  private _pannerFeed?: AudioNode;
  /** The node currently connected into the send feed (the panner feed or the direct tap). */
  private _sendSource?: AudioNode;
  /**
   * Room feed of an HRTF-panned voice: the direct path before the panner,
   * delayed by the panner's latency and shaped by the diffuse-field HRTF
   * energy ({@link HRTF_DIFFUSE_FIELD_BAND_GAINS}).
   */
  private _hrtfFeed?: { delay: DelayNode; bands: BandGainStage };
  /** Unity sum of the direct path and the reflection images: {@link outputNode}. */
  private _output?: GainNode;
  /**
   * Active linear playback-rate ramp on the render clock (seconds). Before
   * `start` the rate is `from`, after `end` it is `to`. The source position is
   * the integral of this piecewise-linear rate from `_startTime`.
   */
  private _rateRamp: { start: number; end: number; from: number; to: number } = { start: 0, end: 0, from: 1, to: 1 };
  /** The source playbackRate param that holds scheduled ramp events, if any. */
  private _rateParamRamped?: AudioParam;
  /**
   * Creates an instance of the Playback class.
   * @throws {Error} Throws an error if an invalid pan type is provided.
   */

  constructor(
    public origin: Sound,
    source: SourceNode,
    gainNode: GainNode,
  ) {
    super(origin);
    this.context = origin.context;
    this.loopCount = origin.loopCount;
    this.setPanType(origin.panType, origin.context);
    this.source = source;
    if ("buffer" in source && source.buffer) {
      this.buffer = source.buffer;
    }
    this.setupSourceNode(source);
    this.setGainNode(gainNode);
    this._output = this.context.createGain();
    this._directTap = this.context.createGain();
    this._directTap.connect(this._output);
    this.setEffectChainEndpoints(this.source, this.panner!);
    this.panner!.connect(this._directTap);
  }

  protected override get pannerDestination(): AudioNode {
    return this._directTap!;
  }

  /**
   * @internal Aux sends carry the direct path only; reflection images are heard dry.
   * An HRTF-panned voice sends its direct path from before the panner, so the
   * send does not depend on the source's direction (`wireSendFeed`).
   */
  override get _sendTap(): AudioNode {
    if (!this._directTap) {
      throw new Error("Cannot access the send tap of a playback that has been cleaned up");
    }
    // Built on the first send only: a voice with no sends carries no send node.
    // (A never-connected node disconnected at cleanup broke the node backend's
    // offline render: src/reflections.offline.test.ts.)
    this._sendNode ??= this.context.createGain();
    if (!this._sendFeedActive) {
      this._sendFeedActive = true;
      this.wireSendFeed();
    }
    return this._sendNode;
  }

  /**
   * @internal The direct path after the panner (no reflection images): what
   * the voice's own direct sound sounds like, and the send source of a voice
   * that is not HRTF-panned.
   */
  get _directOutput(): AudioNode {
    if (!this._directTap) {
      throw new Error("Cannot access the direct output of a playback that has been cleaned up");
    }
    return this._directTap;
  }

  override get threeDOptions(): ThreeDOptions {
    return super.threeDOptions;
  }

  override set threeDOptions(options: ThreeDOptions | Partial<HrtfPannerOptions>) {
    super.threeDOptions = options;
    this.wireSendFeed();
  }

  /**
   * Feeds `_sendTap`. A PannerNode with the HRTF panning model sends
   * the signal that enters it (after effects, volume, fades and band gains),
   * delayed by the panner's latency so the room sound keeps its time relative
   * to the panned direct sound, and shaped per octave band by the mean HRTF
   * energy per ear over all directions. A room's reverberant level follows the
   * power the source radiates, not where the listener's head points; feeding
   * the HRTF output instead made a source to the side 3 dB quieter in the room
   * than the same source in front. Every other panner (stereo, or a PannerNode
   * with equal-power panning) sends its panned direct path as before.
   */
  private wireSendFeed(): void {
    const sendNode = this._sendNode;
    const panner = this.panner;
    if (!this._sendFeedActive || !sendNode || !panner || !this._directTap) return;
    const hrtf = this.panType === "HRTF" && (panner as PannerNode).panningModel === "HRTF";
    const source = hrtf ? this._pannerFeed : this._directTap;
    if (hrtf && !this._hrtfFeed) {
      if (!this.context.createDelay) throw new Error("HRTF room sends require an audio context with createDelay()");
      const delay = this.context.createDelay(1);
      delay.delayTime.value = hrtfPannerLatency(this.context.sampleRate);
      const bands = new BandGainStage(this.context, sendNode);
      bands.setGains(HRTF_DIFFUSE_FIELD_BAND_GAINS, 0);
      delay.connect(bands.input);
      this._hrtfFeed = { delay, bands };
    } else if (!hrtf && this._hrtfFeed) {
      this.destroyHrtfFeed();
    }
    if (source === this._sendSource) return;
    this.disconnectSendSource();
    if (!source) return;
    source.connect(hrtf ? this._hrtfFeed!.delay : sendNode);
    this._sendSource = source;
  }

  private disconnectSendSource(): void {
    const previous = this._sendSource;
    if (!previous) return;
    const target = previous === this._directTap ? this._sendNode : this._hrtfFeed?.delay;
    if (target) {
      try {
        previous.disconnect(target);
      } catch {
        // The edge is already gone when the feed it led to was destroyed.
      }
    }
    this._sendSource = undefined;
  }

  private destroyHrtfFeed(): void {
    if (!this._hrtfFeed) return;
    this.disconnectSendSource();
    this._hrtfFeed.delay.disconnect();
    this._hrtfFeed.bands.destroy();
    this._hrtfFeed = undefined;
  }

  private setupSourceNode(source: SourceNode) {
    if ("mediaElement" in source && source.mediaElement) {
      source.mediaElement.onended = this.loopEnded;
    } else if ("onended" in source) {
      source.onended = () => {
        if (this.source === source) this.loopEnded();
      };
    } else {
      throw new Error("Unsupported source type");
    }
  }

  /** The last requested linear octave-band gains (see OCTAVE_BAND_CENTERS), initially all 1. */
  get bandGains(): readonly number[] {
    return this._bandGains;
  }

  /**
   * Renders per-band attenuation for this voice (for example air absorption over
   * the path, or transmission through an obstacle) independently of volume,
   * fades, and positioning. The caller owns geometry, materials, and policy.
   *
   * `gains` holds one linear gain in [0, 1] per octave band of
   * OCTAVE_BAND_CENTERS (125 Hz to 16 kHz). A broadband gain carries the common
   * level and a cascade of a low shelf, six peaking filters and a high shelf
   * shapes the rest, designed per call so the response at every band center is
   * within 1 dB of the target wherever the target is above -30 dB; bands at or
   * below -30 dB render at or below -30 dB. Below 125 Hz and above 16 kHz the
   * response follows the end shelves rather than returning to unity. Bands
   * whose filter frequency is at or above 0.45 times the sample rate are left
   * flat (the 16 kHz band below a 17.8 kHz sample rate, for example).
   *
   * The stage sits after user effects and before the panner. Nodes are
   * allocated on the first call with any gain other than 1 and reused,
   * including after a return to all ones, which is transparent.
   * @param gains - Eight linear band gains in [0, 1].
   * @param durationMs - Linear transition duration in milliseconds, default 50; 0 applies immediately.
   * @throws {RangeError} For a wrong length, a gain outside [0, 1], or a negative/non-finite duration.
   * @throws {Error} If this playback has been cleaned up.
   */
  setBandGains(gains: readonly number[], durationMs = 50): void {
    this.assertNotCleanedUp();
    const validated = validateBandGains(gains, "setBandGains");
    validateDuration(durationMs, "Band-gain");
    const previousTail = this._bandStage?.tail;
    if (!this._bandStage) {
      if (validated.every((gain) => gain === 1)) {
        this._bandGains = validated;
        return;
      }
      this._bandStage = new BandGainStage(this.context);
    }
    this._bandStage.setGains(validated, durationMs);
    // Both the direct path and the pre-panner HRTF send follow the new tail.
    if (previousTail !== this._bandStage.tail) this.setEffectChainEndpoints(this.source!, this.panner!);
    this._bandGains = validated;
  }

  /** The last requested early-reflection images, initially none. */
  get reflections(): ReadonlyArray<ReflectionImage> {
    return this._reflections?.images ?? [];
  }

  /**
   * Adds early reflections: mirrored copies of this voice heard from other
   * positions. Each image taps the voice after its effect chain and before its
   * band stage and panner, then passes a delay, a band cascade (the same design
   * as {@link setBandGains}, with `gain` as an extra broadband factor) and its
   * own panner, and joins the voice's output, so volume and fades apply to it.
   * Aux sends carry the voice's direct path only: images are heard dry at the
   * output and never reach a send. The image panner only pans: it applies no distance attenuation (the caller's
   * `gain` carries it). Image panners use the voice panner's panning model when
   * the voice is HRTF-panned and equal-power panning otherwise, chosen when the
   * stage is built.
   *
   * An update with the same image count ramps delays, positions and gains in
   * place over `durationMs`; a different count rebuilds the images at their new
   * values immediately; an empty array removes the stage.
   * @param images - Image positions (listener frame), delays in seconds after the direct signal (0..1), linear gains and eight band gains each.
   * @param durationMs - Linear transition duration in milliseconds, default 50; 0 applies immediately.
   * @throws {RangeError} For invalid image fields or a negative/non-finite duration.
   * @throws {Error} If this playback has been cleaned up or the context cannot create delay nodes.
   */
  setReflections(images: ReadonlyArray<ReflectionImage>, durationMs = 50): void {
    this.assertNotCleanedUp();
    const validated = validateReflectionImages(images);
    validateDuration(durationMs, "Reflection");
    if (validated.length === 0) {
      if (!this._reflections) return;
      const reflections = this._reflections;
      this._reflections = undefined;
      this.setEffectChainEndpoints(this.source!, this.panner!);
      reflections.destroy();
      return;
    }
    if (!this._reflections) {
      const panningModel = this.panType === "HRTF" ? this.threeDOptions.panningModel : "equalpower";
      this._reflections = new Reflections(this.context, this._output!, panningModel);
      this.setEffectChainEndpoints(this.source!, this.panner!);
    }
    this._reflections.setImages(validated, durationMs);
  }

  /**
   * Wires effects -> volume -> [reflection fan-out] -> [band stage] -> `output`
   * (the panner). Volume sits ahead of the fan-out so it applies to the direct
   * path and every image while the direct path stays separable for sends; the
   * band stage, delays and panners are linear, so the order does not change
   * the steady-state sound.
   */
  protected override setEffectChainEndpoints(input: AudioNode, output: AudioNode): void {
    let next = output;
    const volume = this.gainNode!;
    // The node whose output enters the panner: the direct path before panning.
    let pannerFeed: AudioNode = volume;
    if (this._bandStage) {
      this._bandStage.setOutput(output);
      next = this._bandStage.input;
      pannerFeed = this._bandStage.tail;
    }
    if (this._reflections) {
      this._reflections.setDirect(next);
      if (!this._bandStage) pannerFeed = this._reflections.input;
      next = this._reflections.input;
    }
    if (this._volumeTarget !== next) {
      if (this._volumeTarget) volume.disconnect(this._volumeTarget);
      volume.connect(next);
      this._volumeTarget = next;
    }
    this._pannerFeed = pannerFeed;
    super.setEffectChainEndpoints(this._mediaPreparationGate ?? input, this._endGain ?? volume);
    this.wireSendFeed();
  }

  /**
   * Gets the duration of the audio in seconds.
   * @returns {number} The duration of the audio or NaN if the duration is unknown.
   * @throws {Error} Throws an error if the sound has been cleaned up.
   */

  get duration() {
    if (this.origin.region) {
      return this.origin.region.duration;
    }
    if (!this.source) {
      throw new Error("Cannot get duration of a sound that has been cleaned up");
    }
    if ("mediaElement" in this.source && this.source.mediaElement) {
      return this.source.mediaElement.duration;
    }
    if (!this.buffer) {
      return NaN;
    }
    return this.buffer.duration || NaN;
  }

  /**
   * Gets the current playback rate of the audio.
   */

  get playbackRate() {
    return this._playbackRate;
  }

  /** Whether this live voice can enforce native buffer clip boundaries. HTML media cannot. */
  get supportsClipLoop(): boolean {
    return !!this.source && "buffer" in this.source && !!this.buffer;
  }

  /**
   * Configure a hard clip end and native loop points, in Sound-relative seconds.
   * Configure while idle or paused. loop(0) ends at R; loop("infinite") wraps R to L.
   * Numeric repeats and per-loop fades are unsupported with explicit bounds.
   */
  setLoopRegion(startSeconds: number, endSeconds: number): void {
    this.assertNotCleanedUp();
    if (!this.supportsClipLoop) throw new DOMException("Clip bounds require a decoded buffer", "NotSupportedError");
    if (this._state === "playing") throw new Error("Pause playback before configuring clip bounds");
    if (
      !this.buffer ||
      !Number.isFinite(startSeconds) ||
      !Number.isFinite(endSeconds) ||
      startSeconds < 0 ||
      endSeconds > this.duration ||
      (endSeconds - startSeconds) * this.buffer.sampleRate +
        Number.EPSILON *
          Math.max(1, Math.abs(startSeconds * this.buffer.sampleRate), Math.abs(endSeconds * this.buffer.sampleRate)) *
          4 <
        1 ||
      Math.round(endSeconds * this.buffer.sampleRate) <= Math.round(startSeconds * this.buffer.sampleRate)
    ) {
      throw new RangeError("Clip bounds must span at least one sample within the Sound duration");
    }
    if (this._offset >= endSeconds) throw new RangeError("The current offset must precede the clip end");
    if (this.loopCount !== 0 && this.loopCount !== "infinite")
      throw new Error("Clip bounds support only zero or infinite loop count");
    if (this._fadeInConfig?.perLoop) throw new Error("Per-loop fades are not supported with clip bounds");
    this._clipRegion = { start: startSeconds, end: endSeconds };
    this.configureBufferLoopSource();
  }

  /**
   * Set the end and the loop start of a media-element voice, in seconds. Each pass
   * ends at `endSeconds`: a finite `loop()` count then repeats from `startSeconds` or
   * ends the voice as its natural end would ("ended", then stopped), and "infinite"
   * repeats forever. The first pass starts wherever the voice is started or sought to.
   * The end follows the element's cursor, so a stream that starts late or stalls still
   * plays through to it; it is a timer, not sample accurate, and a repeat is an
   * audible seek. Use `setLoopRegion` for decoded buffers.
   */
  setMediaRegion(startSeconds: number, endSeconds: number): void {
    this.assertNotCleanedUp();
    if (!("mediaElement" in this.source!))
      throw new DOMException("Media regions require a media element", "NotSupportedError");
    if (
      !Number.isFinite(startSeconds) ||
      !Number.isFinite(endSeconds) ||
      startSeconds < 0 ||
      endSeconds <= startSeconds
    )
      throw new RangeError("Media region must be finite and end after its start");
    this._mediaRegion = { start: startSeconds, end: endSeconds };
    // A native loop would wrap at the end of the file, to its beginning.
    this.source.mediaElement.loop = false;
    if (this.isPlaying) this.followMediaEnd();
  }

  /**
   * End this started buffer activation at an absolute AudioContext time.
   * A deadline before a future onset prevents all onset audio. Past deadlines stop now.
   * Rate changes do not move this render-clock deadline. A later call replaces it;
   * pause, seek, source recreation, stop and cleanup revoke it. Downstream effect tails remain.
   * Legacy numeric repeats and ended-time fade-outs cannot share this per-source deadline.
   */
  scheduleStop(atAudioSeconds: number): void {
    this.assertNotCleanedUp();
    if (!this.supportsClipLoop || !this.source || !("stop" in this.source))
      throw new DOMException("Scheduled ends require a decoded buffer", "NotSupportedError");
    if (!Number.isFinite(atAudioSeconds) || atAudioSeconds < 0)
      throw new RangeError("End time must be finite and non-negative");
    if (this._state !== "playing") throw new Error("Start the buffer before scheduling its end");
    if (this.loopCount !== 0 && this.loopCount !== "infinite")
      throw new Error("Scheduled ends do not support legacy numeric repeats");
    if (this._fadeOutConfig) throw new Error("An absolute end cannot use an ended-time fade-out");
    const at = Math.max(this.context.currentTime, atAudioSeconds);
    this.source.stop(at);
    this._scheduledStop = { source: this.source, at };
  }

  /** @internal Preflight Sound broadcasts and play options before any mutation. */
  _validateLoopCount(loopCount: LoopCount): void {
    if (this._clipRegion && loopCount !== 0 && loopCount !== "infinite")
      throw new Error("Clip bounds support only zero or infinite loop count");
    if (this._scheduledStop && loopCount !== 0 && loopCount !== "infinite")
      throw new Error("Scheduled ends do not support legacy numeric repeats");
  }

  get volume(): number {
    return super.volume;
  }

  set volume(volume: number) {
    super.volume = volume;
    this.emit("volumeChange", volume);
  }

  /**
   * Sets the playback rate immediately; equivalent to `setPlaybackRate(rate, 0)`.
   * @throws {Error} If the rate is not greater than 0.
   */
  set playbackRate(rate: number) {
    this.setPlaybackRate(rate, 0);
  }

  /**
   * Changes the playback rate, ramping a decoded-buffer source's rate linearly
   * from its current value over `durationMs`. Media-element sources cannot ramp
   * and take the rate at once. The source position stays exact through a ramp:
   * {@link currentTime}, pause and loop bookkeeping integrate the rate over time.
   * {@link playbackRate} reports the requested (target) rate.
   * @param rate - Target rate, greater than 0.
   * @param durationMs - Linear ramp duration in milliseconds, default 0 (immediate).
   * @throws {Error} If the rate is not greater than 0.
   * @throws {RangeError} For a negative or non-finite duration.
   */
  setPlaybackRate(rate: number, durationMs = 0): void {
    if (!(rate > 0) || !Number.isFinite(rate)) {
      throw new Error("Playback rate must be greater than 0");
    }
    validateDuration(durationMs, "Playback-rate");
    const now = this.context.currentTime;
    const isMedia = !!this.source && "mediaElement" in this.source;
    if (this._state === "playing" && !isMedia) {
      // Commit the position reached so far, then integrate from now.
      this._offset = this.regionRelativeOffset(this._offset + this.elapsedSourceTime(now));
      if (now >= this._startTime) {
        this._startTime = now;
      }
    }
    const duration = isMedia ? 0 : durationMs / 1000;
    this._rateRamp = { start: now, end: now + duration, from: duration > 0 ? this.rateAt(now) : rate, to: rate };
    this._playbackRate = rate;
    this.applyRateToSource();
    if (this.isPlaying) this.scheduleEndFade();
  }

  /** Rate on the render clock at time `t` under the current ramp. */
  private rateAt(t: number): number {
    const { start, end, from, to } = this._rateRamp;
    if (t >= end) return to;
    if (t <= start) return from;
    return from + ((to - from) * (t - start)) / (end - start);
  }

  /** Source seconds advanced from `_startTime` to render time `t`: the integral of the rate. */
  private elapsedSourceTime(t: number): number {
    const begin = this._startTime;
    if (t <= begin) return 0;
    const { start, end } = this._rateRamp;
    // The rate is linear between consecutive points, so each piece is a trapezoid.
    const points = [begin, Math.min(Math.max(start, begin), t), Math.min(Math.max(end, begin), t), t];
    let elapsed = 0;
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i];
      const b = points[i + 1];
      if (b > a) elapsed += ((this.rateAt(a) + this.rateAt(b)) / 2) * (b - a);
    }
    return elapsed;
  }

  /** Apply the current rate (and any remaining ramp) to the live source. */
  private applyRateToSource(): void {
    if (!this.source) return;
    if ("playbackRate" in this.source) {
      const param = this.source.playbackRate;
      const now = this.context.currentTime;
      const { end, to } = this._rateRamp;
      if (end > now) {
        param.cancelScheduledValues(now);
        param.setValueAtTime(this.rateAt(now), now);
        param.linearRampToValueAtTime(to, end);
        noteAutomation(this.context, end);
        this._rateParamRamped = param;
      } else {
        // Only a param this playback ramped carries events that must be cleared.
        if (this._rateParamRamped === param) param.cancelScheduledValues(now);
        this._rateParamRamped = undefined;
        param.value = to;
      }
    }
    if ("mediaElement" in this.source && this.source.mediaElement) {
      this.source.mediaElement.playbackRate = this._playbackRate;
    }
  }

  /**
   * Handles the loop event when the audio ends.
   * This method is bound to the 'onended' event of the audio source.
   * It manages looping logic and restarts playback if necessary.
   */
  loopEnded = (): void => {
    if (!this.source || this._state !== "playing") {
      return;
    }
    if (this._scheduledStop?.source === this.source) {
      const source = this.source;
      this._scheduledStop = undefined;
      if ("onended" in source) source.onended = null;
      try {
        this.emit("ended", undefined);
      } finally {
        if (this.source === source && this._state === "playing") this.stop();
        if (this.source === source && this.state === "stopped") this.removeFromOrigin();
      }
      return;
    }

    // For media-element sources, a previous play() may still have a pending
    // settlement promise -- the deferred state transition races with the
    // seek+play we are about to perform. Defer the loop work until the
    // pending play resolves so source mutations don't interleave.
    if ("mediaElement" in this.source && this._mediaPlayPromise) {
      void this._mediaPlayPromise.then(() => this._runLoopEnded());
      return;
    }

    this._runLoopEnded();
  };

  private _runLoopEnded(): void {
    if (!this.source || this._state !== "playing") {
      return;
    }

    const source = this.source;
    this.currentLoop++;

    if (this.loopCount !== "infinite" && this.currentLoop > this.loopCount) {
      // Final iteration. A configured fade-out has already run, into this end.
      this.emit("ended", undefined);
      if (this.source !== source || this._state !== "playing") return;
      this.stop();
      if (this.source === source && this.state === "stopped") this.removeFromOrigin();
    } else {
      this._loopEndCallback?.();
      if (this.source !== source || this._state !== "playing") return;
      this.seek(this._mediaRegion?.start ?? 0); // Resets offset and handles play/pause state internally.
      // seek() calls pause() then play() when wasPlaying is true,
      // so play() handles both media-element and buffer sources correctly.
      if (this._state !== "playing" && this.source && !("mediaElement" in this.source)) {
        // For AudioBufferSourceNode only: if seek() didn't restart playback
        // (e.g., state wasn't Playing before seek), start it now.
        this.play();
      }

      // Re-trigger fade-in if perLoop config is set
      if (this._fadeInConfig?.perLoop && this.gainNode) {
        this.gainNode.gain.setValueAtTime(0.0001, this.gainNode.context.currentTime);
        this.fadeTo(this._fadeInConfig.targetVolume, this._fadeInConfig.duration, this._fadeInConfig.type);
      }
    }
  }

  /**
   * Starts playing the audio.
   * @returns {[this]} Returns the instance of the Playback class for chaining.
   * @throws {Error} Throws an error if the sound has been cleaned up.
   */

  play(options?: PlayOptions): [this] {
    if (!this.source) {
      throw new Error("Cannot play a sound that has been cleaned up");
    }

    validatePlayOptions(options, this.panType, "mediaElement" in this.source ? "media" : "buffer");
    if (options?.loopCount !== undefined) this._validateLoopCount(options.loopCount);
    if (this._clipRegion && options?.fadeInPerLoop)
      throw new Error("Per-loop fades are not supported with clip bounds");
    if (this._scheduledStop && options?.fadeOut !== undefined)
      throw new Error("An absolute end cannot use an ended-time fade-out");

    if (this._state === "playing") {
      return [this];
    }

    // Wake an idle-suspended context before any source starts. A buffer source
    // started now waits on the frozen clock; a media element waits for the wake.
    const wake = this.noteActivity();
    this._cancelPrepareSeek?.();
    this._scheduledStop = undefined;

    applyPlayOptions(this, this.context, options);
    if (options?.playbackRate !== undefined) this.playbackRate = options.playbackRate;
    if (options?.loopCount !== undefined) this.loop(options.loopCount);
    if (options?.fadeIn !== undefined) {
      void this.fadeIn(options.fadeIn, options.fadeType, { perLoop: options.fadeInPerLoop, startTime: options.at });
    }
    if (options?.fadeOut !== undefined) this.configureFadeOut(options.fadeOut, options.fadeType);

    const isResume = this._state === "paused";
    if (this._state === "stopped") this.currentLoop = 0;
    const originGeneration = this.origin._playbackGeneration;

    try {
      let mediaPlayPromise: Promise<void> | undefined;

      if ("mediaElement" in this.source && this.source.mediaElement) {
        if (this._fadeOutConfig?.duration) this.ensureEndGain();
        if (this.source.mediaElement.currentTime !== this._offset) {
          this.source.mediaElement.currentTime = this._offset;
        }
        this._cancelMediaStart?.();
        mediaPlayPromise = this.startMediaElement(this.source.mediaElement, wake);
      } else if ("start" in this.source) {
        this.recreateSource();
        if (!this.startBufferSource(options?.at ?? 0)) {
          return [this];
        }
      }

      if (mediaPlayPromise) {
        // A network load can outlast the idle period. Keep the graph awake
        // without reporting a play event before the browser accepts the start.
        this.origin.cacophony?._setVoiceActive(this, true);
        // For media-element sources, defer state and events until browser accepts playback
        // Stash the pending promise so loopEnded (and any future caller that
        // needs to sequence after the deferred state transition) can await it
        // rather than racing source-state mutations against it.
        const tracked = mediaPlayPromise
          .then(
            () => {
              if (this._mediaPlayPromise !== tracked || !this.source) return;
              if (this.origin._playbackGeneration !== originGeneration) {
                if ("mediaElement" in this.source) this.source.mediaElement.pause();
                return;
              }
              this._startTime = this.context.currentTime;
              this.emitPlayStarted(isResume);
            },
            (error: Error) => {
              if (this._mediaPlayPromise !== tracked || this.origin._playbackGeneration !== originGeneration) return;
              void this.emitAsync("error", {
                error,
                errorType: "source",
                timestamp: Date.now(),
                recoverable: true,
              });
            },
          )
          .finally(() => {
            if (this._mediaPlayPromise === tracked) {
              this._mediaPlayPromise = undefined;
              if (!this.isPlaying) this.origin.cacophony?._setVoiceActive(this, false);
            }
          });
        this._mediaPlayPromise = tracked;
      } else {
        // For buffer sources, state transition is immediate (start() is synchronous)
        this._startTime = Math.max(options?.at ?? this.context.currentTime, this.context.currentTime);
        this.scheduleEndFade();
        this.emitPlayStarted(isResume);
      }

      return [this];
    } catch (error) {
      this.emitAsync("error", {
        error: error as Error,
        errorType: "source",
        timestamp: Date.now(),
        recoverable: true,
      });
      throw error;
    }
  }

  /**
   * Start a media element, after an idle wake when one is in flight so the
   * element's first samples are not rendered into a suspended graph. A pause or
   * stop during the wake cancels the start.
   */
  private startMediaElement(element: HTMLMediaElement, wake: Promise<void> | undefined): Promise<void> {
    const engine = this.origin.cacophony;
    if (!engine || (!wake && !engine._mediaStartBlocked)) return element.play();
    const generation = this.origin._playbackGeneration;
    return new Promise<void>((resolve, reject) => {
      let unsubscribe: (() => void) | undefined;
      const cancel = () => {
        unsubscribe?.();
        this._cancelMediaStart = undefined;
        resolve();
      };
      this._cancelMediaStart = cancel;
      const start = () => {
        if (this._cancelMediaStart !== cancel) return;
        if (generation !== this.origin._playbackGeneration) return cancel();
        if (engine._mediaStartBlocked) {
          unsubscribe ??= engine.on("resume", start);
          return;
        }
        unsubscribe?.();
        this._cancelMediaStart = undefined;
        try {
          resolve(element.play());
        } catch (error) {
          reject(error);
        }
      };
      if (wake) void wake.then(start, reject);
      else start();
    });
  }

  protected override emitPlayStarted(isResume: boolean): void {
    this._mediaPreparationGate?.gain.setValueAtTime(1, this.context.currentTime);
    // A stopped voice may have been reaped by Sound.preplay() or natural end.
    // Restore ownership only after its source has successfully started.
    if (this._state === "stopped" && !this.origin.playbacks.includes(this)) {
      this.origin._readmitPlayback(this);
    }
    super.emitPlayStarted(isResume);
    this.followMediaEnd();
  }

  pause(): void {
    if (!this.source || (this._state !== "playing" && !this._mediaPlayPromise)) {
      return;
    }

    this._cancelMediaStart?.();
    // A play listener can pause synchronously before the settled play promise's
    // finally runs. That bookkeeping must not block preparing this paused voice.
    this._mediaPlayPromise = undefined;
    this._scheduledStop = undefined;
    this.clearMediaEnd();

    if ("mediaElement" in this.source && this.source.mediaElement) {
      this._mediaPreparationGate?.gain.setValueAtTime(0, this.context.currentTime);
      this.source.mediaElement.pause();
      // The context keeps advancing through network stalls and native loops.
      // Resume from the element's real position, never an elapsed-time guess.
      this._offset = this.source.mediaElement.currentTime;
    } else {
      const elapsed = this.elapsedSourceTime(this.context.currentTime);
      this._offset = this.regionRelativeOffset(this._offset + elapsed);
      if ("stop" in this.source) {
        // Buffer sources cannot be restarted; play() creates a new one.
        this.source.stop();
      }
    }

    this.emitPaused();
  }

  stop(): void {
    if (!this.source) {
      throw new Error("Cannot stop a sound that has been cleaned up");
    }
    this._cancelPrepareSeek?.();
    this._scheduledStop = undefined;
    this._mediaPreparationGate?.gain.setValueAtTime(0, this.context.currentTime);
    const pendingMediaPlay = this._mediaPlayPromise !== undefined;
    this._cancelMediaStart?.();
    this._mediaPlayPromise = undefined;
    this.clearMediaEnd();
    if (!pendingMediaPlay && (this._state === "stopped" || this._state === "unplayed")) {
      return;
    }

    this.cancelFade();

    if ("stop" in this.source && this._state === "playing") {
      this.source.stop();
    }
    if ("mediaElement" in this.source && this.source.mediaElement) {
      this.source.mediaElement.pause();
      this.source.mediaElement.currentTime = 0;
    }

    this._offset = 0;
    this._startTime = 0;
    this.emitStopped();
  }

  /**
   * Fades in from silence to the current volume.
   * Optionally stores config to re-trigger the fade on each loop iteration.
   * @param {number} duration - The fade duration in milliseconds.
   * @param {FadeType} type - The fade curve type. Defaults to "linear".
   * @param {object} options - Optional. Set perLoop: true to re-trigger fadeIn on each loop.
   * @returns {Promise<void>} Resolves when the fade completes.
   */
  fadeIn(duration: number, type?: FadeType, options?: { perLoop?: boolean; startTime?: number }): Promise<void> {
    if (options?.perLoop && this._clipRegion) throw new Error("Per-loop fades are not supported with clip bounds");
    if (options?.perLoop) {
      this._fadeInConfig = {
        duration,
        type: type ?? "linear",
        perLoop: true,
        targetVolume: this.gainNode!.gain.value,
      };
    }
    return super.fadeIn(duration, type, { startTime: options?.startTime });
  }

  /**
   * Configures a fade-out into the end of the last loop iteration, finishing at the final sample.
   * On a media element the fade follows the element's cursor to its duration, or to the end set
   * by `setMediaRegion`; a live stream of unknown length has no end to fade into.
   * @param {number} duration - The fade-out duration in milliseconds.
   * @param {FadeType} type - The fade curve type. Defaults to "linear".
   */
  configureFadeOut(duration: number, type?: FadeType): void {
    if (this._scheduledStop) throw new Error("An absolute end cannot use an ended-time fade-out");
    this.resetMediaFade();
    this._fadeOutConfig = { duration, type: type ?? "linear" };
    if (this.isPlaying) this.scheduleEndFade();
  }

  /** Invert the same piecewise-linear rate integral used for currentTime. */
  private bufferEndTime(): number {
    const distance = Math.max(0, (this._clipRegion?.end ?? this.duration) - this._offset);
    const start = this._startTime;
    const { end, to } = this._rateRamp;
    if (end <= start) return start + distance / to;
    const duringRamp = this.elapsedSourceTime(end);
    if (distance >= duringRamp) return end + (distance - duringRamp) / to;
    const initial = this.rateAt(start);
    const slope = (to - initial) / (end - start);
    // Rationalizing the positive root avoids division by zero at constant rate.
    return start + (2 * distance) / (initial + Math.sqrt(Math.max(0, initial * initial + 2 * slope * distance)));
  }

  private scheduleEndFade(): void {
    if (this.source && "mediaElement" in this.source) {
      this.followMediaEnd();
      return;
    }
    const config = this._fadeOutConfig;
    if (!config || !this.buffer || !this.source || !this.gainNode || !this.panner) return;
    const final = this.loopCount !== "infinite" && this.currentLoop >= this.loopCount;
    if (!this._endGain) {
      if (!final || !config.duration) return;
      this.ensureEndGain();
    }
    const gain = this._endGain!.gain;
    const now = this.context.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(1, now);
    if (!final || !config.duration) return;
    const end = this.bufferEndTime();
    if (end <= now) return;
    gain.setValueAtTime(1, Math.max(now, this._startTime, end - config.duration / 1000));
    if (config.type === "exponential") gain.exponentialRampToValueAtTime(0.0001, end);
    else gain.linearRampToValueAtTime(0, end);
  }

  private ensureEndGain(): void {
    if (this._endGain) return;
    this._endGain = this.context.createGain();
    this._endGain.connect(this.gainNode!);
    this.setEffectChainEndpoints(this.source!, this.panner!);
  }

  /**
   * Fade a media element into its end and enforce its region. An element's cursor can
   * start late, stall and drift from the render clock, so this looks again at intervals
   * and corrects the scheduled fade only when the two disagree.
   */
  private followMediaEnd(): void {
    clearTimeout(this._mediaEndTimer);
    this._mediaEndTimer = undefined;
    if (!this.isPlaying || !this.source || !("mediaElement" in this.source)) return;
    const region = this._mediaRegion;
    const config = this._fadeOutConfig;
    const fade =
      config?.duration && this.loopCount !== "infinite" && this.currentLoop >= this.loopCount ? config : undefined;
    if (!fade) this.resetMediaFade();
    if (!region && !fade) return;
    const { currentTime, duration } = this.source.mediaElement;
    // An unknown duration is NaN before metadata and infinite for a live stream.
    const end = Math.min(region?.end ?? Infinity, Number.isNaN(duration) ? Infinity : duration);
    if (end === Infinity) {
      this.resetMediaFade();
      if (Number.isNaN(duration)) this.checkMediaEndIn(MEDIA_END_CHECK_SECONDS);
      return;
    }
    const left = Math.max(0, end - currentTime) / this._playbackRate;
    const fadeSeconds = fade ? fade.duration / 1000 : 0;
    const untilFade = left - fadeSeconds;
    if (!fade || untilFade > MEDIA_FADE_LOOKAHEAD_SECONDS) {
      this.resetMediaFade();
      const wait = fade ? untilFade - MEDIA_FADE_LOOKAHEAD_SECONDS : left;
      this.checkMediaEndIn(wait);
      return;
    }
    this.scheduleMediaFade(fade.type, fadeSeconds, left);
    this.checkMediaEndIn(Math.min(left, MEDIA_END_CHECK_SECONDS));
  }

  private checkMediaEndIn(seconds: number): void {
    // Longer delays overflow setTimeout; an early look only schedules the next one.
    // A stalled or coarsely reported cursor may still be just short of the end.
    const delay = Math.max(10, Math.min(seconds * 1000, 2_147_483_647));
    this._mediaEndTimer = setTimeout(() => {
      // Only the timer may finish a region. Changes made by an end listener
      // must not synchronously finish the same pass again.
      if (this._mediaRegion && this.currentTime >= this._mediaRegion.end) this.loopEnded();
      else this.followMediaEnd();
    }, delay);
  }

  private scheduleMediaFade(type: FadeType, fadeSeconds: number, left: number): void {
    const now = this.context.currentTime;
    const end = now + left;
    if (this._mediaFadeEnd !== undefined && Math.abs(end - this._mediaFadeEnd) <= MEDIA_FADE_DRIFT_SECONDS) return;
    this.ensureEndGain();
    this._mediaFadeEnd = end;
    const gain = this._endGain!.gain;
    const remaining = Math.min(1, left / fadeSeconds);
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(type === "exponential" ? 0.0001 ** (1 - remaining) : remaining, now);
    if (left > fadeSeconds) gain.setValueAtTime(1, end - fadeSeconds);
    if (type === "exponential") gain.exponentialRampToValueAtTime(0.0001, end);
    else gain.linearRampToValueAtTime(0, end);
    noteAutomation(this.context, end);
  }

  /** Back to full level: the end moved away, or another pass or activation follows. */
  private resetMediaFade(): void {
    if (this._mediaFadeEnd === undefined) return;
    this._mediaFadeEnd = undefined;
    const now = this.context.currentTime;
    this._endGain?.gain.cancelScheduledValues(now);
    this._endGain?.gain.setValueAtTime(1, now);
  }

  /** Stop following the cursor. A later start schedules the fade afresh from where it resumes. */
  private clearMediaEnd(): void {
    clearTimeout(this._mediaEndTimer);
    this._mediaEndTimer = undefined;
    this.resetMediaFade();
  }

  override _scheduleOfflineFadeStop(duration: number): boolean {
    const source = this.source;
    if (!this.isPlaying || !this.context.startRendering || !source || !("stop" in source)) return false;
    const at = Math.min(this._scheduledStop?.at ?? Infinity, this.context.currentTime + duration / 1000);
    source.stop(at);
    this._scheduledStop = { source, at };
    return true;
  }

  /**
   * Fades out then stops the playback.
   * @param {number} duration - The fade-out duration in milliseconds.
   * @param {FadeType} type - The fade curve type. Defaults to "linear".
   * @returns {Promise<void>} Resolves after stopping, or after scheduling the fade and stop offline.
   */
  stopWithFade(duration: number, type?: FadeType): Promise<void> {
    const generation = this._startGeneration;
    // Guard the chained stop: if an external stop()/cleanup() runs between
    // the fade resolving and this .then, the chained stop() would otherwise
    // throw against torn-down state ("Cannot stop a sound that has been
    // cleaned up"). cancelFade() inside stop()/cleanup() resolves the fade
    // promise synchronously, so this .then will still fire -- the guard
    // makes it a no-op when the playback is already stopped or cleaned up.
    const fade = this.fadeOut(duration, type);
    if (this._startGeneration === generation && this._scheduleOfflineFadeStop(duration)) return fade;
    return fade.then(() => {
      if (this._startGeneration === generation && this._state !== "stopped" && this.source) {
        this.stop();
      }
    });
  }

  /**
   * Silently prepares an idle or paused voice at a finite offset in seconds.
   * Buffers resolve immediately. Media elements wait for metadata, a seekable
   * range containing the target, and completed seeking with current audio data.
   * No play(), context resume, or autoplay primer is performed. State is retained.
   * A later preparation, play, seek, stop, or cleanup rejects pending work with
   * AbortError. Cancellation does not roll back a browser seek already requested.
   * Live/unknown-duration media rejects with NotSupportedError; readiness timeout
   * rejects with TimeoutError. Browser media seeking is not sample accurate.
   */
  async prepareSeek(time: number, options: PrepareSeekOptions = {}): Promise<void> {
    this.assertNotCleanedUp();
    if (!Number.isFinite(time) || time < 0) throw new RangeError("Seek time must be finite and non-negative");
    const timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new RangeError("Seek timeout must be positive and at most 2147483647 milliseconds");
    }
    if (options.signal?.aborted) throw new DOMException("Seek preparation aborted", "AbortError");
    if (this._state === "playing" || this._mediaPlayPromise) {
      throw new Error("Pause playback before preparing a seek");
    }
    this._cancelPrepareSeek?.();
    const source = this.source!;
    if (!("mediaElement" in source)) {
      if (this._clipRegion && time >= this._clipRegion.end) throw new RangeError("Seek time must precede the clip end");
      if (!Number.isFinite(this.duration) || time > this.duration) throw new RangeError("Seek time exceeds duration");
      this._offset = time;
      this.emit("seek", time);
      return;
    }
    const media = source.mediaElement;
    if (!media.paused) throw new Error("Pause playback before preparing a seek");
    if (!this._mediaPreparationGate) {
      const gate = this.context.createGain();
      gate.gain.value = 0;
      this._mediaPreparationGate = gate;
      this.setEffectChainEndpoints(source, this.panner!);
      source.connect(gate);
    }
    this._mediaPreparationGate.gain.setValueAtTime(0, this.context.currentTime);
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      let requested = false;
      let awaitingSeeked = false;
      const events = [
        "loadedmetadata",
        "durationchange",
        "progress",
        "loadeddata",
        "canplay",
        "seeked",
        "error",
        "emptied",
        "play",
      ];
      const settle = (error?: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        for (const event of events) media.removeEventListener(event, inspect);
        options.signal?.removeEventListener("abort", cancel);
        if (this._cancelPrepareSeek === cancel) this._cancelPrepareSeek = undefined;
        if (error !== undefined) reject(error);
        else {
          this._offset = time;
          resolve();
        }
      };
      const cancel = () => settle(new DOMException("Seek preparation aborted", "AbortError"));
      const inspect = (event?: Event) => {
        if (finished) return;
        try {
          if (media.error || event?.type === "error") {
            settle(new Error(media.error?.message || "Media failed during seek preparation"));
            return;
          }
          // preplay() can queue emptied while assigning the initial resource.
          // Once a seek is requested, a resource reset invalidates that request.
          if ((event?.type === "emptied" && requested) || event?.type === "play") {
            cancel();
            return;
          }
          if (media.readyState < 1) return;
          if (!Number.isFinite(media.duration)) {
            settle(new DOMException("Seek preparation requires finite-duration media", "NotSupportedError"));
            return;
          }
          if (time > media.duration) {
            settle(new RangeError("Seek time exceeds duration"));
            return;
          }
          if (!requested) {
            let inRange = false;
            for (let i = 0; i < media.seekable.length; i++) {
              if (time >= media.seekable.start(i) && time <= media.seekable.end(i)) inRange = true;
            }
            if (!inRange) return;
            requested = true;
            awaitingSeeked = media.seeking || media.currentTime !== time;
            if (media.currentTime !== time) media.currentTime = time;
          } else if (event?.type === "seeked") awaitingSeeked = false;
          if (
            !awaitingSeeked &&
            !media.seeking &&
            media.readyState >= 2 &&
            Math.abs(media.currentTime - time) < 0.001
          ) {
            settle();
          }
        } catch (error) {
          settle(error);
        }
      };
      const timer = setTimeout(() => settle(new DOMException("Seek preparation timed out", "TimeoutError")), timeoutMs);
      this._cancelPrepareSeek = cancel;
      for (const event of events) media.addEventListener(event, inspect);
      options.signal?.addEventListener("abort", cancel, { once: true });
      inspect();
    });
    // Notify outside the readiness listener's error boundary: observer errors
    // reject this async call instead of being swallowed after it has settled.
    this.emit("seek", time);
  }

  seek(time: number): void {
    if (!this.source || !this.gainNode || !this.panner) {
      throw new Error("Cannot seek a sound that has been cleaned up");
    }
    if (!Number.isFinite(time) || time < 0 || (this.origin.region !== undefined && time > this.duration)) {
      throw new Error("Invalid time value for seek");
    }
    if (this._clipRegion && time >= this._clipRegion.end) throw new RangeError("Seek time must precede the clip end");

    this._cancelPrepareSeek?.();

    if (
      this.origin.soundType === "streaming" &&
      "mediaElement" in this.source &&
      (this.source.mediaElement.seekable?.length ?? 0) === 0
    ) {
      if (this.source.mediaElement.duration === Number.POSITIVE_INFINITY) {
        throw new Error("Live media-element streams do not expose a seekable range");
      }
      throw new Error("Media-element stream does not currently expose a seekable range");
    }

    const wasPlaying = this._state === "playing";
    if (wasPlaying) {
      this.pause();
    }

    this._offset = time;

    if ("mediaElement" in this.source && this.source.mediaElement) {
      this.source.mediaElement.currentTime = time;
    }
    // For non-media elements, play() will handle recreating the source if needed.

    if (wasPlaying) {
      this.play();
    }
    this.emit("seek", time);
  }

  /**
   * Current source position in seconds. Playing HTML media reports its observed
   * cursor, including buffering stalls and native loop wraps. Buffer playback
   * follows the render clock; idle and paused voices retain their committed offset.
   */
  get currentTime(): number {
    if (this._state === "playing") {
      if (this.source && "mediaElement" in this.source) return this.source.mediaElement.currentTime;
      const elapsed = this.elapsedSourceTime(this.context.currentTime);
      const time = this._offset + elapsed;
      return this.regionRelativeOffset(time);
    } else {
      return this._offset;
    }
  }

  private removeFromOrigin(): void {
    this.origin._releasePlayback(this);
  }

  private recreateSource() {
    if (!this.buffer || !this.panner || !this.context || !this.gainNode) {
      throw new Error("Cannot recreate source of a sound that has been cleaned up");
    }
    try {
      if (this.source) {
        // It's crucial to nullify onended of the old source if it's an AudioBufferSourceNode (or similar non-restartable source),
        // as its onended event could otherwise interfere with the new source created for seek/resume.
        // MediaElementAudioSourceNode is handled differently as its underlying element can be paused/played.
        if (!("mediaElement" in this.source) && "onended" in this.source) {
          this.source.onended = null;
        }
        this.source.disconnect();
      }
      const previous = this.source;
      this.source = this.context.createBufferSource();
      if (previous) this.origin._replaceHeldSource(previous, this.source);
      this._scheduledStop = undefined;
      this.source.buffer = this.buffer;
      this.setEffectChainEndpoints(this.source, this.panner);
      this.setupSourceNode(this.source);
      this.applyRateToSource();
      this.configureBufferLoopSource();
    } catch (error) {
      this.emitAsync("error", {
        error: error as Error,
        errorType: "source",
        timestamp: Date.now(),
        recoverable: false,
      });
      throw error;
    }
  }

  /**
   * Sets whether the audio source should loop.
   * @throws {Error} Throws an error if the sound has been cleaned up.
   */
  set sourceLoop(loop: boolean) {
    if (!this.source) {
      throw new Error("Cannot set loop on a sound that has been cleaned up");
    }
    if ("loop" in this.source) {
      this.source.loop = loop;
    }
    if ("mediaElement" in this.source && this.source.mediaElement) {
      this.source.mediaElement.loop = loop;
    }
  }

  /**
   * Cleans up resources used by the Playback instance.
   * This method should be called when the audio is no longer needed to free up resources.
   */

  cleanup(): void {
    this._scheduledStop = undefined;
    this.clearMediaEnd();
    this._cancelMediaStart?.();
    this._cancelPrepareSeek?.();
    this._mediaPreparationGate?.gain.setValueAtTime(0, this.context.currentTime);
    this._mediaPlayPromise = undefined;
    if (!this.source) {
      return; // Already cleaned up
    }
    this.removeFromOrigin();
    if ("mediaElement" in this.source && this.source.mediaElement) {
      const mediaElement = this.source.mediaElement;
      mediaElement.pause();
      try {
        mediaElement.currentTime = 0;
      } catch {
        // Live media without a seekable range can reject currentTime writes.
      }
      mediaElement.loop = false;
      mediaElement.onended = null;
      mediaElement.src = "";
      mediaElement.load();
    } else if ("onended" in this.source) {
      this.source.onended = null;
      // Disconnecting alone leaves a started source running, including native loops.
      // Scheduled starts also have playing state; unplayed/paused/stopped sources do not need stop().
      if ("stop" in this.source && this._state === "playing") {
        this.source.stop();
      }
    }
    this._offset = 0;
    this._startTime = 0;
    this.markStopped();
    this.currentLoop = 0;
    this.source.disconnect();
    this.source = undefined;
    super.cleanup();
    this._mediaPreparationGate?.disconnect();
    this._mediaPreparationGate = undefined;
    this._endGain?.disconnect();
    this._endGain = undefined;
    this._bandStage?.destroy();
    this._bandStage = undefined;
    this._reflections?.destroy();
    this._reflections = undefined;
    this._volumeTarget = undefined;
    this.destroyHrtfFeed();
    this._directTap?.disconnect();
    this._directTap = undefined;
    this._sendNode?.disconnect();
    this._sendNode = undefined;
    this._sendSource = undefined;
    this._pannerFeed = undefined;
    this._output?.disconnect();
    this._output = undefined;
  }

  private assertNotCleanedUp(): void {
    if (!this.source || !this.gainNode || !this.panner) {
      throw new Error("Cannot perform operation on a sound that has been cleaned up");
    }
  }

  addFilter(filter: BiquadFilterNode): void {
    this.assertNotCleanedUp();
    super.addFilter(filter);
  }

  removeFilter(filter: BiquadFilterNode): void {
    this.assertNotCleanedUp();
    super.removeFilter(filter);
  }

  /**
   * Sets or gets the loop count for the audio.
   * @param {LoopCount} loopCount - The number of times the audio should loop. 'infinite' for endless looping.
   * @returns {LoopCount} The loop count if no parameter is provided.
   * @throws {Error} Throws an error if the sound has been cleaned up or if the source type is unsupported.
   */

  loop(loopCount?: LoopCount): LoopCount {
    if (!this.source) {
      throw new Error("Cannot loop a sound that has been cleaned up");
    }
    if (loopCount !== undefined) {
      this._validateLoopCount(loopCount);
      const previousLoopCount = this.loopCount;
      const nextLoopCount = loopCount === "infinite" ? "infinite" : Math.max(0, loopCount);
      const changesInfiniteMode = (previousLoopCount === "infinite") !== (nextLoopCount === "infinite");
      if (
        changesInfiniteMode &&
        (this.origin.region || this._clipRegion) &&
        this._state === "playing" &&
        "loop" in this.source &&
        "stop" in this.source
      ) {
        const restartAt = Math.max(this._startTime, this.context.currentTime);
        const elapsed = this.elapsedSourceTime(this.context.currentTime);
        this._offset = this.regionRelativeOffset(
          this.regionRelativeOffset(this._offset + elapsed, previousLoopCount),
          nextLoopCount,
        );
        if ("onended" in this.source) {
          this.source.onended = null;
        }
        this.source.stop();
        this._scheduledStop = undefined;
        this.loopCount = nextLoopCount;
        this.currentLoop = 0;
        this._startTime = restartAt;
        this.recreateSource();
        this.startBufferSource(restartAt);
        this.scheduleEndFade();
        return this.loopCount;
      }
      if (changesInfiniteMode && this._state === "playing" && "buffer" in this.source) {
        // Whole-buffer mode changes keep their native source and its deadline.
        // Commit the cursor under the old mode before changing how it folds.
        const elapsed = this.elapsedSourceTime(this.context.currentTime);
        this._offset = this.regionRelativeOffset(this._offset + elapsed, previousLoopCount);
        this._startTime = Math.max(this._startTime, this.context.currentTime);
      }
      this.loopCount = nextLoopCount;
      this.currentLoop = 0;
    }
    if ("mediaElement" in this.source && this.source.mediaElement) {
      const mediaElement = this.source.mediaElement;
      mediaElement.loop = this.loopCount === "infinite" && !this._mediaRegion;
      if (loopCount !== undefined && this.isPlaying) this.followMediaEnd();
    } else if ("loop" in this.source) {
      this.configureBufferLoopSource();
      if (this.isPlaying) this.scheduleEndFade();
    } else {
      throw new Error("Unsupported source type");
    }
    return this.loopCount;
  }

  /** Copy loop flags and atlas bounds to the current buffer source without changing loop progress. */
  private configureBufferLoopSource(): void {
    if (!this.source || !("loop" in this.source)) return;
    this.source.loop = this.loopCount === "infinite";
    if (this.source.buffer) {
      this.source.loopEnd = this._clipRegion
        ? (this.origin.region?.start ?? 0) + this._clipRegion.end
        : this.origin.region
          ? this.origin.region.start + this.origin.region.duration
          : this.source.buffer.duration;
      this.source.loopStart = (this.origin.region?.start ?? 0) + (this._clipRegion?.start ?? 0);
    }
  }

  /** Clamp finite regions and wrap infinite regions while keeping offsets region-relative. */
  private regionRelativeOffset(offset: number, loopCount: LoopCount = this.loopCount): number {
    if (this._clipRegion) {
      const { start, end } = this._clipRegion;
      return loopCount === "infinite" && offset >= end
        ? start + ((offset - start) % (end - start))
        : Math.min(end, offset);
    }
    const region = this.origin.region;
    if (!region) {
      if (loopCount === "infinite" && this.buffer && this.buffer.duration > 0) return offset % this.buffer.duration;
      return offset;
    }
    return loopCount === "infinite" ? offset % region.duration : Math.min(region.duration, offset);
  }

  /** Start a buffer source, translating the region-relative offset once. */
  private startBufferSource(when: number): boolean {
    if (!this.source || !("start" in this.source)) {
      return false;
    }
    const region = this.origin.region;
    if (this._clipRegion) {
      if (this._offset >= this._clipRegion.end) return false;
      const absoluteOffset = (region?.start ?? 0) + this._offset;
      if (this.loopCount === "infinite") this.source.start(when, absoluteOffset);
      else this.source.start(when, absoluteOffset, this._clipRegion.end - this._offset);
      return true;
    }
    if (!region) {
      this.source.start(when, this._offset);
      return true;
    }
    if (this._offset === region.duration) {
      return false;
    }
    const absoluteOffset = region.start + this._offset;
    if (this.loopCount === "infinite") {
      this.source.start(when, absoluteOffset);
    } else {
      this.source.start(when, absoluteOffset, region.duration - this._offset);
    }
    return true;
  }

  /**
   * Sets the pitch-shift factor for this playback, resurrecting the dormant
   * phase-vocoder worklet (Jean Laroche & Mark Dolson, "New Phase-Vocoder
   * Techniques for Pitch-Shifting, Harmonizing and Other Exotic Effects",
   * 1999 IEEE WASPAA — peak-based pitch shift with Identity Phase-Locking).
   *
   * On first use (factor !== 1) the phase-vocoder AudioWorkletNode is built and
   * added as an ordinary entry at the tail of the pre-panner effect chain:
   * source → [filters] → phase vocoder → gainNode → panner → output. The factor is
   * forwarded to the node's `pitchFactor` AudioParam (1 = no shift, 2 = +1
   * octave, 0.5 = -1 octave).
   *
   * @param factor Pitch multiplier (> 0).
   * @throws {Error} if the playback has been cleaned up or factor <= 0.
   */
  async setPitchShift(factor: number): Promise<void> {
    this.assertNotCleanedUp();
    if (!Number.isFinite(factor) || factor <= 0) {
      throw new Error("Pitch-shift factor must be greater than 0");
    }
    this._pitchFactor = factor;
    const effectChain = this._effectChain;
    if (!effectChain) {
      throw new Error("Cannot pitch-shift a playback before its effect chain is initialized");
    }
    let pitchShiftNode = effectChain.nodes.find((node) => {
      const parameters = (node as AudioWorkletNode).parameters;
      return parameters && typeof parameters.get === "function" && parameters.get("pitchFactor") !== undefined;
    }) as AudioWorkletNode | undefined;

    // factor === 1 is the documented "no shift" contract and MUST be a genuine
    // passthrough. The peak/region phase-vocoder pipeline does NOT guarantee
    // identity for peakless / edge-bin / broadband content (it zero-fills and
    // only repopulates detected peak regions), so we cannot leave the node in
    // the chain at factor 1. Remove its ordinary chain entry so the signal
    // bypasses the worklet entirely (source → [filters] → panner). A later
    // non-unity factor rebuilds a fresh node.
    if (factor === 1) {
      if (pitchShiftNode) {
        effectChain.remove(pitchShiftNode);
      }
      return;
    }

    if (!pitchShiftNode) {
      const cacophony = this.origin.cacophony;
      if (!cacophony) {
        throw new Error("Cannot pitch-shift a playback whose Sound has no Cacophony instance");
      }
      pitchShiftNode = await cacophony.buildWorkletEffect(WORKLETS.phaseVocoder, {}, this.context);
      effectChain.add(pitchShiftNode);
    }

    const pitchParam = pitchShiftNode.parameters?.get("pitchFactor");
    if (pitchParam) {
      pitchParam.value = factor;
    }
  }

  /**
   * The current pitch-shift factor (1 = no shift). See {@link setPitchShift}.
   */
  get pitchShift(): number {
    return this._pitchFactor;
  }

  /**
   * Gets the output node of this playback's audio graph: the full voice, the
   * direct path summed with any early-reflection images, after volume and fades.
   * This is the final node in the internal chain before connection to destination.
   * Use this to manually wire the playback into custom audio graphs.
   *
   * @returns {GainNode} The unity gain node that serves as the output of this playback.
   * @throws {Error} Throws an error if the playback has been cleaned up.
   *
   * @example
   * // Manual routing through custom effects
   * const playback = sound.play()[0];
   * playback.disconnect(); // Disconnect from default destination
   * playback.connect(reverbNode).connect(context.destination);
   */
  get outputNode(): GainNode {
    if (!this._output) {
      throw new Error("Cannot access output node of a playback that has been cleaned up");
    }
    return this._output;
  }

  /**
   * Connects this playback's output to an AudioNode or AudioParam.
   * Follows the Web Audio API connection pattern.
   *
   * @returns {AudioNode} The destination node (for chaining).
   * @throws {Error} Throws an error if the playback has been cleaned up.
   *
   * @example
   * // Chain multiple effects
   * playback.connect(delay).connect(reverb).connect(context.destination);
   */
  connect(destination: AudioNode | AudioParam): AudioNode {
    return this.outputNode.connect(destination as any);
  }

  /**
   * Disconnects this playback's output from a specific destination or from all destinations.
   *
   * @param {AudioNode | AudioParam} [destination] - Optional specific destination to disconnect from.
   *                                                   If omitted, disconnects from all destinations.
   * @throws {Error} Throws an error if the playback has been cleaned up.
   *
   * @example
   * // Disconnect from all
   * playback.disconnect();
   *
   * @example
   * // Disconnect from specific node
   * playback.disconnect(reverbNode);
   */
  disconnect(destination?: AudioNode | AudioParam): void {
    if (destination) {
      this.outputNode.disconnect(destination as any);
    } else {
      this.outputNode.disconnect();
    }
  }

  /**
   * Creates a clone of the current Playback instance with optional overrides for certain properties.
   * This method allows for the creation of a new Playback instance that shares the same audio context
   * and source node but can have different settings such as loop count or pan type.
   * The clone is connected to the origin Sound's primary route and registered with the Sound.
   * @throws {Error} Throws an error if the sound has been cleaned up.
   */

  clone(overrides: Partial<PlaybackCloneOverrides> = {}): Playback {
    if (!this.source || !this.gainNode || !this.context) {
      throw new Error("Cannot clone a sound that has been cleaned up");
    }
    if (this._scheduledStop) throw new Error("Cannot clone a playback with an armed absolute end");
    this._validateLoopCount(overrides.loopCount ?? this.loopCount);
    validateSpatialSmoothingTau(overrides.spatialSmoothingTau ?? this.spatialSmoothingTau);
    const panType = overrides.panType ?? this.panType;
    validateSpatialOptions(overrides, panType);
    // we'll need to create a new gain node
    const gainNode = this.context.createGain();
    // clone the source node
    let source: SourceNode;
    if ("buffer" in this.source && this.source.buffer) {
      source = this.context.createBufferSource();
      source.buffer = this.source.buffer;
    } else if ("mediaElement" in this.source && this.source.mediaElement) {
      if (!this.context.createMediaElementSource) {
        throw new Error("Media element sources are not supported on this audio context.");
      }
      // The Web Audio spec forbids creating a second MediaElementAudioSourceNode
      // from the same HTMLMediaElement -- the second call throws
      // InvalidStateError. Clone the underlying element first so the new
      // playback owns an independent element that hasn't been bound yet.
      const originalElement = this.source.mediaElement;
      const clonedElement = originalElement.cloneNode(true) as HTMLMediaElement;
      source = this.context.createMediaElementSource(clonedElement);
    } else {
      throw new Error("Unsupported source type");
    }
    const loopCount = overrides.loopCount !== undefined ? overrides.loopCount : this.loopCount;
    const clone = new Playback(this.origin, source, gainNode);

    // Copy all relevant properties
    clone.loopCount = loopCount;
    clone._clipRegion = this._clipRegion && { ...this._clipRegion };
    clone._mediaRegion = this._mediaRegion && { ...this._mediaRegion };
    clone.currentLoop = this.currentLoop;
    clone.setPanType(panType, this.context);
    clone.spatialSmoothingTau = overrides.spatialSmoothingTau ?? this.spatialSmoothingTau;
    if (panType === "HRTF") {
      if (this.panType === "HRTF") clone.threeDOptions = this.threeDOptions;
      if (overrides.threeDOptions !== undefined) clone.threeDOptions = overrides.threeDOptions;
      if (overrides.position !== undefined) clone.position = overrides.position;
    } else {
      clone.stereoPan = overrides.stereoPan ?? this.stereoPan ?? 0;
    }
    clone.volume = this.volume;
    clone.playbackRate = this._playbackRate;
    clone._offset = this._clipRegion && this._state === "playing" ? this.currentTime : this._offset;
    clone.setBandGains(this._bandGains, 0);
    if (this._reflections) clone.setReflections(this._reflections.images, 0);
    if (this._fadeInConfig) {
      clone._fadeInConfig = { ...this._fadeInConfig };
    }
    if (this._fadeOutConfig) {
      clone._fadeOutConfig = { ...this._fadeOutConfig };
    }
    if (this._state === "paused") {
      clone.markPaused();
    } else if (this._state === "stopped") {
      clone.markStopped();
    }

    // Deep clone filters
    this._filters.forEach((filter) => {
      const clonedFilter = this.context.createBiquadFilter();
      clonedFilter.type = filter.type;
      clonedFilter.frequency.value = filter.frequency.value;
      clonedFilter.Q.value = filter.Q.value;
      clonedFilter.gain.value = filter.gain.value;
      clone.addFilter(clonedFilter as unknown as BiquadFilterNode);
    });

    if (this._pitchFactor !== 1) {
      void clone.setPitchShift(this._pitchFactor).catch(() => {
        /* worklet unavailable on this context — clone proceeds unshifted */
      });
    }

    // Subscribe and route before play can synchronously notify observers.
    try {
      this.origin._readmitPlayback(clone);
      if (this._state === "playing") clone.play();
      return clone;
    } catch (error) {
      clone.cleanup();
      throw error;
    }
  }
}

/** How often to compare a media element's cursor with its scheduled end fade. */
const MEDIA_END_CHECK_SECONDS = 0.25;
/** Schedule a media end fade this far ahead, so a late timer cannot delay it. */
const MEDIA_FADE_LOOKAHEAD_SECONDS = 1;
/** Leave a scheduled media fade alone within this error: cursors are reported coarsely. */
const MEDIA_FADE_DRIFT_SECONDS = 0.1;

const UNITY_BAND_GAINS: readonly number[] = Object.freeze(new Array<number>(OCTAVE_BAND_COUNT).fill(1));

/**
 * Linear gain per octave band (OCTAVE_BAND_CENTERS) of an HRTF-panned voice's
 * room send: the square root of the mean energy per ear of Chromium's HRTF
 * panner over 256 near-uniform directions (a unit impulse at 1 m, 48 kHz, each
 * band an order-4 Butterworth octave, relative to a flat source). This is
 * what an ear hears of a diffuse field, so the reverb-to-direct ratio at the
 * ear, averaged over source directions, is the room's own ratio. Measured in
 * Chromium at 48 kHz. Chromium's HRTF gain rises with the context rate: at
 * 44.1 kHz its panned direct sound in front is about 0.8 dB quieter than at
 * 48 kHz while this send is not, so the reverb-to-direct ratio is about 0.8 dB
 * higher there.
 */
export const HRTF_DIFFUSE_FIELD_BAND_GAINS: readonly number[] = Object.freeze(
  [1.5881, 1.6078, 1.0494, 0.549, 0.424, 0.3686, 0.2915, 0.09754].map(Math.sqrt),
);

/**
 * Seconds by which Chromium's HRTF PannerNode delays its input's main peak:
 * half its FFT (512 frames at 44.1 and 48 kHz, scaled by powers of two with the
 * rate) plus the impulse responses' own onset of about 1 ms. Measured peaks:
 * 150, 301, 305 and 603 frames at 22.05, 44.1, 48 and 96 kHz; this gives 150,
 * 300, 304 and 608.
 */
export function hrtfPannerLatency(sampleRate: number): number {
  const fftSize = 2 * 2 ** Math.floor(Math.log2((256 * sampleRate) / 44100));
  return (fftSize / 2 + Math.round(0.001 * sampleRate)) / sampleRate;
}

function validateDuration(durationMs: number, label: string): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    throw new RangeError(`${label} duration must be finite and non-negative`);
  }
}
