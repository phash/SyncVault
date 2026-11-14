// ---------------------------------------------------------------------------
// SyncVault — which message a failed "start" gets
// ---------------------------------------------------------------------------

/**
 * Review 2026-11-12 #37: how long a start that returned stays "starting"
 * when no running state arrives (a run that ended at once, a lost event).
 * Shared by the Jobs page and the Dashboard.
 */
export const START_SEEN_FALLBACK_MS = 2000;

/** The service's code for "the cancelled run has not let go yet" (409). */
const JOB_STOPPING = 'JOB_STOPPING';
/**
 * "Already running" (409): `JOB_ALREADY_RUNNING` from the job route,
 * `ALREADY_RUNNING` from the workflow route.
 */
const ALREADY_RUNNING = new Set(['JOB_ALREADY_RUNNING', 'ALREADY_RUNNING']);

/**
 * The locale key for a start that the service refused or that never reached
 * it.
 *
 * Review 2026-11-12 #47: Start right after Stop is refused while the
 * cancelled run finishes the file in hand. That is not "check that the
 * service is reachable" — the same click works a moment later, and the
 * message says so.
 */
export function runStartErrorKey(
  err: unknown,
): 'jobs.stillStopping' | 'jobs.alreadyRunning' | 'dashboard.runFailed' {
  // By the stable code, not the error class: the code is all that matters.
  const code = err instanceof Error && 'code' in err ? err.code : undefined;
  if (code === JOB_STOPPING) return 'jobs.stillStopping';
  // Review 2026-11-12 #41 / #42: a start of a run that is already going
  // (the button was enabled from a stale run list) is not a failure.
  if (typeof code === 'string' && ALREADY_RUNNING.has(code)) return 'jobs.alreadyRunning';
  return 'dashboard.runFailed';
}
