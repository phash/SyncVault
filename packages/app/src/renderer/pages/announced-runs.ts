// ---------------------------------------------------------------------------
// SyncVault — Jobs page: runId → jobId learned from the event stream (APP-6)
// ---------------------------------------------------------------------------
// `job:progress` carries only the runId, and the run list is fetched
// asynchronously; this map lets a just-started job's card show its progress
// before the refetch lands. Review 2026-11-12 #118: an entry used to stay for
// every run whose end the page missed (a WebSocket gap) or that was paused,
// for the whole session. It is now dropped once the run list shows the run
// ended, and the map is capped.
// ---------------------------------------------------------------------------

import { RunStatus } from '@syncvault/core';
import type { Run } from '@syncvault/core';
import type { ServiceEvent } from '../hooks/useWebSocket.js';

/** Entries kept at most (a WS gap can hide many run ends). Oldest go first. */
export const MAX_ANNOUNCED_RUNS = 200;

/** The map after `event`; the same map when the event changes nothing. */
export function noteAnnouncedRun(
  prev: ReadonlyMap<string, string>,
  event: ServiceEvent,
): ReadonlyMap<string, string> {
  if (event.type === 'job:started' || event.type === 'job:resumed') {
    const { runId, jobId } = event.payload;
    if (prev.get(runId) === jobId) return prev;
    const next = new Map(prev);
    next.delete(runId); // re-insert as the newest
    next.set(runId, jobId);
    return next;
  }
  if (event.type === 'job:finished' || event.type === 'job:error' || event.type === 'job:paused') {
    const { runId } = event.payload;
    if (!prev.has(runId)) return prev;
    const next = new Map(prev);
    next.delete(runId);
    return next;
  }
  return prev;
}

/**
 * Drop the entries whose row in `runs` is no longer Running (the row then
 * names the job itself, and the run sends no more progress), then keep the
 * newest {@link MAX_ANNOUNCED_RUNS}. An entry whose run is not listed yet
 * stays: that is the window before the refetch lands. A running run keeps
 * its entry, so a run paged out of the list later still maps to its job.
 */
export function pruneAnnouncedRuns(
  prev: ReadonlyMap<string, string>,
  runs: readonly Run[],
): ReadonlyMap<string, string> {
  if (prev.size === 0) return prev;
  const ended = new Set(runs.filter((r) => r.status !== RunStatus.Running).map((r) => r.id));
  const kept = [...prev].filter(([runId]) => !ended.has(runId));
  const capped = kept.length > MAX_ANNOUNCED_RUNS ? kept.slice(-MAX_ANNOUNCED_RUNS) : kept;
  return capped.length === prev.size ? prev : new Map(capped);
}
