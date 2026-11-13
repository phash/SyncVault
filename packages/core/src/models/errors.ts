// ---------------------------------------------------------------------------
// SyncVault — Custom Error Classes
// ---------------------------------------------------------------------------

/**
 * Base error class for all SyncVault errors.
 * Carries a machine-readable `code` and optional structured `context`.
 */
export class SyncVaultError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly context?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SyncVaultError';
  }
}

/**
 * Thrown when a file or directory path is invalid, inaccessible, or missing.
 */
export class InvalidPathError extends SyncVaultError {
  constructor(path: string, reason?: string) {
    super(
      reason ? `Invalid path "${path}": ${reason}` : `Invalid path: "${path}"`,
      'INVALID_PATH',
      { path },
    );
    this.name = 'InvalidPathError';
  }
}

/**
 * Thrown when an adapter is constructed with missing or invalid configuration
 * (e.g. a missing required option).
 * A discriminable domain error so callers can `instanceof`-branch at the
 * boundary instead of matching on a bare `Error` message.
 */
export class AdapterConfigError extends SyncVaultError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, 'ADAPTER_CONFIG_ERROR', context);
    this.name = 'AdapterConfigError';
  }
}

/**
 * Thrown when a job with the given ID cannot be found in the database.
 */
export class JobNotFoundError extends SyncVaultError {
  constructor(jobId: string) {
    super(`Job not found: "${jobId}"`, 'JOB_NOT_FOUND', { jobId });
    this.name = 'JobNotFoundError';
  }
}

/**
 * Thrown when an FTP/FTPS connection fails.
 */
export class FtpConnectionError extends SyncVaultError {
  constructor(host: string, reason?: string) {
    super(
      reason
        ? `FTP connection to "${host}" failed: ${reason}`
        : `FTP connection to "${host}" failed`,
      'FTP_CONNECTION_ERROR',
      { host },
    );
    this.name = 'FtpConnectionError';
  }
}

/**
 * Thrown when a sync run is explicitly aborted (e.g. by user cancellation).
 */
export class SyncAbortedError extends SyncVaultError {
  constructor(runId: string, reason?: string) {
    super(
      reason ? `Sync run "${runId}" aborted: ${reason}` : `Sync run "${runId}" aborted`,
      'SYNC_ABORTED',
      { runId },
    );
    this.name = 'SyncAbortedError';
  }
}

/**
 * Thrown when a database operation fails.
 */
export class DatabaseError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason
        ? `Database error during ${operation}: ${reason}`
        : `Database error during ${operation}`,
      'DATABASE_ERROR',
      { operation },
    );
    this.name = 'DatabaseError';
  }
}

/**
 * Thrown when a Volume Shadow Copy (VSS) operation fails.
 */
export class VSSError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason ? `VSS error during ${operation}: ${reason}` : `VSS error during ${operation}`,
      'VSS_ERROR',
      { operation },
    );
    this.name = 'VSSError';
  }
}

/**
 * Thrown when a photo-sync operation fails (EXIF reading, organizing, etc.).
 */
export class PhotoSyncError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason
        ? `Photo sync error during ${operation}: ${reason}`
        : `Photo sync error during ${operation}`,
      'PHOTO_SYNC_ERROR',
      { operation },
    );
    this.name = 'PhotoSyncError';
  }
}

/**
 * Thrown when an email / SMTP operation fails.
 */
export class EmailError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason ? `Email error during ${operation}: ${reason}` : `Email error during ${operation}`,
      'EMAIL_ERROR',
      { operation },
    );
    this.name = 'EmailError';
  }
}

/**
 * Thrown when a cloud storage operation fails (S3 / B2 / OneDrive).
 */
export class CloudStorageError extends SyncVaultError {
  constructor(provider: string, operation: string, reason?: string) {
    super(
      reason
        ? `Cloud storage error (${provider}) during ${operation}: ${reason}`
        : `Cloud storage error (${provider}) during ${operation}`,
      'CLOUD_STORAGE_ERROR',
      { provider, operation },
    );
    this.name = 'CloudStorageError';
  }
}

/**
 * Thrown when an encryption or decryption operation fails.
 */
export class EncryptionError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason
        ? `Encryption error during ${operation}: ${reason}`
        : `Encryption error during ${operation}`,
      'ENCRYPTION_ERROR',
      { operation },
    );
    this.name = 'EncryptionError';
  }
}

/**
 * Thrown when a backup verification operation fails.
 */
export class VerificationError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason
        ? `Verification error during ${operation}: ${reason}`
        : `Verification error during ${operation}`,
      'VERIFICATION_ERROR',
      { operation },
    );
    this.name = 'VerificationError';
  }
}

/**
 * Thrown when a Windows Registry operation fails.
 */
export class RegistryError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason
        ? `Registry error during ${operation}: ${reason}`
        : `Registry error during ${operation}`,
      'REGISTRY_ERROR',
      { operation },
    );
    this.name = 'RegistryError';
  }
}

/**
 * Thrown when a config backup or restore operation fails.
 */
export class ConfigBackupError extends SyncVaultError {
  constructor(operation: string, reason?: string) {
    super(
      reason
        ? `Config backup error during ${operation}: ${reason}`
        : `Config backup error during ${operation}`,
      'CONFIG_BACKUP_ERROR',
      { operation },
    );
    this.name = 'ConfigBackupError';
  }
}

/**
 * Review 2026-11-12 #195: a stored row holds a column that is not valid JSON.
 * Carries table, id and column — never the column's content or a path.
 */
export class DamagedRecordError extends SyncVaultError {
  constructor(
    public readonly table: string,
    public readonly recordId: string,
    public readonly column: string,
  ) {
    super(
      `Damaged entry ${recordId} in ${table}: column ${column} could not be read`,
      'DAMAGED_RECORD',
      { table, id: recordId, column },
    );
    this.name = 'DamagedRecordError';
  }
}

/**
 * Review 2026-11-12 #99: the configuration database is damaged (SQLITE_CORRUPT,
 * SQLITE_NOTADB or a failing start check). Thrown by `createDatabase` before
 * anything is written; the file is left exactly as it was (never moved, never
 * deleted), so a restore from a snapshot can still take it aside.
 */
export class DatabaseCorruptError extends SyncVaultError {
  constructor(
    public readonly dbPath: string,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(`The SyncVault database is damaged: ${detail}`, 'DB_CORRUPT', {
      dbPath,
    });
    this.name = 'DatabaseCorruptError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** Why {@link DatabaseAccessError} could not open or write the database. */
export type DatabaseAccessCode = 'DB_UNAVAILABLE' | 'DB_DISK_FULL' | 'DB_READONLY' | 'DB_IO';

/**
 * Review 2026-11-12 #30 / #170: the database could not be opened or written
 * for a reason OUTSIDE the file — a folder that is not there (yet), a lock
 * held by another program, a full disk, no write access, an I/O error. The
 * file is not damaged: no snapshot is offered for it, and nothing was
 * written (a migration rolls back).
 */
export class DatabaseAccessError extends SyncVaultError {
  declare readonly code: DatabaseAccessCode;

  constructor(
    public readonly dbPath: string,
    code: DatabaseAccessCode,
    detail: string,
    options?: { cause?: unknown },
  ) {
    super(`The SyncVault database cannot be opened or written: ${detail}`, code, { dbPath });
    this.name = 'DatabaseAccessError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * Review 2026-11-12 #194: the database was written by a newer SyncVault (a
 * downgrade by hand, or a newer snapshot). Thrown before any migration or
 * write — the older code must not run on a schema it does not know.
 */
export class DatabaseTooNewError extends SyncVaultError {
  constructor(
    public readonly found: number,
    public readonly supported: number,
  ) {
    super(
      `The SyncVault database has schema version ${found}; this SyncVault knows up to ${supported}. Install the newer SyncVault again.`,
      'DB_SCHEMA_TOO_NEW',
      { found, supported },
    );
    this.name = 'DatabaseTooNewError';
  }
}

/** Why a config restore refused its source before touching the live DB. */
export type ConfigRestoreRefusal = 'not-a-syncvault-db' | 'schema-too-new' | 'manifest-mismatch';

/**
 * Review 2026-11-12 #97: the source of a config restore is not a database
 * this build can run on — a stranger's SQLite file, one from a newer
 * SyncVault, or a backup whose bytes no longer match its manifest. Thrown
 * before anything is moved, so the live configuration is untouched.
 */
export class ConfigRestoreRefusedError extends SyncVaultError {
  constructor(public readonly reason: ConfigRestoreRefusal) {
    super(`Config restore refused: ${reason}`, 'CONFIG_RESTORE_REFUSED', { reason });
    this.name = 'ConfigRestoreRefusedError';
  }
}

/**
 * Thrown by a workflow step's file loop when the run was cancelled (CORE-9).
 *
 * Checked at FILE boundaries, the same contract `SyncExecutor` honours for
 * legacy jobs (STABILITY-H1): a cancelled copy over 10 000 files stops after
 * the file in hand instead of finishing the plan. Never retried — retrying a
 * cancel contradicts the user.
 */
export class WorkflowAbortedError extends SyncVaultError {
  constructor(processed: number, total: number) {
    super(`Cancelled after ${processed} of ${total} file(s)`, 'WORKFLOW_ABORTED', {
      processed,
      total,
    });
    this.name = 'WorkflowAbortedError';
  }
}

/**
 * Review 2026-11-12 #11: a copy / move / pack step with no destination
 * connected directly after it (see `stepLacksDestination`). It used to hand
 * its inputs on unchanged — the run went green without the archive or the
 * move. Never retried: the saved graph has to change.
 */
export class StepNoDestinationError extends SyncVaultError {
  constructor(stepId: string, stepType: string) {
    super(
      `Step "${stepId}" (${stepType}) has no destination connected directly after it; nothing was written`,
      'STEP_NO_DESTINATION',
      { stepId, stepType },
    );
    this.name = 'StepNoDestinationError';
  }
}

/**
 * Review 2026-11-12 #69: a delete / delete-condition step that would receive
 * the output of a copy, move, pack, backup or destination step upstream — the
 * fresh copies or the archive just made. Refused before the first deletion.
 */
export class DeleteStepOutputError extends SyncVaultError {
  constructor(stepId: string, producerId: string) {
    super(
      `Step "${stepId}" would delete the files step "${producerId}" just wrote; nothing was deleted`,
      'DELETE_STEP_OUTPUT',
      { stepId, producerId },
    );
    this.name = 'DeleteStepOutputError';
  }
}
