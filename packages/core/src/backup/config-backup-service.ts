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
