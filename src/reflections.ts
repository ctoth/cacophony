import { BandGainStage, TrackedRamps } from "./bandGainStage";
import { validateBandGains } from "./bandGains";
import type { Position } from "./cacophony";
import type { AudioNode, BaseContext, DelayNode, GainNode, PannerNode } from "./context";

/** Longest supported reflection delay in seconds (each image allocates a delay buffer this long). */
export const MAX_REFLECTION_DELAY = 1;

/** One mirrored copy of a voice: where it is heard from, how late, and how loud per band. */
export interface ReflectionImage {
  /** Apparent source position, in the same frame as the listener and the voice position. */
  readonly position: Position;
  /** Delay in seconds after the voice's direct signal, 0..{@link MAX_REFLECTION_DELAY}. */
  readonly delay: number;
  /** Linear broadband gain (carries distance loss; the image panner applies none), >= 0. */
  readonly gain: number;
  /** Eight linear octave-band gains in [0, 1] (see OCTAVE_BAND_CENTERS). */
  readonly bandGains: readonly number[];
}

/** @internal Validate and copy caller images. */
export function validateReflectionImages(images: ReadonlyArray<ReflectionImage>): ReadonlyArray<ReflectionImage> {
  if (!Array.isArray(images)) throw new TypeError("Reflection images must be an array");
  return Object.freeze(
    images.map((image, index) => {
      const label = `Reflection image ${index}`;
      const position = image?.position;
      if (!Array.isArray(position) || position.length !== 3 || !position.every((v) => Number.isFinite(v))) {
        throw new RangeError(`${label} position must be three finite numbers`);
      }
      if (!Number.isFinite(image.delay) || image.delay < 0 || image.delay > MAX_REFLECTION_DELAY) {
        throw new RangeError(`${label} delay must be finite and within [0, ${MAX_REFLECTION_DELAY}] seconds`);
      }
      if (!Number.isFinite(image.gain) || image.gain < 0) {
        throw new RangeError(`${label} gain must be finite and non-negative`);
      }
      return Object.freeze({
        position: Object.freeze([position[0], position[1], position[2]]) as Position,
        delay: image.delay,
        gain: image.gain,
        bandGains: validateBandGains(image.bandGains, label),
      });
    }),
  );
}

/** @internal One image path: delay -> band stage (level carries the image gain) -> panner. */
class ImagePath {
  private readonly delay: DelayNode;
  private readonly bands: BandGainStage;
  private readonly panner: PannerNode;
  private readonly ramps: TrackedRamps;

  constructor(context: BaseContext, input: AudioNode, output: AudioNode, panningModel: PanningModelType) {
    if (!context.createDelay) throw new Error("Early reflections require an audio context with createDelay()");
    this.delay = context.createDelay(MAX_REFLECTION_DELAY);
    this.panner = context.createPanner();
    this.panner.panningModel = panningModel;
    // Pan only: the linear distance model with rolloff 0 has unity gain at every distance.
    this.panner.distanceModel = "linear";
    this.panner.rolloffFactor = 0;
    this.bands = new BandGainStage(context, this.panner);
    input.connect(this.delay);
    this.delay.connect(this.bands.input);
    this.panner.connect(output);
    this.ramps = new TrackedRamps(
      context,
      [this.delay.delayTime, this.panner.positionX, this.panner.positionY, this.panner.positionZ],
      [0, 0, 0, 0],
    );
  }

  set(image: ReflectionImage, durationMs: number): void {
    this.ramps.rampTo([image.delay, ...image.position], durationMs);
    this.bands.setGains(image.bandGains, durationMs, image.gain);
  }

  destroy(input: AudioNode): void {
    this.ramps.cancel();
    input.disconnect(this.delay);
    this.delay.disconnect();
    this.bands.destroy();
    this.panner.disconnect();
  }
}

/**
 * @internal Playback-owned early-reflection stage. `input` receives the voice's
 * signal after its effect chain and volume; it feeds the direct path and every
 * image. Images join the voice's output node, past the direct-path tap that
 * aux sends use, so sends never carry them.
 */
export class Reflections {
  /** Fan-out point between the effect chain and the direct path. */
  readonly input: GainNode;
  private direct?: AudioNode;
  private paths: ImagePath[] = [];
  images: ReadonlyArray<ReflectionImage> = [];

  constructor(
    private readonly context: BaseContext,
    private readonly output: AudioNode,
    private readonly panningModel: PanningModelType,
  ) {
    this.input = context.createGain();
  }

  setDirect(direct: AudioNode): void {
    if (direct === this.direct) return;
    if (this.direct) this.input.disconnect(this.direct);
    this.direct = direct;
    this.input.connect(direct);
  }

  /** Same count: ramp in place. Different count: rebuild immediately at the new values. */
  setImages(images: ReadonlyArray<ReflectionImage>, durationMs: number): void {
    if (images.length !== this.paths.length) {
      for (const path of this.paths) path.destroy(this.input);
      this.paths = images.map(() => new ImagePath(this.context, this.input, this.output, this.panningModel));
      images.forEach((image, i) => this.paths[i].set(image, 0));
    } else {
      images.forEach((image, i) => this.paths[i].set(image, durationMs));
    }
    this.images = images;
  }

  destroy(): void {
    for (const path of this.paths) path.destroy(this.input);
    this.paths = [];
    this.input.disconnect();
  }
}
