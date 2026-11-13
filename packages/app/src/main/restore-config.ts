// ---------------------------------------------------------------------------
// SyncVault — config restore with a way back (review 2026-11-12 #73)
// ---------------------------------------------------------------------------
// The restore swapped the database file and then restarted the embedded
// service in a `finally`, ignoring whether that start worked. A snapshot the
// service could not start on (a migration failing on it, a port not yet
// free) was reported as "Wiederhergestellt"; the reload then showed the fatal
// start screen, and every later launch failed the same way — with the
// working database lying untouched next to the broken one.
//
// Now a failed start after a restore puts the previous database back, starts
// again on it and reports the restore as failed.
// ---------------------------------------------------------------------------

/** What a start of the embedded service reports. */
export interface ServiceStartResult {
  success: boolean;
  error?: string;
}

/** The restore did not survive the service start; the old database is back. */
export class RestoreStartFailedError extends Error {
  readonly code = 'restore-start-failed' as const;

  constructor() {
    super('The service did not start on the restored database');
    this.name = 'RestoreStartFailedError';
  }
}

export interface ConfigRestoreDeps {
  /**
   * Swap the database file; resolves with the moved-aside original and what
   * happened to the backup ledger (`ConfigBackupService.restoreBackup`).
   */
  restore: () => Promise<{ preRestoreBackup: string | null; operationalState?: string }>;
  /** Put the moved-aside original back (ConfigBackupService.undoRestore). */
  undoRestore: (preRestoreBackup: string | null) => Promise<void>;
  /** Start the embedded service (the boot wrapper, so waitReady follows it). */
  startServer: () => Promise<ServiceStartResult>;
  /** Release a half-started server so the database file is free again. */
  stopServer: () => Promise<void>;
  /** Log a failure that is not passed on (service-error.log). */
  logError: (message: string, err: unknown) => void;
}

/** What a restore that took effect reports to its caller. */
export interface ConfigRestoreOutcome {
  /**
   * Follow-up of #96 / #99: the live database could not be read, so the
   * backup ledger and the undo entries are the snapshot's — archives made
   * after the snapshot are no longer listed and retention never prunes them.
   * The user must be told.
   */
  trackingLost: boolean;
}

/**
 * Runs a restore whose service was already stopped. Resolves when the
 * service runs on the restored database; rejects with the restore's own
 * error (the service restarted on the old data, which restoreBackup rolled
 * back), or with {@link RestoreStartFailedError} once the old database is
 * back in place.
 */
export async function runConfigRestore(deps: ConfigRestoreDeps): Promise<ConfigRestoreOutcome> {
  let restored: { preRestoreBackup: string | null; operationalState?: string };
  try {
    restored = await deps.restore();
  } catch (err) {
    // restoreBackup rolled the file back itself: bring the backend up on it.
    await deps.startServer();
    throw err;
  }

  const started = await deps.startServer();
  if (started.success) {
    return { trackingLost: restored.operationalState === 'kept-from-snapshot' };
  }

  deps.logError(
    'Config restore: the service did not start on the restored database',
    started.error,
  );
  await deps.stopServer();
  try {
    await deps.undoRestore(restored.preRestoreBackup);
  } catch (err) {
    deps.logError('Config restore: could not put the previous database back', err);
  }
  const again = await deps.startServer();
  if (!again.success) {
    deps.logError('Config restore: the previous database did not start either', again.error);
  }
  throw new RestoreStartFailedError();
}
