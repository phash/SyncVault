/**
 * Leading + trailing throttle for a high-frequency value stream.
 *
 * Perf audit (2026-05) C1: the sync executor emits one `progress` event per
 * file (intentional — it also drives the per-file log buffer). Forwarding
 * every one of those to `job:progress` meant a 10k-file sync produced 10k
 * `JSON.stringify` + WebSocket broadcasts per connected client, saturating the
 * localhost socket and the event loop during exactly the operation users
 * watch. This coalesces the *outward* stream: the first value in a window is
 * emitted immediately (so the UI moves at once), intermediate values are
 * dropped, and the latest value is flushed when the window closes. A ~100 ms
 * window turns a 10k-event storm into a few dozen emits while keeping a
 * progress bar visually smooth (~10 fps is already well beyond what the UI
 * can paint).
 *
 * It is intentionally generic and side-effect-free apart from the injected
 * `sink`, so it can be unit-tested deterministically with fake timers.
 */
export class ProgressThrottle<T> {
  private pending: T | null = null;
  private hasPending = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly intervalMs: number,
    private readonly sink: (value: T) => void,
  ) {}

  /**
   * Offer a value to the stream. Emits immediately if no window is open
   * (leading edge); otherwise stores it as the pending trailing value,
   * overwriting any previous pending value.
   */
  push(value: T): void {
    if (this.timer === null) {
      this.sink(value);
      this.openWindow();
    } else {
      this.pending = value;
      this.hasPending = true;
    }
  }

  /**
   * Emit the pending value (if any) immediately and cancel the window. Use at
   * stream end so the final value (e.g. the 100 %-complete progress) always
   * lands, never lost to a dropped trailing edge.
   */
  flush(): void {
    if (this.hasPending) {
      const value = this.pending as T;
      this.clearPending();
      this.sink(value);
    }
    this.clearTimer();
  }

  /** Drop any pending value and cancel the window without emitting. */
  dispose(): void {
    this.clearPending();
    this.clearTimer();
  }

  private openWindow(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.hasPending) {
        const value = this.pending as T;
        this.clearPending();
        // Re-enter: with the timer cleared this emits `value` on the leading
        // edge and opens a fresh window, so a sustained stream keeps ticking
        // at the throttle interval.
        this.push(value);
      }
    }, this.intervalMs);
    // Never keep the process alive purely for a pending progress tick.
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  private clearPending(): void {
    this.pending = null;
    this.hasPending = false;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
