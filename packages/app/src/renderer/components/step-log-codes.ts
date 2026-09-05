// ---------------------------------------------------------------------------
// SyncVault — translated explanations for workflow step-log error codes
// ---------------------------------------------------------------------------
// Workflow runs have NO `runs` row (see `SyncEngineService.runWorkflow`), so a
// step failure never reaches `LogsPage`'s run detail. The live log in
// `JobCard` and the daily file log are the only surfaces it has — and the
// message on a `step:log` event is deliberately English and diagnostic (it is
// what lands in `app-*.log`).
//
// `StepLogEvent.code` carries the `SyncVaultError.code` for the handful of
// failures a user can act on. This map turns that code into a locale key so
// the live log can add one sentence in the user's own language next to the
// diagnostic line — without threading an error code through the runs table,
// the repository and the REST API, which is what the full fix would need.
//
// Adding a code here is only half the work: the executor must also pass it to
// `emitStepLog(..., level, code)`, and the key must exist in all five locales.
// ---------------------------------------------------------------------------

/**
 * `SyncVaultError.code` → i18n key. An unmapped code renders nothing extra,
 * so an executor that emits a new code is never worse off than today.
 */
export const STEP_LOG_CODE_KEYS: Readonly<Record<string, string>> = {
  // D18: the locale string existed in all five languages from the day the
  // error was introduced and was wired to nothing until now.
  BACKUP_ALL_FILES_UNREADABLE: 'simpleJob.error.allFilesUnreadable',
  // The three source-availability failures share one explanation: the advice
  // (check the drive, the folder, the permissions) is the same for all of
  // them, and the diagnostic line right above already says which one it was.
  SOURCE_NOT_FOUND: 'simpleJob.error.sourceUnavailable',
  SOURCE_UNREADABLE: 'simpleJob.error.sourceUnavailable',
  SOURCE_NOT_A_DIRECTORY: 'simpleJob.error.sourceUnavailable',
  // R38: the backup step refused because a step feeding it failed. The line
  // above it names the failing step; this one says why that is fatal rather
  // than something the tool could have worked around.
  BACKUP_INCOMPLETE_SOURCES: 'simpleJob.error.incompleteSources',
  // The archive exists but the ledger row does not. The user's action is
  // different from every other failure here: the backup itself is fine, the
  // bookkeeping is not.
  BACKUP_LEDGER_WRITE_FAILED: 'simpleJob.error.ledgerWriteFailed',
};

/** The locale key explaining `code`, or `null` when there is nothing to add. */
export function stepLogCodeKey(code: string | undefined): string | null {
  if (code === undefined) return null;
  return STEP_LOG_CODE_KEYS[code] ?? null;
}
