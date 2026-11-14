// ---------------------------------------------------------------------------
// SyncVault — a start that failed on the database itself (review 2026-11-12
// #99 / #194)
// ---------------------------------------------------------------------------
// `createDatabase` refuses a damaged file (DB_CORRUPT), one it cannot open or
// write (DB_UNAVAILABLE, DB_DISK_FULL, DB_READONLY, DB_IO — #30 / #170) and
// one a newer SyncVault wrote (DB_SCHEMA_TOO_NEW) before writing anything. Until
// then a damaged file showed a raw SqliteError with an OK button, "Restart"
// failed the same way, and the pre-update snapshots beside it were never
// offered: the restore list comes from the service that could not start.
//
// Now the error text names the cause and the next step, and for a damaged
// database the newest restorable snapshot is offered through the ordinary
// restore path (runConfigRestore), which moves the damaged file aside —
// never deletes it — and puts it back if the service does not start on the
// snapshot either. Nothing is restored without the user's click.
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { MainStringKey } from './main-i18n.js';

/**
 * Review 2026-11-12 #30 / #170: the database could not be opened or written
 * for a reason outside the file (locked, folder missing, disk full, read-only,
 * I/O error). No snapshot is offered for these — the file is not damaged.
 */
const ACCESS_ERROR_KEYS = {
  DB_UNAVAILABLE: 'serviceError.dbUnavailable',
  DB_DISK_FULL: 'serviceError.dbDiskFull',
  DB_READONLY: 'serviceError.dbReadonly',
  DB_IO: 'serviceError.dbIo',
} as const satisfies Record<string, MainStringKey>;

type DbAccessCode = keyof typeof ACCESS_ERROR_KEYS;

function isAccessCode(code: unknown): code is DbAccessCode {
  return typeof code === 'string' && Object.hasOwn(ACCESS_ERROR_KEYS, code);
}

/** What a start of the embedded service reports. */
export interface StartResult {
  success: boolean;
  error?: string;
  /** Stable code of a start error the app treats specially. */
  code?: 'DB_CORRUPT' | 'DB_SCHEMA_TOO_NEW' | DbAccessCode;
}

type Translate = (key: MainStringKey, vars?: Record<string, string | number>) => string;

function codeOf(err: unknown): unknown {
  return err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
}

function numberField(err: object, field: 'found' | 'supported'): number | string {
  const value: unknown = Reflect.get(err, field);
  return typeof value === 'number' ? value : '?';
}

/** The start result for an error `createServer` threw. */
export function startFailureFromError(err: unknown, translate: Translate): StartResult {
  const code = codeOf(err);
  if (code === 'DB_CORRUPT') {
    return { success: false, code, error: translate('serviceError.dbCorrupt') };
  }
  if (code === 'DB_SCHEMA_TOO_NEW' && err !== null && typeof err === 'object') {
    return {
      success: false,
      code,
      error: translate('serviceError.dbTooNew', {
        found: numberField(err, 'found'),
        supported: numberField(err, 'supported'),
      }),
    };
  }
  if (isAccessCode(code) && err !== null && typeof err === 'object') {
    const dbPath: unknown = Reflect.get(err, 'dbPath');
    const folder = typeof dbPath === 'string' && dbPath !== '' ? path.dirname(dbPath) : '?';
    return { success: false, code, error: translate(ACCESS_ERROR_KEYS[code], { folder }) };
  }
  return { success: false, error: err instanceof Error ? err.message : String(err) };
}

export interface DbRecoveryBoxOptions {
  type: 'error' | 'info';
  title: string;
  message: string;
  detail?: string;
  buttons: string[];
  defaultId: number;
  cancelId?: number;
  noLink: boolean;
}

export interface DbRecoveryDeps<W extends { isDestroyed: () => boolean }> {
  getWindow: () => W | null;
  revealWindow: (window: W) => void;
  /** `parent` is null when there is no live window. */
  showMessageBox: (
    parent: W | null,
    options: DbRecoveryBoxOptions,
  ) => Promise<{ response: number }>;
  translate: Translate;
  logPath: string;
  logError: (message: string, err: unknown) => void;
  /** The newest restorable snapshot in the app's backups folder, or null. */
  findSnapshot: () => Promise<{ backupDir: string; createdAt: string } | null>;
  formatDate: (iso: string) => string;
  /**
   * The ordinary config restore (it rejects when the service did not start
   * on it). `trackingLost`: the damaged database's backup ledger could not
   * be read, so archives made after the snapshot are no longer tracked.
   */
  restore: (backupDir: string) => Promise<{ trackingLost: boolean } | void>;
  /** The service runs again: bring the window back to the app. */
  onRestored: () => void;
}

export type DbRecoveryOutcome = 'not-applicable' | 'declined' | 'restored' | 'failed';

/**
 * Offer the newest snapshot after a start that failed on a damaged database.
 * `not-applicable` (any other failure, or no snapshot) leaves the ordinary
 * start error box to the caller.
 */
export async function offerDatabaseRecovery<W extends { isDestroyed: () => boolean }>(
  result: StartResult,
  deps: DbRecoveryDeps<W>,
): Promise<DbRecoveryOutcome> {
  if (result.success || result.code !== 'DB_CORRUPT') return 'not-applicable';
  let snapshot: { backupDir: string; createdAt: string } | null;
  try {
    snapshot = await deps.findSnapshot();
  } catch (err) {
    deps.logError('Could not list the config backups', err);
    snapshot = null;
  }
  if (snapshot === null) return 'not-applicable';

  const candidate = deps.getWindow();
  const window = candidate !== null && !candidate.isDestroyed() ? candidate : null;
  if (window !== null) deps.revealWindow(window);
  const date = deps.formatDate(snapshot.createdAt);
  const { response } = await deps.showMessageBox(window, {
    type: 'error',
    title: deps.translate('dbRecovery.title'),
    message: deps.translate('dbRecovery.message'),
    detail: deps.translate('dbRecovery.detail', { date }),
    buttons: [deps.translate('dbRecovery.restore'), deps.translate('dbRecovery.later')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return 'declined';

  let trackingLost = false;
  try {
    trackingLost = (await deps.restore(snapshot.backupDir))?.trackingLost === true;
  } catch (err) {
    deps.logError('Restoring the newest config backup after a damaged database failed', err);
    await deps
      .showMessageBox(window, {
        type: 'error',
        title: deps.translate('dbRecovery.title'),
        message: deps.translate('dbRecovery.failed', {
          error: err instanceof Error ? err.message : String(err),
          logPath: deps.logPath,
        }),
        buttons: [deps.translate('common.ok')],
        defaultId: 0,
        noLink: true,
      })
      .catch((boxErr: unknown) => deps.logError('Could not show the restore error', boxErr));
    return 'failed';
  }
  await deps
    .showMessageBox(window, {
      type: 'info',
      title: deps.translate('dbRecovery.title'),
      message: deps.translate('dbRecovery.done', { date }),
      ...(trackingLost ? { detail: deps.translate('dbRecovery.trackingLost', { date }) } : {}),
      buttons: [deps.translate('common.ok')],
      defaultId: 0,
      noLink: true,
    })
    .catch((boxErr: unknown) => deps.logError('Could not show the restore result', boxErr));
  deps.onRestored();
  return 'restored';
}
