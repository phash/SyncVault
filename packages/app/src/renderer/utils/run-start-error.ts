// ---------------------------------------------------------------------------
// SyncVault — which message a failed "start" gets
// ---------------------------------------------------------------------------

/** The service's code for "the cancelled run has not let go yet" (409). */
const JOB_STOPPING = 'JOB_STOPPING';

/**
 * The locale key for a start that the service refused or that never reached
 * it.
 *
 * Review 2026-11-12 #47: Start right after Stop is refused while the
 * cancelled run finishes the file in hand. That is not "check that the
 * service is reachable" — the same click works a moment later, and the
 * message says so.
 */
export function runStartErrorKey(err: unknown): 'jobs.stillStopping' | 'dashboard.runFailed' {
  // By the stable code, not the error class: the code is all that matters.
  const code = err instanceof Error && 'code' in err ? err.code : undefined;
  return code === JOB_STOPPING ? 'jobs.stillStopping' : 'dashboard.runFailed';
}
