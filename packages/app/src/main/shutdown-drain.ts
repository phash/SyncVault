// ---------------------------------------------------------------------------
// SyncVault — the one shutdown drain (APP-4) + idle wait (APP-22)
// ---------------------------------------------------------------------------
// Electron fires `before-quit` for a normal quit, but NOT when Windows ends
// the session (shutdown, restart, log-off): the process just receives
// WM_QUERYENDSESSION / WM_ENDSESSION, surfaced as the BrowserWindow events
// `query-session-end` / `session-end`. Before APP-4 only `before-quit` ran the
// drain, so on a Windows shutdown the SystemShutdown jobs never ran and live
// syncs were killed mid-file. Both paths now share one idempotent drain.
// ---------------------------------------------------------------------------

import type { BrowserWindow } from 'electron';

/** What the drain needs from the embedded service — narrow for testability. */
export interface DrainableServer {
  syncEngine: {
    runShutdownJobsWithDeadline: (deadlineMs: number) => Promise<void>;
    stop: () => void;
    /**
     * Review 2026-11-12 #18: resolves once the runs `stop()` aborted have let
     * go (or at the deadline, false). Optional so a stale service copy still
     * drains the old way.
     */
    drain?: (deadlineMs: number) => Promise<boolean>;
  };
  close: () => Promise<void>;
}

export interface ShutdownDrainDeps {
  /** Sync teardown that should happen first (WS client, tray). */
  teardown: () => void;
  /** The live embedded server, or null in dev / e2e / after a failed start. */
  getServer: () => DrainableServer | null;
  /** Overall budget; Windows force-kills after ~20 s. */
  deadlineMs?: number;
  /** Budget reserved for `close()` at the end. */
  closeTimeoutMs?: number;
  /**
   * Review 2026-11-12 #192: work that needs the open database after the
   * engine stopped — the pre-update snapshot of an update install. Bounded
   * by `beforeCloseTimeoutMs`; a failure never stops the quit.
   */
  beforeClose?: () => Promise<void>;
  beforeCloseTimeoutMs?: number;
  /** Budget for the aborted runs to let go (#18), taken from `deadlineMs`. */
  drainTimeoutMs?: number;
}

export const DEFAULT_DRAIN_DEADLINE_MS = 15_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
// Small: the whole drain must stay inside the ~20 s Windows grants at log-off.
const DEFAULT_BEFORE_CLOSE_TIMEOUT_MS = 3_000;
// A file already in flight lands within a moment of the abort; its undo or
// ledger row needs the database that close() shuts (#18).
const DEFAULT_RUN_DRAIN_TIMEOUT_MS = 2_000;

/** Resolves when `work` settles or after `ms`, whichever is first; never rejects. */
async function bounded(work: () => Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Build the drain. The returned function runs the sequence once and hands
 * every later caller the same promise:
 *   1. teardown (sync)
 *   2. runShutdownJobsWithDeadline — while scheduler + watchers still live
 *   3. syncEngine.stop() — aborts remaining runs at the next file boundary
 *   4. syncEngine.drain() — the aborted runs let go while the DB is open (#18)
 *   5. close() with a hard timeout
 * Every step is best-effort: a failure never blocks the steps after it.
 */
export function createShutdownDrain(deps: ShutdownDrainDeps): () => Promise<void> {
  const deadlineMs = deps.deadlineMs ?? DEFAULT_DRAIN_DEADLINE_MS;
  const closeTimeoutMs = deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const drainTimeoutMs = deps.drainTimeoutMs ?? DEFAULT_RUN_DRAIN_TIMEOUT_MS;
  let running: Promise<void> | null = null;

  const run = async (): Promise<void> => {
    try {
      deps.teardown();
    } catch {
      /* best-effort */
    }

    const server = deps.getServer();
    if (!server) return;

    try {
      await server.syncEngine.runShutdownJobsWithDeadline(
        deadlineMs - closeTimeoutMs - drainTimeoutMs,
      );
    } catch {
      /* best-effort — continue closing even if shutdown jobs throw */
    }

    try {
      server.syncEngine.stop();
    } catch {
      /* best-effort */
    }

    const drainRuns = server.syncEngine.drain?.bind(server.syncEngine);
    if (drainRuns !== undefined) {
      await bounded(async () => {
        await drainRuns(drainTimeoutMs);
      }, drainTimeoutMs);
    }

    if (deps.beforeClose) {
      const beforeClose = deps.beforeClose;
      await bounded(
        () => beforeClose(),
        deps.beforeCloseTimeoutMs ?? DEFAULT_BEFORE_CLOSE_TIMEOUT_MS,
      );
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        server.close(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, closeTimeoutMs);
        }),
      ]);
    } catch {
      /* best-effort */
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return () => {
    running ??= run();
    return running;
  };
}

/**
 * Poll `getRunningIds` until it is empty or `deadlineMs` passed.
 * Resolves `true` when idle, `false` when still busy at the deadline.
 */
export function waitForIdle(
  getRunningIds: () => readonly string[],
  deadlineMs: number,
  pollMs = 250,
): Promise<boolean> {
  if (getRunningIds().length === 0) return Promise.resolve(true);
  const until = Date.now() + deadlineMs;
  return new Promise((resolve) => {
    const tick = (): void => {
      if (getRunningIds().length === 0) {
        resolve(true);
        return;
      }
      if (Date.now() >= until) {
        resolve(false);
        return;
      }
      setTimeout(tick, pollMs);
    };
    setTimeout(tick, pollMs);
  });
}

/**
 * Thrown by the config restore when syncs are still running at the deadline
 * (APP-22): swapping the DB under a live run would corrupt its bookkeeping.
 * `backup:restore` maps it to `{ success:false, code:'jobs-running', count }`.
 */
export class JobsRunningError extends Error {
  readonly code = 'jobs-running' as const;

  constructor(
    readonly count: number,
    message = `${count} job(s) still running`,
  ) {
    super(message);
    this.name = 'JobsRunningError';
  }
}

/** The BrowserWindow surface `attachSessionEndHandlers` needs. */
export type SessionEndWindow = Pick<BrowserWindow, 'on'>;

export interface SessionEndHooks {
  drain: () => Promise<void>;
  /** Called synchronously when the session end starts (set isQuitting …). */
  onStart: () => void;
  /** Called once the drain finished (quit the app). */
  onDrained: () => void;
}

/**
 * APP-4: run the shutdown drain on Windows shutdown / restart / log-off.
 *
 * `query-session-end`: `preventDefault()` delays the session end — Windows
 * shows SyncVault in its "apps are preventing shutdown" list — for exactly as
 * long as the drain runs; afterwards a repeated query is not blocked again.
 * `session-end`: the OS no longer waits; we still start the drain so as much
 * as possible of it completes before the process is killed.
 */
export function attachSessionEndHandlers(win: SessionEndWindow, hooks: SessionEndHooks): void {
  let started = false;
  let drained = false;

  const start = (): void => {
    if (started) return;
    started = true;
    hooks.onStart();
    void hooks.drain().then(
      () => {
        drained = true;
        hooks.onDrained();
      },
      () => {
        drained = true;
        hooks.onDrained();
      },
    );
  };

  win.on('query-session-end', (e) => {
    if (drained) return;
    e.preventDefault();
    start();
  });

  win.on('session-end', () => {
    start();
  });
}
