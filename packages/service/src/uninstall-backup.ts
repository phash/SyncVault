// ---------------------------------------------------------------------------
// SyncVault — the safety copy a real uninstall leaves behind
// ---------------------------------------------------------------------------
// Review 2026-11-12 #115 (owner decision 2026-11-13): the uninstaller used to
// copy the app's database unchanged onto the Desktop — the SMTP password,
// the service token and the paired clients' hashes included — and the
// Desktop is often a OneDrive folder that outlives the program. The copy now
// goes to `%ProgramData%\SyncVault-backup\<timestamp>`:
//
//   - both folders are created WITH their protected ACL (SYSTEM +
//     Administrators by SID, inheritance removed) and verified — owner, no
//     link — before anything is written into them (`prepareAdminOnlyDir`);
//   - every database is copied into that folder first, and the copy goes
//     through the same scrub as a config snapshot (`createScrubbedBackup`):
//     every SENSITIVE_KEYS row deleted, the file vacuumed, a manifest
//     written. The result is a folder `syncvault restore` accepts;
//   - nothing unscrubbed outlives a run: the raw copy is removed on every
//     path, also when the database could not be read.
//
// Run by the uninstaller through the installed CLI
// (`syncvault service uninstall-backup`); its inputs come in as environment
// variables the uninstaller sets, and it is judged by its exit code.
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { StructuredLogger } from '@syncvault/core';
import {
  ForeignOwnedAdminDirError,
  prepareAdminOnlyDir,
  type AdminOnlyDirDeps,
} from './pairing.js';
import { createScrubbedBackup } from './scrubbed-backup.js';

/** The folder below ProgramData that holds one subfolder per uninstall. */
export const UNINSTALL_BACKUP_ROOT_NAME = 'SyncVault-backup';

/** The environment variables the uninstaller sets for the CLI. */
export const UNINSTALL_BACKUP_ENV = {
  /** `<ProgramData>\SyncVault-backup\<timestamp>` — chosen by the uninstaller, which names it in its dialog. */
  target: 'SV_UNINSTALL_BACKUP_DIR',
  /** The current user's `%APPDATA%\@syncvault\app`. */
  appDir: 'SV_UNINSTALL_APP_DIR',
  /** The current user's legacy `%APPDATA%\SyncVault`. */
  legacyDir: 'SV_UNINSTALL_LEGACY_DIR',
  /** ProgramData from the known-folder API (#207), never from the environment. */
  machineDir: 'SV_UNINSTALL_MACHINE_DIR',
  /** The version being uninstalled, for the manifest. */
  version: 'SV_UNINSTALL_VERSION',
} as const;

export type UninstallBackupLabel = 'app' | 'legacy-SyncVault' | 'service';

export interface UninstallBackupSource {
  label: UninstallBackupLabel;
  /** The folder that holds `syncvault.db`. */
  dataDir: string;
}

export interface UninstallBackupDeps {
  dir: AdminOnlyDirDeps;
  fileExists: (p: string) => boolean;
  /** Copy one file; must fail when `to` exists. */
  copyFile: (from: string, to: string) => Promise<void>;
  /** Create one folder (not recursive); must fail when it exists. */
  mkdir: (p: string) => Promise<void>;
  /** Remove a file or folder tree; never throws for a missing one. */
  rm: (p: string) => Promise<void>;
  /** Scrubbed snapshot of `dbFile` into `destDir`; returns the snapshot folder. */
  snapshot: (input: {
    dbFile: string;
    stagingDir: string;
    destDir: string;
    appVersion: string;
  }) => Promise<string>;
}

export interface UninstallBackupResult {
  /** nothing: no database found, nothing created. partial: some copies failed. */
  /**
   * `target-foreign` (#163): the backup root or its parent is owned by
   * someone other than SYSTEM / Administrators — nothing was written.
   */
  outcome: 'nothing' | 'done' | 'partial' | 'failed' | 'target-foreign';
  copies: Array<{ label: UninstallBackupLabel; backupDir: string }>;
  errors: string[];
}

const DB_FILE = 'syncvault.db';

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A target is `<absolute>\SyncVault-backup\<one plain name>`, nothing else. */
function targetProblem(target: string): string | null {
  if (target === '' || !path.isAbsolute(target)) return 'not an absolute path';
  if (/^[\\/]{2}/.test(target)) return 'a network path';
  if (path.normalize(target) !== target) return 'not a normalised path';
  if (!/^[\w.-]+$/.test(path.basename(target)) || /^\.+$/.test(path.basename(target))) {
    return 'not a plain folder name';
  }
  if (
    path.basename(path.dirname(target)).toLowerCase() !== UNINSTALL_BACKUP_ROOT_NAME.toLowerCase()
  ) {
    return `not directly below ${UNINSTALL_BACKUP_ROOT_NAME}`;
  }
  return null;
}

/** Copy `dbFile` (and the -wal with rows not yet checkpointed) into `dir`. */
async function copyRaw(dataDir: string, dir: string, deps: UninstallBackupDeps): Promise<string> {
  await deps.mkdir(dir);
  const dbFile = path.join(dir, DB_FILE);
  await deps.copyFile(path.join(dataDir, DB_FILE), dbFile);
  // Not the -shm: SQLite rebuilds the WAL index from the -wal on open.
  const wal = path.join(dataDir, `${DB_FILE}-wal`);
  if (deps.fileExists(wal)) await deps.copyFile(wal, `${dbFile}-wal`);
  return dbFile;
}

/**
 * Write a scrubbed copy of every source database that exists into the
 * administrator-only folder `target`. Never throws: every failure is in
 * `errors`, and the outcome says how far it got.
 */
export async function runUninstallBackup(
  input: { target: string; sources: readonly UninstallBackupSource[]; appVersion: string },
  deps: UninstallBackupDeps,
): Promise<UninstallBackupResult> {
  const present = input.sources.filter((s) => deps.fileExists(path.join(s.dataDir, DB_FILE)));
  if (present.length === 0) return { outcome: 'nothing', copies: [], errors: [] };

  const problem = targetProblem(input.target);
  if (problem !== null) {
    return { outcome: 'failed', copies: [], errors: [`${input.target}: ${problem}`] };
  }
  const target = input.target;
  try {
    prepareAdminOnlyDir(path.dirname(target), deps.dir);
    // Never an existing folder: whoever made it chose what is in it.
    if (deps.dir.exists(target)) throw new Error(`${target} already exists`);
    prepareAdminOnlyDir(target, deps.dir);
  } catch (err) {
    return {
      outcome: err instanceof ForeignOwnedAdminDirError ? 'target-foreign' : 'failed',
      copies: [],
      errors: [message(err)],
    };
  }

  const copies: UninstallBackupResult['copies'] = [];
  const errors: string[] = [];
  for (const source of present) {
    // Inside the locked folder, so it inherits the protected ACL.
    const raw = path.join(target, `.source-${source.label}`);
    try {
      const dbFile = await copyRaw(source.dataDir, raw, deps);
      const backupDir = await deps.snapshot({
        dbFile,
        stagingDir: target,
        destDir: path.join(target, source.label),
        appVersion: input.appVersion,
      });
      copies.push({ label: source.label, backupDir });
    } catch (err) {
      errors.push(`${source.label}: ${message(err)}`);
      await deps.rm(path.join(target, source.label)).catch(() => undefined);
    } finally {
      // The unscrubbed copy never outlives the run.
      await deps.rm(raw).catch((err: unknown) => {
        errors.push(`${source.label}: could not remove the raw copy: ${message(err)}`);
      });
    }
  }
  const outcome = errors.length === 0 ? 'done' : copies.length > 0 ? 'partial' : 'failed';
  return { outcome, copies, errors };
}

/**
 * The real `snapshot`: open the raw copy (never the live database) and hand
 * it to the config snapshot's scrub. The staging folder of
 * `createScrubbedBackup` is created inside `stagingDir`, the locked target.
 */
export async function scrubbedUninstallSnapshot(input: {
  dbFile: string;
  stagingDir: string;
  destDir: string;
  appVersion: string;
  logger: StructuredLogger;
}): Promise<string> {
  const { default: Sqlite } = await import('better-sqlite3');
  const db = new Sqlite(input.dbFile, { fileMustExist: true });
  try {
    const res = await createScrubbedBackup({
      db,
      dataDir: input.stagingDir,
      destDir: input.destDir,
      reason: 'uninstall',
      appVersion: input.appVersion,
      logger: input.logger,
    });
    return res.backupDir;
  } finally {
    db.close();
  }
}

/**
 * The databases to back up. The per-user folders come from the uninstaller
 * (its `$APPDATA`); the service's from its installed winsw XML, else from the
 * known-folder ProgramData the uninstaller passes — never from the
 * `ProgramData` variable the elevated uninstaller inherits from the user
 * (#207).
 */
/**
 * The data dir an installed service's winsw XML names EXPLICITLY
 * (`<env name="SYNCVAULT_DATA_DIR" …/>`), or null. Follow-up of #207: the
 * default install writes no such entry; a caller that needs the default
 * must take it from a trusted source (the uninstaller's known-folder
 * ProgramData), never from the elevated process's inherited environment.
 */
export function serviceDataDirFromWinswXml(xml: string): string | null {
  const entry = /<env\s+name="SYNCVAULT_DATA_DIR"\s+value="([^"]*)"\s*\/>/i.exec(xml);
  const value = entry?.[1]
    ?.replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  return value === undefined || value === '' ? null : value;
}

export function uninstallBackupSources(input: {
  env: NodeJS.ProcessEnv;
  installedServiceDataDir: string | null;
}): UninstallBackupSource[] {
  const absolute = (p: string | undefined): string | null =>
    p !== undefined && p !== '' && path.win32.isAbsolute(p) && !/^[\\/]{2}/.test(p) ? p : null;
  const sources: UninstallBackupSource[] = [];
  const app = absolute(input.env[UNINSTALL_BACKUP_ENV.appDir]);
  if (app !== null) sources.push({ label: 'app', dataDir: app });
  const legacy = absolute(input.env[UNINSTALL_BACKUP_ENV.legacyDir]);
  if (legacy !== null) sources.push({ label: 'legacy-SyncVault', dataDir: legacy });
  const machine = absolute(input.env[UNINSTALL_BACKUP_ENV.machineDir]);
  const service =
    input.installedServiceDataDir ??
    (machine === null ? null : path.win32.join(machine, 'SyncVault'));
  if (service !== null) sources.push({ label: 'service', dataDir: service });
  return sources;
}
