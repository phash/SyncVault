import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  DatabaseAccessError,
  DatabaseCorruptError,
  DatabaseTooNewError,
  type DatabaseAccessCode,
} from '../models/errors.js';
import { availableBytes } from '../models/free-space.js';

export type { Database };

const TABLE_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    type TEXT NOT NULL CHECK(type IN ('backup','sync-one','sync-two')),
    source JSON NOT NULL,
    destination JSON NOT NULL,
    triggers JSON NOT NULL,
    filters JSON NOT NULL,
    options JSON NOT NULL,
    enabled INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
    status TEXT CHECK(status IN ('running','success','warning','error','cancelled')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    files_scanned INTEGER DEFAULT 0,
    files_copied INTEGER DEFAULT 0,
    files_deleted INTEGER DEFAULT 0,
    files_skipped INTEGER DEFAULT 0,
    bytes_total INTEGER DEFAULT 0,
    error_message TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
    level TEXT CHECK(level IN ('debug','info','warn','error')),
    message TEXT NOT NULL,
    file_path TEXT,
    timestamp INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS undo_items (
    id TEXT PRIMARY KEY,
    run_id TEXT REFERENCES runs(id),
    original_path TEXT NOT NULL,
    backup_path TEXT NOT NULL,
    action TEXT CHECK(action IN ('overwrite','delete')),
    size INTEGER,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

const V3_MIGRATIONS: string[] = [
  // Recreate undo_items with ON DELETE CASCADE on run_id
  // (original table was missing CASCADE, causing FK violations when deleting jobs)
  `CREATE TABLE IF NOT EXISTS undo_items_new (
    id TEXT PRIMARY KEY,
    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
    original_path TEXT NOT NULL,
    backup_path TEXT NOT NULL,
    action TEXT CHECK(action IN ('overwrite','delete')),
    size INTEGER,
    expires_at INTEGER NOT NULL
  )`,
  `INSERT OR IGNORE INTO undo_items_new SELECT * FROM undo_items`,
  `DROP TABLE IF EXISTS undo_items`,
  `ALTER TABLE undo_items_new RENAME TO undo_items`,
];

const V2_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    steps_json TEXT NOT NULL,
    edges_json TEXT NOT NULL,
    triggers_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

const V4_MIGRATIONS: string[] = [
  // Add 'skipped' to runs status CHECK constraint
  // SQLite doesn't support ALTER CHECK, so recreate the table
  `CREATE TABLE IF NOT EXISTS runs_new (
    id TEXT PRIMARY KEY,
    job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
    status TEXT CHECK(status IN ('running','success','warning','error','cancelled','skipped')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    files_scanned INTEGER DEFAULT 0,
    files_copied INTEGER DEFAULT 0,
    files_deleted INTEGER DEFAULT 0,
    files_skipped INTEGER DEFAULT 0,
    bytes_total INTEGER DEFAULT 0,
    error_message TEXT
  )`,
  `INSERT OR IGNORE INTO runs_new SELECT * FROM runs`,
  `DROP TABLE IF EXISTS runs`,
  `ALTER TABLE runs_new RENAME TO runs`,
];

const V5_MIGRATIONS: string[] = [
  // Add 'paused' to runs status CHECK + remaining_plan column
  `CREATE TABLE IF NOT EXISTS runs_new (
    id TEXT PRIMARY KEY,
    job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
    status TEXT CHECK(status IN ('running','success','warning','error','cancelled','skipped','paused')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    files_scanned INTEGER DEFAULT 0,
    files_copied INTEGER DEFAULT 0,
    files_deleted INTEGER DEFAULT 0,
    files_skipped INTEGER DEFAULT 0,
    bytes_total INTEGER DEFAULT 0,
    error_message TEXT,
    remaining_plan TEXT
  )`,
  `INSERT OR IGNORE INTO runs_new (id,job_id,status,started_at,finished_at,files_scanned,files_copied,files_deleted,files_skipped,bytes_total,error_message)
   SELECT id,job_id,status,started_at,finished_at,files_scanned,files_copied,files_deleted,files_skipped,bytes_total,error_message FROM runs`,
  `DROP TABLE IF EXISTS runs`,
  `ALTER TABLE runs_new RENAME TO runs`,
];

const V7_MIGRATIONS: string[] = [
  // Perf audit (2026-05) C2: every hot query below was a full table scan +
  // in-memory sort because the schema declared no indexes beyond PKs. These
  // cover the exact WHERE/ORDER BY clauses in LogRepository / RunRepository /
  // UndoRepository. The composite (run_id, timestamp, id) is a *covering*
  // index for the run-detail log query — SQLite serves both the filter and
  // the ORDER BY from the index with no separate sort step.
  `CREATE INDEX IF NOT EXISTS idx_logs_run_id_ts ON logs(run_id, timestamp, id)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_job_started ON runs(job_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_undo_run_id ON undo_items(run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_undo_expires ON undo_items(expires_at)`,
];

const V8_MIGRATIONS: string[] = [
  // DB-01 (v0.5.x): findLatestByJobIdAndStatus filters (job_id, status) and
  // orders by started_at DESC. idx_runs_job_started covers job_id + order but
  // applies `status` as a row-by-row residual filter — O(runs-per-job) on the
  // hot resume/scheduler path for a job with thousands of historical runs.
  // This composite serves the filter AND the order from one index seek.
  `CREATE INDEX IF NOT EXISTS idx_runs_job_status_started ON runs(job_id, status, started_at DESC)`,
];

const V9_MIGRATIONS: string[] = [
  // Sicherung (v0.9): the ledger of backup artifacts a workflow produced.
  // Retention deletes ONLY what is recorded here — never a filename glob —
  // so a stranger's file in the destination folder is structurally safe.
  //
  // `dest_dir` is stored per row rather than read from the step config at
  // prune time: if the user later re-points the job, old artifacts must not
  // fall under the new destination's guard.
  //
  // Deliberately NO foreign key to `workflows`: deleting a job must not
  // cascade away the record of backups that still sit on disk. Orphan rows
  // are harmless; lost backups are not.
  `CREATE TABLE IF NOT EXISTS backup_artifacts (
    id           TEXT PRIMARY KEY,
    workflow_id  TEXT NOT NULL,
    run_id       TEXT NOT NULL,
    path         TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK(kind IN ('archive','directory')),
    name_prefix  TEXT NOT NULL,
    dest_dir     TEXT NOT NULL,
    size         INTEGER NOT NULL,
    created_at   INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_backup_artifacts_wf_created
     ON backup_artifacts(workflow_id, created_at DESC)`,
  // Two rows for one path would make the retention counter miscount.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_backup_artifacts_path
     ON backup_artifacts(path)`,
];

/**
 * V11 (0.10.4 §A.1): a run belongs to a job OR to a workflow (a Sicherung) —
 * exactly one of the two. Until 0.10.3 a workflow run had no row at all, so a
 * Sicherung that failed every night was visible nowhere.
 *
 * `workflow_id` deliberately has NO foreign key, like
 * `backup_artifacts.workflow_id`: deleting a workflow removes its runs on an
 * explicit path (`WorkflowRepository.delete`), so nothing cascades that the
 * code did not ask for. A V4/V5-style rebuild (explicit column list, DROP,
 * RENAME): SQLite cannot drop NOT NULL-ness or add a table CHECK in place.
 * DROP TABLE takes the V7/V8 indexes with it; `V11_RUNS_INDEXES` recreates
 * them.
 */
const V11_RUNS_REBUILD: string[] = [
  // A run whose job is gone has no owner the CHECK could accept. The app
  // cannot produce one (deleting a job cascades), only a hand-edited database
  // can — so it is dropped explicitly, WITH its log and undo rows. Copying it
  // would fail the CHECK; leaving its dependents would be a dangling
  // reference, which the foreign_key_check in `migrateInTransaction` answers
  // with a rollback and a service that refuses to start.
  `DELETE FROM logs WHERE run_id IN (SELECT id FROM runs WHERE job_id IS NULL)`,
  `DELETE FROM undo_items WHERE run_id IN (SELECT id FROM runs WHERE job_id IS NULL)`,
  `DELETE FROM runs WHERE job_id IS NULL`,
  `CREATE TABLE runs_new (
    id TEXT PRIMARY KEY,
    job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
    workflow_id TEXT,
    status TEXT CHECK(status IN ('running','success','warning','error','cancelled','skipped','paused')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    files_scanned INTEGER DEFAULT 0,
    files_copied INTEGER DEFAULT 0,
    files_deleted INTEGER DEFAULT 0,
    files_skipped INTEGER DEFAULT 0,
    bytes_total INTEGER DEFAULT 0,
    error_message TEXT,
    remaining_plan TEXT,
    CHECK ((job_id IS NULL) <> (workflow_id IS NULL))
  )`,
  `INSERT INTO runs_new (id,job_id,workflow_id,status,started_at,finished_at,files_scanned,files_copied,files_deleted,files_skipped,bytes_total,error_message,remaining_plan)
   SELECT id,job_id,NULL,status,started_at,finished_at,files_scanned,files_copied,files_deleted,files_skipped,bytes_total,error_message,remaining_plan FROM runs`,
  `DROP TABLE runs`,
  `ALTER TABLE runs_new RENAME TO runs`,
];

/** Every index on `runs`: the V7/V8 ones the rebuild dropped, plus the workflow history's. */
const V11_RUNS_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_runs_job_started ON runs(job_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_job_status_started ON runs(job_id, status, started_at DESC)`,
  // `GET /api/workflows/:id/runs` and "last run" per Sicherung.
  `CREATE INDEX IF NOT EXISTS idx_runs_workflow_started ON runs(workflow_id, started_at DESC)`,
];

/**
 * V10 (CORE-18): the `drive-connect` trigger was accepted by the schema but
 * never wired to anything — a job the user believed ran on USB plug-in never
 * ran. The trigger type is removed; strip it from stored jobs and workflows
 * so the next save of such a job does not 400 on a trigger the user cannot
 * see. Done in JS rather than json_each SQL so a malformed row is skipped
 * instead of aborting the whole migration.
 */
function stripRemovedTriggers(db: Database.Database, table: string, column: string): void {
  const rows = db.prepare(`SELECT id, ${column} AS triggers FROM ${table}`).all() as Array<{
    id: string;
    triggers: string;
  }>;
  const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.triggers);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const kept = parsed.filter(
      (t: unknown) =>
        !(typeof t === 'object' && t !== null && 'type' in t && t.type === 'drive-connect'),
    );
    if (kept.length !== parsed.length) update.run(JSON.stringify(kept), row.id);
  }
}

function hasTable(db: Database.Database, table: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((c) => c.name === column);
}

/**
 * V11, idempotent on purpose: a database that lost its `schema_version` row
 * (or the CORE-18 spec, which re-runs V10 and up) already has the new
 * columns, and `ALTER TABLE … ADD COLUMN` fails on a second pass.
 */
function migrateV11(db: Database.Database): void {
  if (!hasColumn(db, 'runs', 'workflow_id')) {
    for (const sql of V11_RUNS_REBUILD) db.exec(sql);
  }
  for (const sql of V11_RUNS_INDEXES) db.exec(sql);
  // §C: the archive's SHA-256 as read back from the destination. NULL for
  // every row written before, and for unpacked backups.
  if (!hasColumn(db, 'backup_artifacts', 'sha256')) {
    db.exec('ALTER TABLE backup_artifacts ADD COLUMN sha256 TEXT');
  }
}

/** The schema version the newest migration below produces. */
export const LATEST_SCHEMA_VERSION = 19;

/**
 * The last migration that rebuilds a table (DROP TABLE + RENAME with foreign
 * keys off): V3–V5 and V11. Only those can leave a dangling reference, so
 * only an upgrade from below this version runs foreign_key_check (review
 * 2026-11-12 #89). A future rebuild migration MUST raise this.
 */
const LAST_REBUILD_SCHEMA_VERSION = 11;

function runMigrations(db: Database.Database): void {
  // CORE-8: V3–V5 and V11 rebuild tables via DROP TABLE + RENAME. With foreign keys
  // enforced, `DROP TABLE runs` is an implicit `DELETE FROM runs` that fires
  // ON DELETE CASCADE into logs and undo_items — upgrading a v3 install wiped
  // every run log and undo record. This is the procedure from SQLite's own
  // "making other kinds of table schema changes" docs: FKs off OUTSIDE the
  // transaction (the pragma is a no-op inside one), rebuild, verify with
  // foreign_key_check before commit, then FKs back on.
  const fkWasOn = (db.pragma('foreign_keys', { simple: true }) as number) === 1;
  db.pragma('foreign_keys = OFF');
  try {
    migrateInTransaction(db);
  } finally {
    if (fkWasOn) db.pragma('foreign_keys = ON');
  }
}

function migrateInTransaction(db: Database.Database): void {
  db.transaction(() => {
    // Create schema_version tracking table
    db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)`);

    const row = db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as
      { ver: number | null } | undefined;
    const currentVersion = row?.ver ?? 0;
    // Review 2026-11-12 #194: a schema from a newer SyncVault is never run on
    // or migrated. Thrown before any write, so the transaction leaves the
    // file as it was (the CREATE above is a no-op on such a database).
    if (currentVersion > LATEST_SCHEMA_VERSION) {
      throw new DatabaseTooNewError(currentVersion, LATEST_SCHEMA_VERSION);
    }
    // foreign_key_check scans every table — with millions of per-file log
    // rows that is seconds on the startup path (1.5 s budget). Only when a
    // table REBUILD runs (regression review 2026-10-03, #89): the additive
    // steps (ADD COLUMN, UPDATE, CREATE INDEX) cannot add a violation.
    const rebuilding = currentVersion < LAST_REBUILD_SCHEMA_VERSION;

    // Violations that predate this upgrade (hand-edited DB, an old bug) must
    // not brick startup — only a rebuild that ADDS violations rolls back.
    const violationsBefore = rebuilding ? (db.pragma('foreign_key_check') as unknown[]).length : 0;

    // Version 1: create all initial tables
    if (currentVersion < 1) {
      for (const sql of TABLE_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(1);
    }

    // Version 2: add workflows table
    if (currentVersion < 2) {
      for (const sql of V2_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(2);
    }

    // Version 3: fix undo_items FK — add ON DELETE CASCADE for run_id
    if (currentVersion < 3) {
      for (const sql of V3_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(3);
    }

    // Version 4: add 'skipped' to runs status CHECK constraint
    if (currentVersion < 4) {
      for (const sql of V4_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(4);
    }

    // Version 5: add 'paused' to runs status CHECK + remaining_plan column
    if (currentVersion < 5) {
      for (const sql of V5_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(5);
    }

    // Version 6: add known_hosts table for SFTP TOFU host key verification (SEC-H1)
    if (currentVersion < 6) {
      db.exec(
        'CREATE TABLE IF NOT EXISTS known_hosts (' +
          '  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
          '  host TEXT NOT NULL,' +
          '  port INTEGER NOT NULL,' +
          '  fingerprint TEXT NOT NULL,' +
          '  key_type TEXT NOT NULL,' +
          '  approved_at INTEGER NOT NULL,' +
          '  UNIQUE(host, port)' +
          ')',
      );
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(6);
    }

    // Version 7: add performance indexes for the hot Logs/Runs/Undo queries
    if (currentVersion < 7) {
      for (const sql of V7_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(7);
    }

    // Version 8: composite (job_id, status, started_at) index for
    // findLatestByJobIdAndStatus (DB-01)
    if (currentVersion < 8) {
      for (const sql of V8_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(8);
    }

    // Version 9: add backup_artifacts ledger for Sicherung retention
    if (currentVersion < 9) {
      for (const sql of V9_MIGRATIONS) {
        db.exec(sql);
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(9);
    }

    // Version 10: drop the never-implemented drive-connect trigger (CORE-18)
    if (currentVersion < 10) {
      stripRemovedTriggers(db, 'jobs', 'triggers');
      stripRemovedTriggers(db, 'workflows', 'triggers_json');
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(10);
    }

    // Version 11: a run belongs to a job OR a workflow (0.10.4 §A.1); the
    // backup ledger gets the archive hash (§C)
    if (currentVersion < 11) {
      migrateV11(db);
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(11);
    }

    // Version 12: the bytes behind a run's average speed. A plain ALTER —
    // existing rows keep NULL (no figure was recorded for them).
    if (currentVersion < 12) {
      if (!hasColumn(db, 'runs', 'throughput_bytes')) {
        db.exec('ALTER TABLE runs ADD COLUMN throughput_bytes INTEGER');
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(12);
    }

    // Version 13 (review 2026-11-12 #53): stable codes beside the English
    // diagnostic text — a log line's code (SEVENZIP_NOT_FOUND …) and a run's
    // reason code (RUN_CANCELLED …), so the history can say them in the
    // user's language. Plain ALTERs; existing rows keep NULL.
    if (currentVersion < 13) {
      // `hasTable`: a partial schema (a hand-made DB, the migration specs'
      // seeds) may lack a table — there is nothing to extend then.
      if (hasTable(db, 'logs') && !hasColumn(db, 'logs', 'code')) {
        db.exec('ALTER TABLE logs ADD COLUMN code TEXT');
      }
      if (hasTable(db, 'runs') && !hasColumn(db, 'runs', 'error_code')) {
        db.exec('ALTER TABLE runs ADD COLUMN error_code TEXT');
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(13);
    }

    // Version 14: when an undo entry was written. The retention settings
    // judged an entry by its run's start, and a resumed run keeps its first
    // start — the restore copies its resumed pass wrote were purged at once
    // as "older than the age limit". Existing rows keep NULL and fall back to
    // the run start.
    if (currentVersion < 14) {
      if (hasTable(db, 'undo_items') && !hasColumn(db, 'undo_items', 'created_at')) {
        db.exec('ALTER TABLE undo_items ADD COLUMN created_at INTEGER');
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(14);
    }

    // Version 15 (review 2026-11-12 #14): the write time is filled in once from
    // the run start — the fallback the retention queries used to compute per
    // row with a join — and indexed. Before, the age sweep and the Undo page
    // scanned all of undo_items joined with runs at every engine start and
    // after every run. A row without a run stays NULL (never purged by age,
    // as before). Not in the base index list: that runs before the V14
    // column exists on an upgraded database.
    if (currentVersion < 15) {
      if (hasTable(db, 'undo_items') && hasColumn(db, 'undo_items', 'created_at')) {
        if (hasTable(db, 'runs')) {
          db.exec(
            `UPDATE undo_items
                SET created_at = (SELECT started_at FROM runs WHERE runs.id = undo_items.run_id)
              WHERE created_at IS NULL`,
          );
        }
        db.exec('CREATE INDEX IF NOT EXISTS idx_undo_created ON undo_items(created_at)');
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(15);
    }

    // Version 16 (review 2026-11-12 #15): when a run was paused. A pause lifts
    // itself 24 h later; an automatic start then runs the job again. A pause
    // from before this version has no start on record and counts from the
    // upgrade — never from the run start, which could lift it at once.
    if (currentVersion < 16) {
      if (hasTable(db, 'runs')) {
        if (!hasColumn(db, 'runs', 'paused_at')) {
          db.exec('ALTER TABLE runs ADD COLUMN paused_at INTEGER');
        }
        db.prepare(
          `UPDATE runs SET paused_at = ? WHERE status = 'paused' AND paused_at IS NULL`,
        ).run(Date.now());
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(16);
    }

    // Version 17 (review 2026-11-12 #58): the values of a coded log line
    // (JSON object), so the run log can tell "Schritt 2/3 fertig" in the
    // user's language. The English message stays as it was.
    if (currentVersion < 17) {
      if (hasTable(db, 'logs') && !hasColumn(db, 'logs', 'params')) {
        db.exec('ALTER TABLE logs ADD COLUMN params TEXT');
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(17);
    }

    // Version 18 (WP10): registered network shares. `unc_root` is the share
    // as the user wrote it, `unc_key` its comparison form (lower-cased), and
    // `secret_blob` the password protected with Windows DPAPI for the account
    // the engine runs as. A config table: no foreign keys, nothing on disk it
    // describes — snapshots take it WITHOUT `secret_blob` (scrubbed), and the
    // history prune never touches it.
    if (currentVersion < 18) {
      db.exec(`CREATE TABLE IF NOT EXISTS network_shares (
        id TEXT PRIMARY KEY,
        unc_root TEXT NOT NULL,
        unc_key TEXT NOT NULL UNIQUE,
        username TEXT,
        secret_blob TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(18);
    }

    // Version 19 (review A4 / D3+): the account (SID) whose DPAPI scope
    // protected `secret_blob`. NULL for rows written before (unknown). A run
    // under another account fails with NETWORK_SHARE_SECRET_UNREADABLE before
    // trying, and `service reconfigure` names the shares whose password must
    // be entered again after the switch to the virtual account.
    if (currentVersion < 19) {
      if (hasTable(db, 'network_shares') && !hasColumn(db, 'network_shares', 'secret_scope')) {
        db.exec('ALTER TABLE network_shares ADD COLUMN secret_scope TEXT');
      }
      db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(19);
    }

    // A rebuild that left a dangling reference must roll back, not commit a
    // database whose cascades no longer line up.
    const violationsAfter = rebuilding ? (db.pragma('foreign_key_check') as unknown[]).length : 0;
    if (violationsAfter > violationsBefore) {
      throw new Error(
        `Schema migration added ${violationsAfter - violationsBefore} foreign key violation(s); rolled back`,
      );
    }
  })();
}

/**
 * Review 2026-11-12 #191: run `fn` in a transaction committed under
 * `synchronous = FULL`, so the commit fsyncs the WAL — and with it every
 * earlier NORMAL commit. For rows that describe state on disk (an archive in
 * the destination, a file in the undo trash, a run's outcome). The pragma is
 * per connection and goes back to NORMAL even when `fn` throws. Inside an
 * open transaction it only runs `fn`: the outer commit decides, and the
 * pragma must not change mid-transaction.
 */
export function durableWrite<T>(db: Database.Database, fn: () => T): T {
  if (db.inTransaction) return fn();
  db.pragma('synchronous = FULL');
  try {
    return db.transaction(fn)();
  } finally {
    db.pragma('synchronous = NORMAL');
  }
}

/**
 * SQLite result codes that mean the file is damaged or is no database (#99).
 * Extended codes (`SQLITE_CORRUPT_INDEX` …) are matched by prefix.
 *
 * Review 2026-11-12 #30: SQLITE_CANTOPEN is NOT damage — a folder that is not
 * there yet, a redirected AppData not yet available at logon, a virus scanner
 * holding the file. Calling it damaged offered to restore an old snapshot
 * over a healthy file.
 */
const UNUSABLE_DB_CODES = ['SQLITE_CORRUPT', 'SQLITE_NOTADB'] as const;

/**
 * Review 2026-11-12 #30 / #170: failures outside the file, by SQLite code
 * prefix, and what the app tells the user about them.
 */
const ACCESS_DB_CODES: ReadonlyArray<readonly [string, DatabaseAccessCode]> = [
  ['SQLITE_CANTOPEN', 'DB_UNAVAILABLE'],
  ['SQLITE_BUSY', 'DB_UNAVAILABLE'],
  ['SQLITE_LOCKED', 'DB_UNAVAILABLE'],
  // A permission problem: waiting never helps, checking the rights does.
  ['SQLITE_PERM', 'DB_READONLY'],
  ['SQLITE_FULL', 'DB_DISK_FULL'],
  ['SQLITE_READONLY', 'DB_READONLY'],
  ['SQLITE_IOERR', 'DB_IO'],
];

function sqliteCodeOf(err: unknown): string | null {
  return err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : null;
}

function isUnusableDbError(err: unknown): err is Error & { code: string } {
  const code = sqliteCodeOf(err);
  return code !== null && UNUSABLE_DB_CODES.some((c) => code.startsWith(c));
}

function accessCodeOf(err: unknown): DatabaseAccessCode | null {
  const code = sqliteCodeOf(err);
  if (code === null) return null;
  return ACCESS_DB_CODES.find(([prefix]) => code.startsWith(prefix))?.[1] ?? null;
}

/** A file database, as opposed to `:memory:` or an anonymous temp one. */
function isFileDb(dbPath: string): boolean {
  return dbPath !== ':memory:' && dbPath !== '';
}

/**
 * Review 2026-11-12 #99: SQLite finds damage lazily — a broken data page
 * (logs, runs) lets the open succeed and fails a run's write hours later.
 * `quick_check` reads every page once at start. It skips the index-versus-
 * table comparison of `integrity_check`, which made it about 30 % faster
 * (measured: 211 MB / 1 M log rows, warm cache — 0.65 s against 0.93 s);
 * the run and log pruning (#37) keeps the file far below that size.
 */
function assertHealthy(db: Database.Database, dbPath: string): void {
  const result = db.pragma('quick_check', { simple: true });
  if (result !== 'ok') {
    throw new DatabaseCorruptError(dbPath, `quick_check: ${String(result)}`);
  }
}

/** Beside the database: what a clean shutdown left (follow-up of #99). */
function cleanMarkerPath(dbPath: string): string {
  return `${dbPath}.clean-shutdown`;
}

interface FileIdentity {
  size: number;
  mtimeMs: number;
  ino: number;
}

function identityOf(dbPath: string): FileIdentity | null {
  try {
    const st = fs.statSync(dbPath);
    return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
  } catch {
    return null;
  }
}

/**
 * Follow-up of #99: record that `dbPath` was closed cleanly. Call it right
 * after the LAST handle was closed. Nothing is recorded while a WAL file is
 * left (another handle, or a checkpoint that did not finish). Best effort: a
 * failure only means the next start runs the full check.
 */
export function markCleanShutdown(dbPath: string): void {
  if (!isFileDb(dbPath) || fs.existsSync(`${dbPath}-wal`)) return;
  const identity = identityOf(dbPath);
  if (identity === null) return;
  try {
    fs.writeFileSync(cleanMarkerPath(dbPath), JSON.stringify(identity));
  } catch {
    /* best effort: the next start just checks */
  }
}

/**
 * True when the marker describes THIS file exactly as it is now (size,
 * mtime, inode) and no WAL is left. The marker is removed in any case, so a
 * crash after this start makes the next one check again.
 */
function consumeCleanShutdown(dbPath: string): boolean {
  const marker = cleanMarkerPath(dbPath);
  let recorded: unknown;
  try {
    recorded = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(marker, { force: true });
    } catch {
      /* a marker that cannot be removed must not stop the start */
    }
  }
  if (fs.existsSync(`${dbPath}-wal`)) return false;
  const now = identityOf(dbPath);
  if (now === null || recorded === null || typeof recorded !== 'object') return false;
  const r = recorded as Partial<FileIdentity>;
  return r.size === now.size && r.mtimeMs === now.mtimeMs && r.ino === now.ino;
}

export interface CreateDatabaseOptions {
  /**
   * Told whether the start check (`quick_check`) ran and how long it took,
   * so a slow start can be seen in the field log.
   */
  onHealthCheck?: (result: { ran: boolean; ms: number }) => void;
  /**
   * Review 2026-11-12 #168: skip the start check. ONLY for a file this
   * process just produced from verified content (the config restore's stage
   * and temp copies). Migrations still run. Never for the live database.
   * Such a transient file is not switched to incremental auto-vacuum either.
   */
  skipHealthCheck?: boolean;
  /**
   * Review 2026-11-12 #74: told whether an older database (auto_vacuum NONE)
   * was switched to incremental auto-vacuum at this open, and what it cost.
   */
  onAutoVacuum?: (result: AutoVacuumResult) => void;
}

/** What {@link createDatabase} did about auto-vacuum on an older file (#74). */
export type AutoVacuumResult =
  | { converted: true; ms: number; bytesBefore: number; bytesAfter: number }
  | { converted: false; reason: 'low-disk-space' | 'failed'; error?: string };

function fileSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

/**
 * Review 2026-11-12 #74: a database created before #74 has auto_vacuum NONE —
 * pruned rows only go to the freelist and the file never shrinks. Switch it
 * once, at open (before the service listens, never while jobs run), with a
 * VACUUM that also gives back what the prune freed so far. Skipped when the
 * drive has less free room than twice the file (the VACUUM's temp copy plus
 * the WAL it writes); a failed VACUUM leaves the file as it was and never
 * stops the start.
 */
function enableIncrementalVacuum(
  db: Database.Database,
  dbPath: string,
  report?: (result: AutoVacuumResult) => void,
): void {
  if ((db.pragma('auto_vacuum', { simple: true }) as number) !== 0) return;
  const bytesBefore = fileSize(dbPath) + fileSize(`${dbPath}-wal`);
  let free: number | null;
  try {
    const st = fs.statfsSync(path.dirname(dbPath));
    free = availableBytes(st);
  } catch {
    free = null; // unknown: try it, a failed VACUUM changes nothing
  }
  if (free !== null && free < 2 * bytesBefore) {
    report?.({ converted: false, reason: 'low-disk-space' });
    return;
  }
  const started = performance.now();
  try {
    db.pragma('auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    report?.({
      converted: false,
      reason: 'failed',
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  report?.({
    converted: true,
    ms: performance.now() - started,
    bytesBefore,
    bytesAfter: fileSize(dbPath) + fileSize(`${dbPath}-wal`),
  });
}

/**
 * Review 2026-11-12 #74: give up to `maxPages` free pages back to the file
 * system (incremental auto-vacuum) and return how many are still free. Small
 * steps, so a caller can let the event loop turn between them. A no-op on a
 * database without incremental auto-vacuum.
 */
export function reclaimFreePages(db: Database.Database, maxPages: number): number {
  db.pragma(`incremental_vacuum(${Math.max(1, Math.floor(maxPages))})`);
  return db.pragma('freelist_count', { simple: true }) as number;
}

/**
 * Open (and migrate) the configuration database.
 *
 * Throws {@link DatabaseCorruptError} when the file is damaged (#99),
 * {@link DatabaseAccessError} when it cannot be opened or written for a reason
 * outside the file — locked, missing folder, full disk, read-only (#30, #170)
 * — and {@link DatabaseTooNewError} when a newer SyncVault wrote it (#194).
 * Either way the file is left as it was: the start check runs before any
 * migration, a migration rolls back, and the handle is closed again.
 *
 * The full check reads every page synchronously — measured cold on a
 * 160 MB / 1 M-row file: ~2.4 s, past the cold-start budget on its own. It
 * is skipped when the previous run closed this very file cleanly
 * ({@link markCleanShutdown}); after a crash, a power loss, a restore or
 * any change to the file since, it runs.
 */
export function createDatabase(
  dbPath: string,
  options: CreateDatabaseOptions = {},
): Database.Database {
  let db: Database.Database | undefined;
  try {
    // #30: better-sqlite3 refuses a missing folder with a bare TypeError. A
    // folder that is not there yet (a redirected AppData at logon) is no
    // damage either.
    if (isFileDb(dbPath) && !fs.existsSync(path.dirname(dbPath))) {
      throw new DatabaseAccessError(
        dbPath,
        'DB_UNAVAILABLE',
        `the folder ${path.dirname(dbPath)} does not exist`,
      );
    }
    const cleanStart =
      isFileDb(dbPath) && (options.skipHealthCheck === true || consumeCleanShutdown(dbPath));
    db = new Database(dbPath);
    configure(db);
    if (isFileDb(dbPath)) {
      const started = performance.now();
      if (!cleanStart) assertHealthy(db, dbPath);
      options.onHealthCheck?.({ ran: !cleanStart, ms: performance.now() - started });
    }
    runMigrations(db);
    if (isFileDb(dbPath) && options.skipHealthCheck !== true) {
      enableIncrementalVacuum(db, dbPath, options.onAutoVacuum);
    }
    return db;
  } catch (err) {
    try {
      db?.close();
    } catch {
      /* best-effort: the open error is the one that matters */
    }
    if (isUnusableDbError(err)) {
      throw new DatabaseCorruptError(dbPath, `${err.code}: ${err.message}`, { cause: err });
    }
    const accessCode = accessCodeOf(err);
    if (accessCode !== null && err instanceof Error) {
      throw new DatabaseAccessError(dbPath, accessCode, `${sqliteCodeOf(err)}: ${err.message}`, {
        cause: err,
      });
    }
    throw err;
  }
}

function configure(db: Database.Database): void {
  // #74: only on a new, empty file (it takes effect only before the first
  // table, and an existing file must not be written before the start check);
  // an older file is switched by enableIncrementalVacuum.
  if ((db.pragma('page_count', { simple: true }) as number) === 0) {
    db.pragma('auto_vacuum = INCREMENTAL');
  }
  // Performance and safety pragmas
  db.pragma('journal_mode = WAL');
  // synchronous=NORMAL with WAL cannot corrupt the database, and a process
  // crash or taskkill loses nothing. A power cut or OS crash, though, rolls
  // back EVERY commit the OS had not yet written to disk — seconds of them,
  // not just the last one. That is acceptable for the per-file logs and
  // progress (under FULL each of the thousands of per-run commits fsyncs the
  // WAL; perf audit 2026-05, C2). The few rows that describe state on disk —
  // the backup ledger, the per-file undo row and the final run status — go
  // through durableWrite, whose fsync also makes every earlier commit durable
  // (review 2026-11-12 #191).
  db.pragma('synchronous = NORMAL');
  // Wait up to 5s for a competing writer (scheduler vs. manual run vs. REST
  // read) instead of throwing SQLITE_BUSY immediately.
  db.pragma('busy_timeout = 5000');
  // ~16 MB page cache (negative = KiB budget) keeps the hot logs/runs pages
  // resident for the scan/sort-heavy Logs page.
  db.pragma('cache_size = -16000');
  db.pragma('foreign_keys = ON');
}
