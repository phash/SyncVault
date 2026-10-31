// SyncVault — transfer speed maths.
//
// Browser-safe: no `node:*` imports, because the renderer bundle imports it.
// Speed is display-only; nothing here may influence a run's outcome.

/** Rolling-window size for the live speed figure. 3 seconds: small enough to
 *  react to a slowdown, large enough to smooth out a single fast file. */
export const SPEED_WINDOW_MS = 3000;

interface Sample {
  readonly ts: number;
  readonly bytes: number;
}

/** Rolling-window throughput meter. */
export class SpeedMeter {
  private samples: Sample[] = [];

  constructor(private readonly windowMs: number = SPEED_WINDOW_MS) {}

  sample(bytesDone: number, now: number): void {
    this.samples.push({ ts: now, bytes: bytesDone });
  }

  /** Trims against `now`, not the last sample, so the figure decays to 0
   *  when no sample arrives. */
  bytesPerSecond(now: number): number {
    const cutoff = now - this.windowMs;
    while (this.samples.length > 0 && this.samples[0]!.ts < cutoff) {
      this.samples.shift();
    }
    if (this.samples.length < 2) return 0;
    const oldest = this.samples[0]!;
    const newest = this.samples[this.samples.length - 1]!;
    const dtMs = newest.ts - oldest.ts;
    const dBytes = newest.bytes - oldest.bytes;
    if (dtMs <= 0 || dBytes <= 0) return 0;
    return (dBytes * 1000) / dtMs;
  }

  reset(): void {
    this.samples = [];
  }
}

/**
 * Meter for sources that report in coarse steps (7-Zip prints whole percents).
 * Measures between the last two DIFFERENT byte values over at least
 * `SPEED_WINDOW_MS`. Holds its value while nothing changes (never decays) and
 * is 0 until two different values exist.
 */
export class CoarseSpeedMeter {
  private previous: Sample | null = null;
  private current: Sample | null = null;

  sample(bytesDone: number, now: number): void {
    if (this.current === null) {
      this.current = { ts: now, bytes: bytesDone };
      return;
    }
    if (bytesDone === this.current.bytes) return;
    this.previous = this.current;
    this.current = { ts: now, bytes: bytesDone };
  }

  bytesPerSecond(): number {
    if (this.previous === null || this.current === null) return 0;
    const dBytes = this.current.bytes - this.previous.bytes;
    if (dBytes <= 0) return 0;
    const span = Math.max(this.current.ts - this.previous.ts, SPEED_WINDOW_MS);
    return (dBytes * 1000) / span;
  }

  reset(): void {
    this.previous = null;
    this.current = null;
  }
}

/** Whole-phase average. `null` when the bytes are unknown or no time passed. */
export function averageBytesPerSecond(
  bytes: number | null,
  startedAt: number,
  endAt: number,
): number | null {
  const elapsed = endAt - startedAt;
  if (bytes === null || elapsed <= 0) return null;
  return (bytes * 1000) / elapsed;
}

export function formatPhaseSummary(
  bytes: number,
  durationMs: number,
): { bytes: number; durationMs: number; bytesPerSecond: number | null } {
  return { bytes, durationMs, bytesPerSecond: averageBytesPerSecond(bytes, 0, durationMs) };
}

export type TransferPhaseLabel = 'pack' | 'hash' | 'copy' | 'verify' | 'confirm' | 'files' | 'scan';

/** Phases whose progress is bytes actually moving, so a speed makes sense. */
export const BYTE_MOVING_PHASES: ReadonlySet<TransferPhaseLabel> = new Set<TransferPhaseLabel>([
  'pack',
  'copy',
  'verify',
  'files',
]);
