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
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { SENSITIVE_KEYS } from './settings-keys.js';
import { scrubSnapshotSync, type ScrubJob, type ScrubReply } from './scrubbed-backup-worker.js';

/** What the manifest tells a reader about the credentials that are missing. */
export const SECRETS_NOTE =
  'Credentials (service token, SMTP password, licence and API-key markers, FTP/SFTP job ' +
  'passwords and keys, network share passwords) are removed from this copy. After a restore ' +
  'the service issues a new token; re-enter the SMTP password and the network share passwords.';

/**
 * Review 2026-11-12 #117: job rows saved before the FTP/SFTP adapters were
 * removed can still carry their credentials. The FTP schema required a
 * `password` string, so it is blanked; SFTP's were optional and are removed.
 * Kept after the schemas went (field feedback 2026-12): the rows are still
 * in old databases, and a snapshot must not carry their secrets.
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

/** Prefix of the private folder `createScrubbedBackup` stages a snapshot in. */
const STAGING_PREFIX = '.backup-staging-';

/**
 * The scrub (sensitive settings rows, legacy job credentials, VACUUM) in a
 * worker thread (review 2026-11-12 #167), so the VACUUM of a large copy no
 * longer freezes the app's main thread or the service's event loop.
 * Resolves with the worker's thread id. A worker that cannot even start
 * (its module or the native SQLite binding not loadable there) falls back to
 * the same scrub inline — slower, never less scrubbed. A scrub that failed
 * in the worker rejects.
 */
export function scrubSnapshotOffThread(dbFile: string): Promise<{ threadId: number }> {
  const job: ScrubJob = {
    kind: 'syncvault-scrub',
    dbFile,
    keys: [...SENSITIVE_KEYS],
    jobSql: JOB_CREDENTIAL_SCRUBS,
  };
  const inline = (): { threadId: number } => {
    scrubSnapshotSync(job);
    return { threadId: 0 };
  };
  // Beside this module, with its own extension: dist/*.js when built, src/*.ts
  // under the specs (Node strips the types).
  const self = fileURLToPath(import.meta.url);
  const workerFile = path.join(path.dirname(self), `scrubbed-backup-worker${path.extname(self)}`);
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(workerFile, { workerData: job });
    } catch {
      resolve(inline());
      return;
    }
    let answered = false;
    worker.once('message', (reply: ScrubReply) => {
      answered = true;
      if (reply.ok) resolve({ threadId: reply.threadId });
      else reject(new Error(`Scrubbing the snapshot failed: ${reply.message}`));
    });
    worker.once('error', () => {
      if (answered) return;
      answered = true;
      try {
        resolve(inline());
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    worker.once('exit', (code) => {
      if (answered) return;
      answered = true;
      reject(new Error(`The snapshot scrub ended without an answer (exit ${code})`));
    });
  });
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
  /** The scrub of the staged copy; a seam for tests (default: in a worker, #167). */
  scrub?: (dbFile: string) => Promise<unknown>;
}

/** A config snapshot with every sensitive setting removed (SEC-14). */
export async function createScrubbedBackup(opts: ScrubbedBackupOptions): Promise<BackupResult> {
  let staging: string | undefined;
  try {
    staging = await fs.mkdtemp(path.join(opts.dataDir || os.tmpdir(), STAGING_PREFIX));
    const svc = new ConfigBackupService(opts.db, opts.logger);
    const staged = await svc.createBackup({
      destDir: staging,
      reason: opts.reason,
      appVersion: opts.appVersion,
      ...(opts.targetVersion === undefined ? {} : { targetVersion: opts.targetVersion }),
    });

    const stagedDb = path.join(staged.backupDir, staged.manifest.dbFileName);
    await (opts.scrub ?? scrubSnapshotOffThread)(stagedDb);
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
 * Review 2026-11-12 #166: `createScrubbedBackup` removes its staging folder
 * on every path it returns or throws through — but not when the process is
 * killed. Such a folder holds the UNSCRUBBED snapshot (token, SMTP password)
 * for good. Run at start: removes staging folders in `dataDir` older than
 * `minAgeMs` (a running backup keeps its own). Real folders only — a link
 * named like one is left alone and never followed. Returns the removed names.
 */
export async function sweepStagingLeftovers(
  dataDir: string,
  logger: StructuredLogger,
  opts: { now?: number; minAgeMs?: number } = {},
): Promise<string[]> {
  if (dataDir === '') return [];
  const now = opts.now ?? Date.now();
  const minAgeMs = opts.minAgeMs ?? 10 * 60 * 1000;
  const removed: string[] = [];
  for (const name of await fs.readdir(dataDir)) {
    if (!name.startsWith(STAGING_PREFIX)) continue;
    const full = path.join(dataDir, name);
    try {
      const st = await fs.lstat(full);
      if (!st.isDirectory() || now - st.mtimeMs < minAgeMs) continue;
      await fs.rm(full, { recursive: true, force: true });
      removed.push(name);
      logger.info('Removed the staging folder of an interrupted config backup', { folder: name });
    } catch (err) {
      logger.warn('Could not remove the staging folder of an interrupted config backup', {
        folder: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return removed;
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
