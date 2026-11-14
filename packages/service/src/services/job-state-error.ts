// ---------------------------------------------------------------------------
// SyncVault — Job state errors
// ---------------------------------------------------------------------------
// Typed errors for job lifecycle preconditions (cancel/pause/resume). The
// HTTP layer branches on the stable `code` instead of substring-matching the
// human-readable message — so rewording a message can never silently flip a
// 409 (client precondition) into a 500 (server error). The messages contain
// only the client-supplied jobId, never a filesystem path, so they are safe
// to return verbatim.
// ---------------------------------------------------------------------------

export const JobStateErrorCode = {
  /** cancel/pause: the job has no active run. → HTTP 409 */
  NotRunning: 'JOB_NOT_RUNNING',
  /** resume: a run is already in flight for this job. → HTTP 409 */
  AlreadyRunning: 'JOB_ALREADY_RUNNING',
  /** resume: no paused run with a persisted plan exists. → HTTP 409 */
  NoPausedRun: 'NO_PAUSED_RUN',
  /** resume: the job's source/destination changed since pause. → HTTP 409 */
  ConfigChanged: 'JOB_CONFIG_CHANGED',
  /**
   * pause/resume: the id names a running WORKFLOW, and a workflow run has no
   * pause/resume mechanism — the executor's granularity is a whole step.
   * Distinct from `NotRunning` on purpose: "there is nothing to pause" and
   * "this thing cannot be paused" call for different UI. → HTTP 409
   */
  NotPausable: 'JOB_NOT_PAUSABLE',
  /**
   * run/resume: the engine has been stopped (service shutting down). Nothing
   * would ever finish a run started now. → HTTP 409
   */
  EngineStopped: 'ENGINE_STOPPED',
  /**
   * run: the previous run was cancelled but has not let go yet — it finishes
   * the file in hand first. Not "already running" (the user stopped it) and
   * not a failure: the same start works a moment later. → HTTP 409
   */
  Stopping: 'JOB_STOPPING',
} as const;

export type JobStateErrorCode = (typeof JobStateErrorCode)[keyof typeof JobStateErrorCode];

export class JobStateError extends Error {
  readonly code: JobStateErrorCode;

  constructor(message: string, code: JobStateErrorCode) {
    super(message);
    this.name = 'JobStateError';
    this.code = code;
  }
}
