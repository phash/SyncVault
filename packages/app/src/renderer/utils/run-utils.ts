import { RunStatus } from '@syncvault/core';
import type { Run } from '@syncvault/core';

/**
 * Of two runs of the same owner, the one that stands for its LAST RUN.
 *
 * A real run beats a skipped one, whatever their dates (final review I-5): a
 * skipped row is written WHILE a run is still going — a cron tick, a watcher
 * or an API start that found it busy — and is newer than that run. Picked by
 * date alone it turned a failed Sicherung into a grey "Übersprungen" and
 * re-enabled "Jetzt ausführen" mid-run. Otherwise the newer run wins.
 *
 * The run list is only the newest N overall, so the per-owner run from
 * `/api/runs/latest` (same rule, server side) can be newer or older than what
 * the list holds (0.10.4).
 */
export function lastRunOf(a?: Run, b?: Run): Run | undefined {
  if (!a) return b;
  if (!b) return a;
  const aSkipped = a.status === RunStatus.Skipped;
  const bSkipped = b.status === RunStatus.Skipped;
  if (aSkipped !== bSkipped) return aSkipped ? b : a;
  return b.startedAt > a.startedAt ? b : a;
}

/** The last run of `ownerId` among `runs`, by {@link lastRunOf}. */
export function findLastRun(runs: readonly Run[], ownerId: string): Run | undefined {
  let last: Run | undefined;
  for (const candidate of runs) {
    if (candidate.jobId === ownerId) last = lastRunOf(last, candidate);
  }
  return last;
}

/**
 * The run with `runId`: from the run list (newest N overall), else from the
 * per-owner latest runs. Review 2026-11-12 #88: a long run pushed out of the
 * list by a busy watcher job showed as "Unbekannt" with Stop disabled.
 */
export function findRunById(
  runId: string,
  runs: readonly Run[],
  latest: Iterable<Run>,
): Run | undefined {
  const inList = runs.find((r) => r.id === runId);
  if (inList) return inList;
  for (const run of latest) if (run.id === runId) return run;
  return undefined;
}
