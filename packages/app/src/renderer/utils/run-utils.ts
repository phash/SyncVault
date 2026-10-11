import type { Run } from '@syncvault/core';

/**
 * The newer of two runs of the same owner (larger `startedAt`). The run list
 * is only the newest N overall, so the per-owner latest run from
 * `/api/runs/latest` can be newer or older than what the list holds (0.10.4).
 */
export function newerRun(a?: Run, b?: Run): Run | undefined {
  if (!a) return b;
  if (!b) return a;
  return b.startedAt > a.startedAt ? b : a;
}
