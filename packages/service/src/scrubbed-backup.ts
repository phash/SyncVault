// ---------------------------------------------------------------------------
// SyncVault — config snapshots without credentials
// ---------------------------------------------------------------------------
// SEC-14 (review 2026-10-03): a config backup carries configuration, not
// credentials. The snapshot is written into a private staging folder next to
// the live DB (in service mode locked to SYSTEM + Administrators), every
// sensitive settings row is removed from the copy and the file is vacuumed,
// and only then is the result moved to where it was asked for.
//
// Review 2026-11-12 #122: the pre-update snapshot the app takes before an
// update went straight through `ConfigBackupService.createBackup` and kept
// the service token, the paired clients and the SMTP password. It now goes
// through the same path, and is pruned per kind: the newest
// {@link PRE_UPDATE_BACKUP_KEEP} pre-update snapshots are kept, manual ones
// are never pruned automatically.
// ---------------------------------------------------------------------------

import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import { ConfigBackupService, sha256File } from '@syncvault/core';
import type { BackupManifest, BackupResult, Database, StructuredLogger } from '@syncvault/core';
import { SENSITIVE_KEYS } from './settings-keys.js';

/** What the manifest tells a reader about the credentials that are missing. */
export const SECRETS_NOTE =
  'Credentials (service token, SMTP password, licence and API-key markers, FTP/SFTP job ' +
  'passwords and keys) are removed from this copy. After a restore the service issues a new ' +
  'token; re-enter the SMTP password.';

/**
 * Review 2026-11-12 #117: job rows saved before the FTP/SFTP adapters were
 * removed can still carry their credentials. The FTP schema requires a
 * `password` string, so it is blanked; SFTP's are optional and removed —
 * every row still parses after a restore.
 */
const JOB_CREDENTIAL_SCRUBS: readonly string[] = ['source', 'destination'].flatMap((col) => [
  `UPDATE jobs SET ${col} = json_set(${col}, '$.password', '') ` +
    `WHERE json_valid(${col}) AND json_extract(${col}, '$.type') = 'ftp' ` +
    `AND json_type(${col}, '$.password') IS NOT NULL`,
  `UPDATE jobs SET ${col} = json_remove(${col}, '$.password', '$.privateKey', '$.passphrase') ` +
    `WHERE json_valid(${col}) AND json_extract(${col}, '$.type') = 'sftp'`,
]);

/** Pre-update snapshots kept in the app's backups folder (#122). */
export const PRE_UPDATE_BACKUP_KEEP = 3;

/**
 * Remove every sensitive settings row (and legacy job credentials, #117)
 * from a snapshot copy and rewrite the file so the old pages are gone too.
 *
 * `DELETE` alone leaves the values readable in the freelist; `VACUUM`
 * rebuilds the file from live rows only. `journal_mode = DELETE` first, so
 * the copy is one self-contained file with no `-wal` beside it to carry the
 * old pages along.
 */
async function scrubSnapshot(dbFile: string): Promise<void> {
  const { default: Sqlite } = await import('better-sqlite3');
  const db = new Sqlite(dbFile);
  try {
    db.pragma('journal_mode = DELETE');
    const del = db.prepare('DELETE FROM settings WHERE key = ?');
    const hasJobs =
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'`).get() !==
      undefined;
    db.transaction(() => {
      for (const key of SENSITIVE_KEYS) del.run(key);
      if (hasJobs) for (const sql of JOB_CREDENTIAL_SCRUBS) db.exec(sql);
    })();
    db.exec('VACUUM');
  } finally {
    db.close();
  }
}

/** Move a directory, falling back to copy + remove across volumes. */
async function moveDir(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await fs.rm(from, { recursive: true, force: true });
  }
}

export interface ScrubbedBackupOptions {
  db: Database.Database;
  /** Folder of the live DB: the private staging folder is created in it. */
  dataDir: string;
  destDir: string;
  reason: string;
  appVersion: string;
  targetVersion?: string;
  logger: StructuredLogger;
  /**
   * Called with `destDir` after it was created; returns the folder to move
   * the snapshot into (the route re-validates it there, A-1).
   */
  afterMkdir?: (destDir: string) => string;
}

/** A config snapshot with every sensitive setting removed (SEC-14). */
export async function createScrubbedBackup(opts: ScrubbedBackupOptions): Promise<BackupResult> {
  let staging: string | undefined;
  try {
    staging = await fs.mkdtemp(path.join(opts.dataDir || os.tmpdir(), '.backup-staging-'));
    const svc = new ConfigBackupService(opts.db, opts.logger);
    const staged = await svc.createBackup({
      destDir: staging,
      reason: opts.reason,
      appVersion: opts.appVersion,
      ...(opts.targetVersion === undefined ? {} : { targetVersion: opts.targetVersion }),
    });

    const stagedDb = path.join(staged.backupDir, staged.manifest.dbFileName);
    await scrubSnapshot(stagedDb);
    // #193: streamed — never the whole database in memory.
    const scrubbed = await sha256File(stagedDb);
    const manifest: BackupManifest & { secretsNote: string } = {
      ...staged.manifest,
      sha256: scrubbed.sha256,
      secretsNote: SECRETS_NOTE,
    };
    await fs.writeFile(
      path.join(staged.backupDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2),
      'utf-8',
    );

    await fs.mkdir(opts.destDir, { recursive: true });
    const targetDir = opts.afterMkdir ? opts.afterMkdir(opts.destDir) : opts.destDir;
    const finalDir = path.join(targetDir, path.basename(staged.backupDir));
    await moveDir(staged.backupDir, finalDir);
    return { backupDir: finalDir, manifest, sizeBytes: scrubbed.sizeBytes };
  } finally {
    // Nothing of the unscrubbed snapshot may outlive the call, even on a
    // failure path.
    if (staging !== undefined) {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * The snapshot before an update installs: scrubbed, labelled with the
 * running and the target version, and only pre-update snapshots pruned.
 */
export async function createPreUpdateBackup(opts: {
  db: Database.Database;
  dataDir: string;
  destDir: string;
  appVersion: string;
  targetVersion?: string;
  logger: StructuredLogger;
}): Promise<BackupResult> {
  const result = await createScrubbedBackup({ ...opts, reason: 'pre-update' });
  new ConfigBackupService(opts.db, opts.logger).pruneBackups(opts.destDir, PRE_UPDATE_BACKUP_KEEP, {
    reason: 'pre-update',
  });
  return result;
}
