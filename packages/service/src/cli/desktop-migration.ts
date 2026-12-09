// ---------------------------------------------------------------------------
// SyncVault — read the desktop app's jobs for `service install` (WP7)
// ---------------------------------------------------------------------------
// Field feedback 2026-12 #4: the desktop app and the Windows service have
// separate databases. After `service install` the service had 0 jobs, and the
// app's jobs stayed unnoticed in `%APPDATA%\@syncvault\app\syncvault.db`.
//
// This module only READS the app's database — never migrated, never written,
// and without even the empty `-wal`/`-shm` a read-only SQLite open leaves. What it returns is the
// shape `syncvault export` writes (the jobs and workflows as the API returns
// them), so the CLI imports it through the same code as `syncvault import`:
// through the service's API, never by writing the service's database.
//
// Taken over: jobs, workflows and the app's STORED allowlist entries.
// Left behind: settings, tokens, run history, undo trash, the backup ledger.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  getDefaultAllowedRoots,
  JobRepository,
  LATEST_SCHEMA_VERSION,
  parseUncPath,
  WorkflowRepository,
  parseAllowedRootsFromSettings,
} from '@syncvault/core';
import type { Job, StructuredLogger, Workflow } from '@syncvault/core';
import { redactJobSecrets } from '../redact-job.js';
import { foldersNamed } from '../folder-rights.js';

/** What the app keeps and the service does not get. */
export interface LeftBehind {
  runs: number;
  undoItems: number;
  /** Backup ledger rows: the archives retention would prune. */
  backupArtifacts: number;
}

export interface DesktopConfig {
  /** The app database that was read. */
  dbPath: string;
  jobs: Job[];
  workflows: Workflow[];
  /** The app's stored allowlist; empty when it never stored one. */
  allowedRoots: string[];
  /**
   * Review B4: the list the app ENFORCES — the stored one, else the computed
   * defaults (Documents, Pictures, …) of the app user's home. The service's
   * default list is empty, so without these a migrated job on Documents
   * failed in the service.
   */
  effectiveRoots: string[];
  leftBehind: LeftBehind;
  /**
   * Review round 2 (R1): true when the database is not the installing
   * user's own app database (an explicit `--migrate-desktop-jobs=<path>`).
   * Such a database vouches for nothing: its jobs are imported, but its
   * allowlist is never applied and its folders are never granted without an
   * interactive confirmation; its `effectiveRoots` are empty.
   */
  foreign?: boolean;
}

export type DesktopDbRefusal = 'missing' | 'not-a-syncvault-db' | 'schema-too-new';

/** The app database cannot be taken over; nothing was read or changed. */
export class DesktopDbError extends Error {
  constructor(
    readonly reason: DesktopDbRefusal,
    readonly dbPath: string,
    detail?: string,
  ) {
    super(`${DESKTOP_DB_REFUSAL_TEXT[reason]}${detail !== undefined ? ` (${detail})` : ''}`);
    this.name = 'DesktopDbError';
  }
}

export const DESKTOP_DB_REFUSAL_TEXT: Record<DesktopDbRefusal, string> = {
  missing: 'no desktop app database there',
  'not-a-syncvault-db': 'not a SyncVault database',
  'schema-too-new':
    'the database comes from a newer SyncVault version — update SyncVault first, then retry',
};

function count(db: Database.Database, table: string): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    // An older schema without this table has nothing of that kind.
    return 0;
  }
}

/**
 * Read jobs, workflows and the stored allowlist from the desktop app's
 * database without writing anything to it. Throws {@link DesktopDbError}.
 */
export function readDesktopConfig(dbPath: string): DesktopConfig {
  if (!existsSync(dbPath)) throw new DesktopDbError('missing', dbPath);
  let db: Database.Database;
  try {
    db = openReadOnly(dbPath);
  } catch (err) {
    throw new DesktopDbError(
      'not-a-syncvault-db',
      dbPath,
      err instanceof Error ? err.message : String(err),
    );
  }
  try {
    let version: number;
    try {
      const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as
        { v: number | null } | undefined;
      version = row?.v ?? 0;
      db.prepare('SELECT 1 FROM jobs LIMIT 1').all();
      db.prepare('SELECT 1 FROM workflows LIMIT 1').all();
    } catch (err) {
      throw new DesktopDbError(
        'not-a-syncvault-db',
        dbPath,
        err instanceof Error ? err.message : String(err),
      );
    }
    if (version > LATEST_SCHEMA_VERSION) throw new DesktopDbError('schema-too-new', dbPath);

    // The same row readers the service uses: a damaged row is left out (and
    // reported by the repository), a removed FTP/SFTP location reads as
    // `unsupported` — which the service then refuses, entry by entry.
    const jobs = new JobRepository(db).findAll().map(redactJobSecrets);
    const workflows = new WorkflowRepository(db).findAll();
    const stored = db
      .prepare("SELECT value FROM settings WHERE key = 'file_path_allowed_roots'")
      .get() as { value: string } | undefined;
    const parsedRoots = parseAllowedRootsFromSettings(stored?.value, silentLogger);
    const allowedRoots = parsedRoots ?? [];
    // The app falls back to its defaults when nothing (valid) is stored —
    // the same function, for the home of the profile this database is in.
    const effectiveRoots = parsedRoots ?? getDefaultAllowedRoots(appUserHome(dbPath));
    return {
      dbPath,
      // Oldest first, so names that repeat keep the app's original first.
      jobs: [...jobs].reverse(),
      workflows: [...workflows].reverse(),
      allowedRoots,
      effectiveRoots,
      leftBehind: {
        runs: count(db, 'runs'),
        undoItems: count(db, 'undo_items'),
        backupArtifacts: count(db, 'backup_artifacts'),
      },
    };
  } finally {
    db.close();
  }
}

/**
 * The home of the profile `dbPath` belongs to: the folder above
 * `AppData\Roaming`; else this process's home (the default path, Linux).
 * Review round 2 (R1): only used for the installing user's OWN database — a
 * foreign one gets no effective roots at all (`chooseDesktopMigration`).
 */
export function appUserHome(dbPath: string): string {
  const parts = path.resolve(dbPath).split(/[\\/]/);
  for (let i = parts.length - 2; i > 0; i--) {
    if (parts[i]?.toLowerCase() === 'appdata' && parts[i + 1]?.toLowerCase() === 'roaming') {
      const home = parts.slice(0, i).join(path.sep);
      return home === '' ? path.sep : home;
    }
  }
  return os.homedir();
}

/** The 16-byte magic every SQLite 3 database file starts with. */
const SQLITE_MAGIC = 'SQLite format 3\0';

/**
 * Open the app database without writing anything next to it.
 *
 * Even `readonly: true` leaves an empty `-wal` and `-shm` beside a WAL-mode
 * database. After a clean app exit there is no `-wal`, so the whole database
 * is in the file: it is read into memory (its header switched from WAL to
 * rollback mode in the COPY — SQLite cannot open an in-memory WAL image) and
 * the file is never opened by SQLite at all. With a `-wal` present (the app
 * did not exit cleanly) its pages matter, and SQLite reads them in place —
 * read-only, with `fileMustExist`, next to side files that exist already.
 */
function openReadOnly(dbPath: string): Database.Database {
  if (existsSync(`${dbPath}-wal`)) {
    return new Database(dbPath, { readonly: true, fileMustExist: true });
  }
  const image = readFileSync(dbPath);
  if (image.subarray(0, 16).toString('latin1') !== SQLITE_MAGIC) {
    throw new Error('not an SQLite database');
  }
  // Bytes 18/19: file format write/read version, 2 = WAL, 1 = rollback journal.
  if (image[18] === 2) image[18] = 1;
  if (image[19] === 2) image[19] = 1;
  return new Database(image, { readonly: true });
}

/** A malformed stored allowlist is simply not taken over. */
const silentLogger: StructuredLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Every folder the app's jobs and workflows name. */
export function desktopConfigFolders(config: Pick<DesktopConfig, 'jobs' | 'workflows'>): string[] {
  return foldersNamed({ jobs: config.jobs, workflows: config.workflows });
}

/** What stays in the app database, in words — printed by `service install`. */
export function leftBehindLines(config: DesktopConfig): string[] {
  const { runs, undoItems, backupArtifacts } = config.leftBehind;
  const lines = [
    `Left in the app database (${config.dbPath}): its settings (e-mail, language, ...), ` +
      `its run history (${runs} run(s)) and its undo trash (${undoItems} item(s)).`,
  ];
  if (backupArtifacts > 0) {
    lines.push(
      `The backup ledger stays with the app too: the ${backupArtifacts} archive(s) earlier ` +
        'Sicherungen wrote are no longer pruned by retention — delete old ones by hand once ' +
        'the service has made its own.',
    );
  }
  // Review D7: a share's password is a DPAPI blob of the app user — the
  // service cannot read it, so shares are not taken over at all.
  const shares = new Map<string, string>();
  for (const folder of desktopConfigFolders(config)) {
    const parsed = parseUncPath(folder);
    if (parsed.ok && !shares.has(parsed.value.key)) shares.set(parsed.value.key, parsed.value.root);
  }
  if (shares.size > 0) {
    lines.push(
      `Network shares and their passwords are not taken over: the jobs on ${[...shares.values()].join(', ')} ` +
        'fail until each share is registered in the service — SyncVault app › Settings › ' +
        'Folders & access › Network shares (user name and password).',
    );
  }
  return lines;
}
