import type { BaseContext } from "./context";

/**
 * Idle suspension bookkeeping. `Cacophony` owns the context state machine
 * (user pause, idle suspend, wake); this module only decides when the graph
 * has been quiet for long enough.
 *
 * The graph is busy while any voice is playing, while any wake hold is held,
 * or until the end time of the latest scheduled automation (fades, ramps,
 * glides, smoothing). The idle period starts when the last of those ends.
 */

const automationListeners = new WeakMap<object, (endTime: number) => void>();

/** @internal Register the receiver of automation end times scheduled on `context`. */
export function listenForAutomation(context: BaseContext, listener: (endTime: number) => void): () => void {
  automationListeners.set(context, listener);
  return () => {
    if (automationListeners.get(context) === listener) automationListeners.delete(context);
  };
}

/**
 * @internal Report AudioParam automation on `context` that runs until `endTime`
 * (context seconds). A no-op unless an idle-suspending Cacophony owns the context.
 */
export function noteAutomation(context: object | undefined, endTime: number): void {
  if (context === undefined || !Number.isFinite(endTime)) return;
  automationListeners.get(context)?.(endTime);
}

/** @internal A `setTargetAtTime` glide is treated as done after this many time constants (99.3%). */
export const TARGET_SETTLE_TIME_CONSTANTS = 5;

export interface IdleTrackerOptions {
  context: BaseContext;
  /** Quiet time in milliseconds before `onIdle` runs. */
  idleMs: number;
  /** Called once the graph has been quiet for `idleMs`. */
  onIdle: () => void;
}

/** @internal */
export class IdleTracker {
  private readonly voices = new Set<object>();
  private readonly holds = new Map<symbol, string>();
  private busyUntil = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly options: IdleTrackerOptions) {}

  get holdReasons(): string[] {
    return [...this.holds.values()];
  }

  /** True while something is audible, held, or scheduled. */
  get busy(): boolean {
    return this.voices.size > 0 || this.holds.size > 0 || this.busyUntil > this.options.context.currentTime;
  }

  setVoiceActive(voice: object, active: boolean): void {
    if (active) {
      if (this.voices.has(voice)) return;
      this.voices.add(voice);
      this.clearTimer();
    } else if (this.voices.delete(voice)) {
      this.restart();
    }
  }

  hold(reason: string): () => void {
    const key = Symbol(reason);
    this.holds.set(key, reason);
    this.clearTimer();
    return () => {
      if (this.holds.delete(key)) this.restart();
    };
  }

  noteAutomation(endTime: number): void {
    if (endTime > this.busyUntil) this.busyUntil = endTime;
    this.restart();
  }

  /** Start the idle period again from now (or from the end of scheduled automation). */
  restart(): void {
    this.clearTimer();
    if (this.disposed || this.voices.size > 0 || this.holds.size > 0) return;
    const remaining = Math.max(0, this.busyUntil - this.options.context.currentTime) * 1000;
    this.timer = setTimeout(() => this.fire(), this.options.idleMs + remaining);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.voices.clear();
    this.holds.clear();
  }

  private fire(): void {
    this.timer = undefined;
    if (this.disposed) return;
    if (this.busy) {
      this.restart();
      return;
    }
    this.options.onIdle();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
