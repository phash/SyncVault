// ---------------------------------------------------------------------------
// SyncVault — Config Backup Service
// ---------------------------------------------------------------------------
// Snapshots the operational SQLite DB (jobs/runs/settings/undo) into a
// timestamped backup FOLDER (syncvault.db + manifest.json) using the
// better-sqlite3 online backup API — a consistent hot snapshot that does not
// require stopping the sync engine. Restore (static) swaps the DB file with
// the live handle already closed by the caller.
//
// NOT captured: OS-keyring secrets (keytar) — AI API keys etc. live in the OS
// keyring, not in the DB. The manifest records this caveat for the user.
// ---------------------------------------------------------------------------

import fssync from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import type { StructuredLogger } from '../logging/structured-logger.js';
import { ConfigBackupError } from '../models/errors.js';

const DB_FILE_NAME = 'syncvault.db';
export const KEYRING_NOTE =
  'OS-keyring secrets (e.g. AI API keys via keytar) are NOT part of this backup.';

export interface BackupManifest {
  appVersion: string;
  schemaVersion: number;
  createdAt: string;
  reason: string;
  dbFileName: string;
  sha256: string;
  keyringNote: string;
}

export interface BackupResult {
  backupDir: string;
  manifest: BackupManifest;
  sizeBytes: number;
}

export interface BackupEntry {
  backupDir: string;
  manifest: BackupManifest | null;
  createdAt: string;
  sizeBytes: number;
}

export interface RestoreResult {
  restoredFrom: string;
  preRestoreBackup: string | null;
}

/** Filesystem-safe timestamp `YYYYMMDD-HHMMSS`. */
function stamp(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

export class ConfigBackupService {
  constructor(
    private readonly db: Database.Database,
    private readonly logger: StructuredLogger,
  ) {}

  /** Create a consistent snapshot folder under `destDir`. */
  async createBackup(opts: {
    destDir: string;
    reason: string;
    appVersion: string;
  }): Promise<BackupResult> {
    const { destDir, reason, appVersion } = opts;
    const safeReason = reason.replace(/[^\w.-]/g, '_');
    const safeVer = appVersion.replace(/[^\w.-]/g, '_');
    const backupDir = path.join(destDir, `${safeReason}-${safeVer}-${stamp()}`);

    try {
      await fsp.mkdir(backupDir, { recursive: true });
      const dbDest = path.join(backupDir, DB_FILE_NAME);
      await this.db.backup(dbDest);

      // SyncVault tracks schema version in the `schema_version` table
      // (database.ts runMigrations: SELECT MAX(version)), NOT the user_version
      // pragma — which is never set, so reading it would record 0 on every
      // real DB. Read the table; guard for non-SyncVault DBs where it's absent.
      let schemaVersion = 0;
      try {
        const row = this.db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as
          | { ver: number | null }
          | undefined;
        schemaVersion = row?.ver ?? 0;
      } catch {
        schemaVersion = 0; // table absent (non-SyncVault DB) — record 0 rather than throw
      }
      const buf = await fsp.readFile(dbDest);
      const sha256 = createHash('sha256').update(buf).digest('hex');

      const manifest: BackupManifest = {
        appVersion,
        schemaVersion,
        createdAt: new Date().toISOString(),
        reason,
        dbFileName: DB_FILE_NAME,
        sha256,
        keyringNote: KEYRING_NOTE,
      };
      await fsp.writeFile(
        path.join(backupDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2),
        'utf-8',
      );

      this.logger.info('Config backup created', {
        backupDir,
        reason,
        sizeBytes: buf.length,
      });
      return { backupDir, manifest, sizeBytes: buf.length };
    } catch (err) {
      throw new ConfigBackupError('create', err instanceof Error ? err.message : String(err));
    }
  }

  /** List backup folders under `dir`, newest first (by manifest.createdAt, mtime fallback). */
  listBackups(dir: string): BackupEntry[] {
    if (!fssync.existsSync(dir)) return [];
    const entries: BackupEntry[] = [];
    for (const name of fssync.readdirSync(dir)) {
      const backupDir = path.join(dir, name);
      let st: fssync.Stats;
      try {
        st = fssync.statSync(backupDir);
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      const dbFile = path.join(backupDir, DB_FILE_NAME);
      if (!fssync.existsSync(dbFile)) continue;

      let manifest: BackupManifest | null = null;
      try {
        manifest = JSON.parse(
          fssync.readFileSync(path.join(backupDir, 'manifest.json'), 'utf-8'),
        ) as BackupManifest;
      } catch {
        manifest = null;
      }
      const sizeBytes = fssync.statSync(dbFile).size;
      entries.push({
        backupDir,
        manifest,
        createdAt:
          typeof manifest?.createdAt === 'string' ? manifest.createdAt : st.mtime.toISOString(),
        sizeBytes,
      });
    }
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Restore the DB at `dbPath` from `source` (a backup folder or a bare
   * syncvault.db). The CALLER must have closed any live DB handle on
   * `dbPath` first. The current DB (+ -wal/-shm) is renamed aside before the
   * snapshot is copied in, so a failed restore is recoverable.
   */
  static async restoreBackup(opts: {
    source: string;
    dbPath: string;
    logger: StructuredLogger;
  }): Promise<RestoreResult> {
    const { source, dbPath, logger } = opts;
    let preRestore: string | null = null;
    try {
      const st = await fsp.stat(source);
      const snapshot = st.isDirectory() ? path.join(source, DB_FILE_NAME) : source;
      if (!fssync.existsSync(snapshot)) {
        throw new ConfigBackupError('restore', `No ${DB_FILE_NAME} found at ${snapshot}`);
      }
      // Guard against restoring a file onto itself (would destroy the only copy).
      if (path.resolve(snapshot) === path.resolve(dbPath)) {
        throw new ConfigBackupError('restore', 'source and dbPath resolve to the same file');
      }

      // Validate the snapshot is a sound SQLite DB BEFORE any destructive step.
      const probe = new Database(snapshot, { readonly: true });
      try {
        const integrity = probe.pragma('integrity_check', { simple: true }) as string;
        if (integrity !== 'ok') {
          throw new ConfigBackupError('restore', `integrity_check failed: ${integrity}`);
        }
      } finally {
        probe.close();
      }

      // Move the current DB (+ WAL/SHM) aside.
      if (fssync.existsSync(dbPath)) {
        preRestore = `${dbPath}.pre-restore-${stamp()}`;
        await fsp.rename(dbPath, preRestore);
        for (const ext of ['-wal', '-shm']) {
          const side = `${dbPath}${ext}`;
          if (fssync.existsSync(side)) {
            try {
              await fsp.rename(side, `${preRestore}${ext}`);
            } catch {
              // Must NOT leave a stale WAL/SHM beside the new DB — SQLite would
              // replay it onto the restored file and corrupt it. Delete instead.
              await fsp.unlink(side).catch(() => undefined);
              logger.warn('restoreBackup: WAL/SHM rename failed; deleted to prevent stale replay', {
                side,
              });
            }
          }
        }
      }

      // Not atomic: a crash here leaves dbPath absent/truncated; preRestore is the
      // recovery artifact, and the catch below rolls dbPath back on any failure.
      await fsp.copyFile(snapshot, dbPath);
      logger.info('Config restored', { source: snapshot, dbPath, preRestore });
      return { restoredFrom: snapshot, preRestoreBackup: preRestore };
    } catch (err) {
      // Roll back so dbPath is never left absent/partial after a failed restore.
      if (preRestore && fssync.existsSync(preRestore)) {
        await fsp.rm(dbPath, { force: true }).catch(() => undefined);
        await fsp.rename(preRestore, dbPath).catch(() => undefined);
      }
      if (err instanceof ConfigBackupError) throw err;
      throw new ConfigBackupError('restore', err instanceof Error ? err.message : String(err));
    }
  }

  /** Keep the newest `keep` backups under `dir`; delete the rest. Returns removed dirs. */
  pruneBackups(dir: string, keep: number): string[] {
    const all = this.listBackups(dir);
    const toRemove = all.slice(Math.max(0, keep));
    for (const e of toRemove) {
      try {
        fssync.rmSync(e.backupDir, { recursive: true, force: true });
      } catch (err) {
        this.logger.warn('pruneBackups: failed to remove', {
          backupDir: e.backupDir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return toRemove.map((e) => e.backupDir);
  }
}
