// ---------------------------------------------------------------------------
// SyncVault — the snapshot scrub, runnable in a worker thread
// ---------------------------------------------------------------------------
// Review 2026-11-12 #167: the scrub ends in a VACUUM that rewrites the whole
// copy. Run inline it blocked the Electron main thread in embedded mode (the
// window froze, live progress stopped) and the service's event loop in
// service mode. `scrubbed-backup.ts` starts this module as a worker; its
// only imports are better-sqlite3 (context-aware, loads in workers) and
// worker_threads, so it also runs from `src/` under Node's type stripping.
// ---------------------------------------------------------------------------

import { isMainThread, parentPort, threadId, workerData } from 'node:worker_threads';
import Sqlite from 'better-sqlite3';

/** What the worker is asked to do. */
export interface ScrubJob {
  kind: 'syncvault-scrub';
  dbFile: string;
  /** Settings rows to delete (SENSITIVE_KEYS). */
  keys: readonly string[];
  /** Statements that blank legacy job credentials (#117), run only if `jobs` exists. */
  jobSql: readonly string[];
}

/** The worker's one answer. */
export type ScrubReply = { ok: true; threadId: number } | { ok: false; message: string };

/**
 * Remove the sensitive rows from a snapshot copy and rewrite the file so the
 * old pages are gone too. `DELETE` alone leaves the values readable in the
 * freelist; `VACUUM` rebuilds the file from live rows only. `journal_mode =
 * DELETE` first, so the copy is one self-contained file with no `-wal`
 * beside it to carry the old pages along.
 */
export function scrubSnapshotSync(job: Omit<ScrubJob, 'kind'>): void {
  const db = new Sqlite(job.dbFile);
  try {
    db.pragma('journal_mode = DELETE');
    const del = db.prepare('DELETE FROM settings WHERE key = ?');
    const hasJobs =
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'`).get() !==
      undefined;
    // WP10: registered shares stay (root, user name); their DPAPI password
    // blobs never leave the live database.
    const hasShares =
      db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'network_shares'`)
        .get() !== undefined;
    db.transaction(() => {
      for (const key of job.keys) del.run(key);
      if (hasJobs) for (const sql of job.jobSql) db.exec(sql);
      if (hasShares) db.exec('UPDATE network_shares SET secret_blob = NULL');
    })();
    db.exec('VACUUM');
  } finally {
    db.close();
  }
}

function isScrubJob(value: unknown): value is ScrubJob {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v['kind'] === 'syncvault-scrub' &&
    typeof v['dbFile'] === 'string' &&
    Array.isArray(v['keys']) &&
    Array.isArray(v['jobSql'])
  );
}

if (!isMainThread && parentPort !== null && isScrubJob(workerData)) {
  let reply: ScrubReply;
  try {
    scrubSnapshotSync(workerData);
    reply = { ok: true, threadId };
  } catch (err) {
    reply = { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  parentPort.postMessage(reply);
}
