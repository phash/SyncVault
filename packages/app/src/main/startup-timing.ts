// ---------------------------------------------------------------------------
// SyncVault — startup diagnostics
// ---------------------------------------------------------------------------
// The embedded service runs in the Electron main process. Anything synchronous
// during its start (module evaluation under an on-access virus scanner,
// realpath on a sleeping network drive, SQLite) freezes every IPC call and
// makes the whole UI feel dead. These helpers write phase durations and
// main-thread stalls to app-*.log so a field report can be answered from the
// log instead of guessed at.
// ---------------------------------------------------------------------------

export interface StartupTimer {
  /** Close the current phase under `phase` and start the next one. */
  mark(phase: string): void;
  /** Phase durations in ms plus `totalMs`. */
  summary(): Record<string, number>;
}

export function createStartupTimer(now: () => number = () => performance.now()): StartupTimer {
  const start = now();
  let last = start;
  const phases: Record<string, number> = {};
  return {
    mark(phase: string): void {
      const t = now();
      phases[phase] = Math.round(t - last);
      last = t;
    },
    summary(): Record<string, number> {
      return { ...phases, totalMs: Math.round(last - start) };
    },
  };
}

export interface StallWatchOptions {
  now?: () => number;
  intervalMs?: number;
  /** Lateness of one tick that counts as a stall. */
  thresholdMs?: number;
  /** Stop watching after this long. */
  watchForMs?: number;
  /** `atMs` is the time since watching began. */
  onStall: (stall: { blockedMs: number; atMs: number }) => void;
  onDone?: (result: { worstBlockedMs: number; stalls: number }) => void;
}

/**
 * Detect main-thread blocks by measuring how late a repeating timer fires.
 * The timer is `unref`ed, so it never keeps the process alive.
 */
export function watchMainThreadStalls(options: StallWatchOptions): () => void {
  const now = options.now ?? ((): number => performance.now());
  const intervalMs = options.intervalMs ?? 250;
  const thresholdMs = options.thresholdMs ?? 1000;
  const watchForMs = options.watchForMs ?? 3 * 60 * 1000;
  const start = now();
  let expected = start + intervalMs;
  let worst = 0;
  let count = 0;

  const timer = setInterval(() => {
    const t = now();
    const late = t - expected;
    if (late >= thresholdMs) {
      count++;
      worst = Math.max(worst, late);
      options.onStall({ blockedMs: Math.round(late), atMs: Math.round(t - start) });
    }
    expected = t + intervalMs;
    if (t - start >= watchForMs) {
      clearInterval(timer);
      options.onDone?.({ worstBlockedMs: Math.round(worst), stalls: count });
    }
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
