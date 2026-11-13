// ---------------------------------------------------------------------------
// useEventRefresh — reload a page's REST data after service events, coalesced
// ---------------------------------------------------------------------------
// Review 2026-11-12 #58: Dashboard, Jobs and Logs reloaded (four requests
// each) on EVERY event that makes the run list stale. A Sicherung's end alone
// sends two, a dozen short runs on one schedule a few dozen — the app's own
// 100/min bucket ran out, the last reloads got 429, and the page silently
// kept the state from before the runs ended.
//
// Now the events of one moment share one reload, at most one reload runs at a
// time (an event during it asks for exactly one more), and a failed reload is
// retried a few times so the final state always lands.
// ---------------------------------------------------------------------------

import { useEffect, useRef } from 'react';
import { useServiceEvents } from './useWebSocket.js';
import type { ServiceEvent } from './useWebSocket.js';

/**
 * Events after which a page's run list is stale. `job:error` was once
 * missing, so a failed run kept showing as running (APP-5). A Sicherung's
 * `runs` row is final at `workflow:finished` (0.10.4); `run:summary` comes
 * first and merges with it into one reload.
 */
export const RUN_LIST_REFRESH_EVENTS: ReadonlySet<ServiceEvent['type']> = new Set([
  'job:started',
  'job:finished',
  'job:error',
  'job:skipped',
  'job:paused',
  'job:resumed',
  'run:summary',
  // Review 2026-11-12 #12: the run row exists before the drive probe.
  'workflow:started',
  'workflow:finished',
  // Review 2026-11-12 #43: the snapshot the service sends on every connect
  // (and at engine start/stop). Whatever the page fetched before a gap is
  // stale — a run that ended meanwhile sent its end to nobody.
  'service:status',
]);

export function isRunListRefreshEvent(event: ServiceEvent): boolean {
  return RUN_LIST_REFRESH_EVENTS.has(event.type);
}

/** Run ids remembered by {@link useRunListRefresh}; the oldest go first. */
const MAX_SEEN_WORKFLOW_RUNS = 200;

export interface EventRefreshOptions {
  /** Wait after the first event, so the events of one moment share a reload. */
  delayMs?: number;
  /** Wait before retrying a failed reload. */
  retryMs?: number;
  /** Retries of one failed reload before giving up until the next event. */
  maxRetries?: number;
}

const DEFAULT_DELAY_MS = 250;
const DEFAULT_RETRY_MS = 5_000;
const DEFAULT_MAX_RETRIES = 3;

/**
 * @param load          the page's reload; resolves `false` (or rejects) when
 *                      it failed. The latest function is always used.
 * @param shouldRefresh whether an event makes the page's data stale
 */
export function useEventRefresh(
  load: () => Promise<boolean>,
  shouldRefresh: (event: ServiceEvent) => boolean,
  options: EventRefreshOptions = {},
): void {
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;

  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  const state = useRef({
    timer: null as ReturnType<typeof setTimeout> | null,
    inFlight: false,
    dirty: false,
    retries: 0,
    mounted: true,
  });
  const configRef = useRef({ delayMs, retryMs, maxRetries });
  useEffect(() => {
    configRef.current = { delayMs, retryMs, maxRetries };
  });

  const arm = useRef((waitMs: number): void => {
    const s = state.current;
    if (!s.mounted || s.timer !== null) return;
    s.timer = setTimeout(() => {
      s.timer = null;
      void run.current();
    }, waitMs);
  });

  const run = useRef(async (): Promise<void> => {
    const s = state.current;
    if (!s.mounted) return;
    if (s.inFlight) return; // the running load re-arms when it settles
    s.dirty = false;
    s.inFlight = true;
    let ok: boolean;
    try {
      ok = await loadRef.current();
    } catch {
      ok = false;
    }
    s.inFlight = false;
    if (!s.mounted) return;
    const { delayMs: delay, retryMs: retry, maxRetries: max } = configRef.current;
    if (s.dirty) {
      // A newer event asked for a reload while this one ran: it supersedes
      // any retry, and its own failure is retried in turn.
      if (ok) s.retries = 0;
      arm.current(delay);
      return;
    }
    if (ok) {
      s.retries = 0;
      return;
    }
    if (s.retries < max) {
      s.retries++;
      arm.current(retry);
    } else {
      s.retries = 0;
    }
  });

  useEffect(() => {
    const s = state.current;
    s.mounted = true;
    return (): void => {
      s.mounted = false;
      if (s.timer !== null) clearTimeout(s.timer);
      s.timer = null;
    };
  }, []);

  // useServiceEvents always calls the latest closure: `shouldRefresh` is current.
  useServiceEvents((event) => {
    if (!shouldRefresh(event)) return;
    const s = state.current;
    s.dirty = true;
    s.retries = 0;
    if (!s.inFlight) arm.current(configRef.current.delayMs);
  });
}

/**
 * The run-list refresh of Dashboard, Jobs and Logs: {@link RUN_LIST_REFRESH_EVENTS}
 * plus the FIRST `step:started` of each Sicherung run.
 *
 * Review 2026-11-12 #42: a Sicherung sends no `job:started` (0.10.4), so its
 * run row came into the list only when the run ended — the Dashboard kept
 * the previous run's dot and an enabled "Jetzt starten" for the whole run.
 * One reload per run, not per step.
 */
export function useRunListRefresh(
  load: () => Promise<boolean>,
  options: EventRefreshOptions = {},
): void {
  const seenRef = useRef<Set<string>>(new Set());
  useEventRefresh(
    load,
    (event) => {
      if (event.type !== 'step:started') return isRunListRefreshEvent(event);
      const seen = seenRef.current;
      if (seen.has(event.payload.runId)) return false;
      seen.add(event.payload.runId);
      if (seen.size > MAX_SEEN_WORKFLOW_RUNS) {
        const oldest = seen.values().next();
        if (oldest.done !== true) seen.delete(oldest.value);
      }
      return true;
    },
    options,
  );
}
