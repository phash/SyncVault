// ---------------------------------------------------------------------------
// SyncVault — translated explanations for workflow step-log error codes
// ---------------------------------------------------------------------------
// The message on a `step:log` event is deliberately English and diagnostic
// (it is what lands in `app-*.log`). `StepLogEvent.code` carries the
// `SyncVaultError.code` for the failures a user can act on. This map turns
// that code into a locale key so a sentence in the user's own language can
// stand next to the diagnostic line.
//
// Review 2026-11-12 #53: since schema V13 the code is also stored — on the
// log row (`LogEntry.code`) and as the run's reason (`Run.errorCode`) — so the
// run log modal and the Verlauf detail explain it too, not only the live log.
// The `RUN_*` codes are the reasons the service writes itself
// (`RUN_REASON_CODES` in sync-engine-service.ts).
//
// Adding a code here is only half the work: the key must exist in all five
// locales (LiveLog.spec.ts sweeps for that). The executor side needs nothing —
// `executeStep`'s catch emits the code of EVERY `SyncVaultError` that fails a
// step, so any code a step can throw is already carried here.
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
  // Review 2026-11-12 #0: the drive behind a folder did not answer when the
  // run started (a network drive that is asleep or switched off). The code
  // is lower-case because job runs carry it in their stored message too.
  'root-unreachable': 'simpleJob.error.rootUnreachable',
  // R38: the backup step refused because a step feeding it failed. The line
  // above it names the failing step; this one says why that is fatal rather
  // than something the tool could have worked around.
  BACKUP_INCOMPLETE_SOURCES: 'simpleJob.error.incompleteSources',
  // The archive exists but the ledger row does not. The user's action is
  // different from every other failure here: the backup itself is fine, the
  // bookkeeping is not.
  BACKUP_LEDGER_WRITE_FAILED: 'simpleJob.error.ledgerWriteFailed',

  // ── W2-8 ────────────────────────────────────────────────────────────────
  // Everything below reached a German user in English until the executor
  // started emitting every step failure's code from ONE place (see
  // `executeStep`'s catch). Adding a code here is now half the work only in
  // the sense that the string still has to exist in all five locales —
  // LiveLog.spec.ts's locale sweep enforces that.

  // Disk full, permissions on the destination, a share that dropped mid-copy.
  // Arguably the most important string in the feature: it is the one a
  // nightly backup hits first when the destination drive fills up.
  BACKUP_WRITE_FAILED: 'simpleJob.error.writeFailed',
  // Something took the artifact's name between choosing it and moving the
  // finished backup into place.
  BACKUP_TARGET_EXISTS: 'simpleJob.error.targetExists',
  // All 999 `_2`, `_3`, … suffixes are taken in that folder.
  BACKUP_NAME_EXHAUSTED: 'simpleJob.error.nameExhausted',
  // Stopped before it finished. Both codes mean the same thing to the user —
  // the diagnostic line above says whether it was a cancel or the time limit.
  BACKUP_ABORTED: 'simpleJob.error.cancelled',
  SEVENZIP_KILLED: 'simpleJob.error.cancelled',
  // The 7-Zip binary is not on this machine. Actionable: install it, or pick
  // ZIP, which needs nothing.
  SEVENZIP_NOT_FOUND: 'simpleJob.error.sevenZipMissing',
  SEVENZIP_FAILED: 'simpleJob.error.sevenZipFailed',
  // A file or the archive exceeds the classic ZIP 4 GB limit.
  PACK_TOO_LARGE: 'simpleJob.error.tooLarge',
  // Saved configuration problems. The last two reuse the strings the job
  // form already shows for exactly the same mistakes.
  BACKUP_CONFIG_INCOMPLETE: 'simpleJob.error.configIncomplete',
  PACK_FORMAT_UNSUPPORTED: 'simpleJob.error.packFormat',
  INVALID_NAME_TEMPLATE: 'simpleJob.error.nameTemplateInvalid',
  // A partial run folder that could be neither removed nor renamed. The only
  // one of these the user has to act on with a file manager.
  BACKUP_PARTIAL_LEFT_BEHIND: 'simpleJob.error.partialLeftBehind',
  // A path outside the policy allowlist reached a step.
  PATH_NOT_ALLOWED: 'simpleJob.error.pathNotAllowed',
  // M3: a destination that resolved to one place before its directory was
  // created and to another afterwards — something replaced a directory on
  // that path mid-step. Reachable from every step that writes: copy, move,
  // pack and backup all prepare their destination through `safeDestDir`.
  PATH_CHANGED_DURING_PREPARE: 'simpleJob.error.pathChanged',

  // ── Step failures added with the streaming / partial-run work ───────────
  // A copy or delete step could not process some files; the line above lists
  // them. The step fails so the run is not reported green.
  COPY_FAILED: 'simpleJob.error.copyFailed',
  DELETE_FAILED: 'simpleJob.error.deleteFailed',
  // A computed target would have left the destination folder (`../` in a
  // source name, or a link inside the destination) — refused, nothing written.
  COPY_TARGET_OUTSIDE_DEST: 'simpleJob.error.copyTargetOutside',
  // A copy / move / destination target inside its own source: every run
  // would copy the previous output again one level deeper. Refused, nothing
  // written; the saved layout has to change.
  COPY_DEST_INSIDE_SOURCE: 'simpleJob.error.copyDestInsideSource',
  // Review 2026-11-12 #11 / #69: a saved graph the editor now refuses —
  // the same sentence as the editor's own check.
  STEP_NO_DESTINATION: 'pipeline.validation.needsDestination',
  DELETE_STEP_OUTPUT: 'pipeline.validation.deletesOutput',
  // Cancelled (or the time limit hit) in a non-Sicherung step.
  WORKFLOW_ABORTED: 'simpleJob.error.workflowAborted',
  // A stored workflow whose connections loop back on themselves.
  WORKFLOW_CYCLE: 'simpleJob.error.workflowCycle',
  // A stored workflow without any step: the run fails instead of going green.
  WORKFLOW_EMPTY: 'simpleJob.error.workflowEmpty',
  // More than 65,535 files for the classic ZIP format.
  PACK_TOO_MANY_ENTRIES: 'simpleJob.error.tooManyEntries',

  // ── 0.10.4 §C: archives are built in a local work folder first ──────────
  // The copy on the destination read back other bytes than were built.
  // Nothing was recorded, older backups were not touched.
  BACKUP_VERIFY_MISMATCH: 'simpleJob.error.verifyMismatch',
  // The archive was built locally but could not be copied (after retries).
  BACKUP_TRANSFER_FAILED: 'simpleJob.error.transferFailed',
  // The work folder has less free space than the files to be packed.
  BACKUP_STAGING_NO_SPACE: 'simpleJob.error.stagingNoSpace',
  // Field feedback 2026-12: an unpacked backup's destination cannot hold the
  // sources — checked before anything is written.
  BACKUP_DEST_NO_SPACE: 'simpleJob.error.destNoSpace',
  // The private per-run folder could not be restricted to this account.
  BACKUP_STAGING_NOT_PRIVATE: 'simpleJob.error.stagingNotPrivate',

  // ── Review 2026-11-12 #53: reasons the service writes on the run row ────
  RUN_CANCELLED: 'runReason.cancelled',
  RUN_PARTIAL: 'runReason.partial',
  RUN_ALREADY_RUNNING: 'runReason.alreadyRunning',
  RUN_MISSED_SCHEDULE: 'runReason.missedSchedule',
  // Review 2026-11-12 #58: the reasons of a plain sync job's run, and the
  // coded rows of its run log (scan errors, conflicts, withheld deletions).
  RUN_FILE_ERRORS: 'runReason.fileErrors',
  RUN_SCAN_ERRORS: 'runReason.scanErrors',
  RUN_CONFLICTS: 'runReason.conflicts',
  RUN_WITHHELD_DELETES: 'runReason.withheldDeletes',
  RUN_NOTHING_DONE: 'runReason.nothingDone',
  RUN_SERVICE_STOPPED: 'runReason.serviceStopped',
  RUN_DESTINATION_UNREACHABLE: 'runReason.destinationUnreachable',
  // Review 2026-11-12 #15: a pause that lifted itself after 24 h.
  RUN_PAUSE_LIFTED: 'runReason.pauseLifted',
  // Review 2026-11-12 #169: closed by a config restore (snapshot mid-run).
  RUN_RESTORED_SNAPSHOT: 'runReason.restoredSnapshot',
  // Review 2026-11-12 #172: the destination refused modification times.
  RUN_TIMESTAMPS_NOT_KEPT: 'runReason.timestampsNotKept',
  // Review 2026-11-12 #40: a plain job's per-file errors, from the errno.
  FILE_ACCESS_DENIED: 'fileError.accessDenied',
  FILE_IN_USE: 'fileError.inUse',
  FILE_DISK_FULL: 'fileError.diskFull',
  FILE_VANISHED: 'fileError.vanished',
  FILE_PATH_TOO_LONG: 'fileError.pathTooLong',
  FILE_CASE_TWIN: 'fileError.caseTwin',
  // ENG-3: a link or junction in the source is not followed.
  SOURCE_LINK_SKIPPED: 'fileError.linkSkipped',
  // Source and destination nested (ENG-1), refused when the run starts.
  'nested-sync-roots': 'runReason.nestedRoots',
  // A job stored with an FTP / SFTP location (removed), refused when it runs.
  LOCATION_TYPE_UNSUPPORTED: 'pipeline.errorAdapterNotWired',
  // WP10: a registered network share could not be connected before the run.
  NETWORK_SHARE_AUTH_FAILED: 'runReason.networkShareAuthFailed',
  NETWORK_SHARE_UNREACHABLE: 'runReason.networkShareUnreachable',
  NETWORK_SHARE_SECRET_UNREADABLE: 'runReason.networkSharePassword',
  NETWORK_SHARE_CREDENTIALS_MISSING: 'runReason.networkSharePassword',
  // Review C1/D1: a stored file-change trigger on a share folder is never
  // armed — recorded as a failed run once per service start.
  WATCH_ON_NETWORK_SHARE: 'runReason.watchOnNetworkShare',

  // DELIBERATELY ABSENT, because these can never reach a step log:
  //   BACKUP_NO_FILES         — caught in the backup step and turned into a
  //                             warning; it never fails the step.
  //   BACKUP_SOURCE_NOT_A_FILE, BACKUP_SOURCE_SKIPPED, PACK_ENTRY_SKIPPED
  //   and PACK_ENTRY_INCOMPLETE — per-file findings handed to `onFileError` /
  //                             `onSkip`; the executor logs each file as its
  //                             own line (without a code) and carries on, so
  //                             they never fail a step.
  // A mapping that cannot fire is worse than none: it reads as coverage.
};

/** The locale key explaining `code`, or `null` when there is nothing to add. */
export function stepLogCodeKey(code: string | null | undefined): string | null {
  if (code === undefined || code === null) return null;
  return STEP_LOG_CODE_KEYS[code] ?? null;
}
