import { describe, it, expect, afterEach, vi } from 'vitest';
import fs, { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDatabase, durableWrite, reclaimFreePages } from './database.js';

describe('createDatabase', () => {
  const dbs: Database.Database[] = [];

  function makeDb(): Database.Database {
    const db = createDatabase(':memory:');
    dbs.push(db);
    return db;
  }

  afterEach(() => {
    for (const db of dbs) {
      db.close();
    }
    dbs.length = 0;
  });

  it('should request WAL journal mode (in-memory DB reports "memory")', () => {
    const db = makeDb();
    const result = db.pragma('journal_mode') as Array<{ journal_mode: string }>;
    // In-memory databases cannot use WAL and always report 'memory'
    expect(result[0]?.journal_mode).toBe('memory');
  });

  it('should enable foreign keys', () => {
    const db = makeDb();
    const result = db.pragma('foreign_keys') as Array<{ foreign_keys: number }>;
    expect(result[0]?.foreign_keys).toBe(1);
  });

  it('should create the jobs table', () => {
    const db = makeDb();
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'")
      .get() as { name: string } | undefined;
    expect(table?.name).toBe('jobs');
  });

  it('should create the runs table', () => {
    const db = makeDb();
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runs'")
      .get() as { name: string } | undefined;
    expect(table?.name).toBe('runs');
  });

  it('should create the logs table', () => {
    const db = makeDb();
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='logs'")
      .get() as { name: string } | undefined;
    expect(table?.name).toBe('logs');
  });

  it('should create the undo_items table', () => {
    const db = makeDb();
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='undo_items'")
      .get() as { name: string } | undefined;
    expect(table?.name).toBe('undo_items');
  });

  it('should create the settings table', () => {
    const db = makeDb();
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='settings'")
      .get() as { name: string } | undefined;
    expect(table?.name).toBe('settings');
  });

  it('should create the schema_version table', () => {
    const db = makeDb();
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'")
      .get() as { name: string } | undefined;
    expect(table?.name).toBe('schema_version');
  });

  it('should set schema version to 19', () => {
    const db = makeDb();
    const row = db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as {
      ver: number;
    };
    expect(row.ver).toBe(19);
  });

  it('V8 migration — creates the composite (job_id, status, started_at) runs index (DB-01)', () => {
    const db = makeDb();
    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?")
      .get('idx_runs_job_status_started') as { name: string } | undefined;
    expect(idx?.name).toBe('idx_runs_job_status_started');
  });

  it('V6 migration — creates known_hosts table with expected columns', () => {
    const db = makeDb();
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='known_hosts'")
      .get() as { name: string } | undefined;
    expect(table?.name).toBe('known_hosts');

    const columns = db.prepare('PRAGMA table_info(known_hosts)').all() as Array<{ name: string }>;
    const columnNames = columns.map((c) => c.name);
    expect(columnNames).toEqual(
      expect.arrayContaining(['id', 'host', 'port', 'fingerprint', 'key_type', 'approved_at']),
    );
  });

  it('should be idempotent — calling createDatabase on an existing DB should not fail', () => {
    const db1 = makeDb();
    // Insert some data
    db1
      .prepare(
        `
      INSERT INTO settings (key, value) VALUES ('test_key', 'test_value')
    `,
      )
      .run();
    db1.close();
    dbs.length = 0;

    // Re-opening an in-memory DB creates a new one, so we just verify no exception
    const db2 = makeDb();
    expect(db2).toBeDefined();
  });

  it('should enforce foreign key constraints', () => {
    const db = makeDb();
    expect(() => {
      db.prepare(
        `
        INSERT INTO runs (id, job_id, status, started_at)
        VALUES ('run-1', 'nonexistent-job', 'running', ${Date.now()})
      `,
      ).run();
    }).toThrow();
  });

  it('should cascade-delete runs and undo_items when a job is deleted', () => {
    const db = makeDb();
    const now = Date.now();

    // Create job, run, and undo_item
    db.prepare(
      `INSERT INTO jobs (id,name,type,source,destination,triggers,filters,options,enabled,created_at,updated_at)
       VALUES ('j1','Test','backup','{}','{}','[]','{}','{}',1,?,?)`,
    ).run(now, now);

    db.prepare(`INSERT INTO runs (id,job_id,status,started_at) VALUES ('r1','j1','success',?)`).run(
      now,
    );

    db.prepare(
      `INSERT INTO undo_items (id,run_id,original_path,backup_path,action,size,expires_at)
       VALUES ('u1','r1','/a','/b','overwrite',100,?)`,
    ).run(now + 86400000);

    // Deleting the job should cascade to runs and undo_items
    expect(() => {
      db.prepare('DELETE FROM jobs WHERE id = ?').run('j1');
    }).not.toThrow();

    expect(db.prepare('SELECT COUNT(*) AS c FROM runs WHERE job_id = ?').get('j1')).toEqual({
      c: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS c FROM undo_items WHERE run_id = ?').get('r1')).toEqual({
      c: 0,
    });
  });

  // -------------------------------------------------------------------------
  // C2 (perf audit 2026-05): V7 adds indexes for the hot Logs/Runs/Undo
  // queries (previously full table scans) + performance PRAGMAs.
  // -------------------------------------------------------------------------

  describe('V7 migration — performance indexes', () => {
    function indexNames(db: Database.Database): string[] {
      return (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
    }

    it('creates the six hot-path indexes', () => {
      const db = makeDb();
      expect(indexNames(db)).toEqual(
        expect.arrayContaining([
          'idx_logs_run_id_ts',
          'idx_runs_job_started',
          'idx_runs_status',
          'idx_runs_started',
          'idx_undo_run_id',
          'idx_undo_expires',
        ]),
      );
    });

    it('serves the run-detail log query from the covering index without a temp sort', () => {
      const db = makeDb();
      const plan = (
        db
          .prepare(
            'EXPLAIN QUERY PLAN SELECT * FROM logs WHERE run_id = ? ORDER BY timestamp ASC, id ASC',
          )
          .all('r1') as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      expect(plan).toContain('idx_logs_run_id_ts');
      // Composite (run_id, timestamp, id) means the ORDER BY is satisfied by
      // the index order — no separate sort step.
      expect(plan).not.toContain('TEMP B-TREE');
    });

    it('serves runs-by-job from the composite index', () => {
      const db = makeDb();
      const plan = (
        db
          .prepare(
            'EXPLAIN QUERY PLAN SELECT * FROM runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?',
          )
          .all('j1', 20, 0) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      expect(plan).toContain('idx_runs_job_started');
      expect(plan).not.toContain('TEMP B-TREE');
    });

    it('serves the orphan-run sweep from the status index', () => {
      const db = makeDb();
      const plan = (
        db
          .prepare("EXPLAIN QUERY PLAN SELECT id FROM runs WHERE status = 'running'")
          .all() as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      expect(plan).toContain('idx_runs_status');
    });

    it('serves expired-undo cleanup from the expires_at index', () => {
      const db = makeDb();
      const plan = (
        db
          .prepare('EXPLAIN QUERY PLAN SELECT id FROM undo_items WHERE expires_at <= ?')
          .all(Date.now()) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      expect(plan).toContain('idx_undo_expires');
    });
  });

  describe('performance PRAGMAs', () => {
    it('sets busy_timeout to 5000ms', () => {
      const db = makeDb();
      const result = db.pragma('busy_timeout') as Array<{ timeout: number }>;
      expect(result[0]?.timeout).toBe(5000);
    });

    it('sets a negative cache_size (KiB-based budget)', () => {
      const db = makeDb();
      const result = db.pragma('cache_size') as Array<{ cache_size: number }>;
      expect(result[0]?.cache_size).toBe(-16000);
    });

    it('requests synchronous=NORMAL on a file-backed database (WAL durability trade-off)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'svault-db-pragma-'));
      const file = join(dir, 'test.db');
      const db = createDatabase(file);
      try {
        // 0=OFF, 1=NORMAL, 2=FULL, 3=EXTRA
        const sync = db.pragma('synchronous') as Array<{ synchronous: number }>;
        expect(sync[0]?.synchronous).toBe(1);
        const journal = db.pragma('journal_mode') as Array<{ journal_mode: string }>;
        expect(journal[0]?.journal_mode).toBe('wal');
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

// CORE-8: V4 and V5 rebuild `runs` with DROP TABLE + RENAME. With
// foreign_keys=ON, `DROP TABLE runs` is an implicit `DELETE FROM runs`, which
// fires `ON DELETE CASCADE` on logs and undo_items — an upgrade from a v3
// database used to wipe the whole run history and every undo record.
describe('runs table rebuild migrations keep dependent rows (CORE-8)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function seedV3(dbPath: string): void {
    const raw = new Database(dbPath);
    raw.pragma('foreign_keys = ON');
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
      INSERT INTO schema_version (version) VALUES (1), (2), (3);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
        type TEXT NOT NULL, source JSON NOT NULL, destination JSON NOT NULL,
        triggers JSON NOT NULL, filters JSON NOT NULL, options JSON NOT NULL,
        enabled INTEGER DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY,
        job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
        status TEXT CHECK(status IN ('running','success','warning','error','cancelled')),
        started_at INTEGER NOT NULL, finished_at INTEGER, files_scanned INTEGER DEFAULT 0,
        files_copied INTEGER DEFAULT 0, files_deleted INTEGER DEFAULT 0,
        files_skipped INTEGER DEFAULT 0, bytes_total INTEGER DEFAULT 0, error_message TEXT);
      CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        level TEXT CHECK(level IN ('debug','info','warn','error')),
        message TEXT NOT NULL, file_path TEXT, timestamp INTEGER NOT NULL);
      CREATE TABLE undo_items (id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        original_path TEXT NOT NULL, backup_path TEXT NOT NULL,
        action TEXT CHECK(action IN ('overwrite','delete')), size INTEGER,
        expires_at INTEGER NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL,
        description TEXT DEFAULT '', steps_json TEXT NOT NULL, edges_json TEXT NOT NULL,
        triggers_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1);
      INSERT INTO runs (id, job_id, status, started_at) VALUES ('r1','j1','success',1);
      INSERT INTO logs (run_id, level, message, timestamp) VALUES ('r1','info','hello',1);
      INSERT INTO undo_items VALUES ('u1','r1','/a','/b','overwrite',3,9999999999);
    `);
    raw.close();
  }

  it('migrates a v3 database to the current schema without losing logs or undo items', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-'));
    const dbPath = join(dir, 'v3.db');
    seedV3(dbPath);

    const db = createDatabase(dbPath);
    try {
      const count = (table: string): number =>
        (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(count('runs')).toBe(1);
      expect(count('logs')).toBe(1);
      expect(count('undo_items')).toBe(1);
      // The rebuilt table is the new one (accepts 'paused') and FKs are back on.
      db.prepare("UPDATE runs SET status = 'paused' WHERE id = 'r1'").run();
      const fk = db.pragma('foreign_keys') as Array<{ foreign_keys: number }>;
      expect(fk[0]?.foreign_keys).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      // Cascades still point at the rebuilt runs table.
      db.prepare("DELETE FROM jobs WHERE id = 'j1'").run();
      expect(count('logs')).toBe(0);
      expect(count('undo_items')).toBe(0);
    } finally {
      db.close();
    }
  });
});

// CORE-18: the drive-connect trigger was removed. Stored jobs / workflows
// from older versions must not keep a trigger the schema now rejects — the
// next save of that job would 400 for a reason the user cannot see.
describe('V10 migration strips the removed drive-connect trigger (CORE-18)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('removes drive-connect from jobs and workflows and keeps the other triggers', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-'));
    const dbPath = join(dir, 'v9.db');
    const seed = createDatabase(dbPath);
    seed.prepare('DELETE FROM schema_version WHERE version >= 10').run();
    seed
      .prepare(
        `INSERT INTO jobs (id,name,type,source,destination,triggers,filters,options,created_at,updated_at)
         VALUES ('j1','J','backup','{}','{}',?,'{}','{}',1,1)`,
      )
      .run(JSON.stringify([{ type: 'drive-connect' }, { type: 'schedule', cron: '0 * * * *' }]));
    seed
      .prepare(
        `INSERT INTO workflows (id,name,steps_json,edges_json,triggers_json,created_at,updated_at)
         VALUES ('w1','W','[]','[]',?,1,1)`,
      )
      .run(JSON.stringify([{ type: 'drive-connect' }]));
    seed.close();

    const db = createDatabase(dbPath);
    try {
      const job = db.prepare("SELECT triggers FROM jobs WHERE id='j1'").get() as {
        triggers: string;
      };
      const wf = db.prepare("SELECT triggers_json FROM workflows WHERE id='w1'").get() as {
        triggers_json: string;
      };
      expect(JSON.parse(job.triggers)).toEqual([{ type: 'schedule', cron: '0 * * * *' }]);
      expect(JSON.parse(wf.triggers_json)).toEqual([]);
    } finally {
      db.close();
    }
  });
});

// 0.10.4 §A.1: V11 rebuilds `runs` so a run belongs to a job OR a workflow (a
// Sicherung) — exactly one of the two — and gives the backup ledger the
// archive hash the staging step (§C) records. Until 0.10.3 a workflow run had
// no row at all: a Sicherung that failed every night was visible nowhere.
describe('V11 migration — run owners and the archive hash (0.10.4)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** A database exactly as 0.10.3 (schema version 10) left it. */
  function seedV10(dbPath: string, extraSql = ''): void {
    const raw = new Database(dbPath);
    raw.pragma('foreign_keys = ON');
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
      INSERT INTO schema_version (version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
        type TEXT NOT NULL CHECK(type IN ('backup','sync-one','sync-two')),
        source JSON NOT NULL, destination JSON NOT NULL, triggers JSON NOT NULL,
        filters JSON NOT NULL, options JSON NOT NULL, enabled INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY,
        job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
        status TEXT CHECK(status IN ('running','success','warning','error','cancelled','skipped','paused')),
        started_at INTEGER NOT NULL, finished_at INTEGER, files_scanned INTEGER DEFAULT 0,
        files_copied INTEGER DEFAULT 0, files_deleted INTEGER DEFAULT 0,
        files_skipped INTEGER DEFAULT 0, bytes_total INTEGER DEFAULT 0, error_message TEXT,
        remaining_plan TEXT);
      CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        level TEXT CHECK(level IN ('debug','info','warn','error')),
        message TEXT NOT NULL, file_path TEXT, timestamp INTEGER NOT NULL);
      CREATE TABLE undo_items (id TEXT PRIMARY KEY,
        run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
        original_path TEXT NOT NULL, backup_path TEXT NOT NULL,
        action TEXT CHECK(action IN ('overwrite','delete')), size INTEGER,
        expires_at INTEGER NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL,
        description TEXT DEFAULT '', steps_json TEXT NOT NULL, edges_json TEXT NOT NULL,
        triggers_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE known_hosts (id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL,
        port INTEGER NOT NULL, fingerprint TEXT NOT NULL, key_type TEXT NOT NULL,
        approved_at INTEGER NOT NULL, UNIQUE(host, port));
      CREATE TABLE backup_artifacts (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL,
        run_id TEXT NOT NULL, path TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('archive','directory')),
        name_prefix TEXT NOT NULL, dest_dir TEXT NOT NULL, size INTEGER NOT NULL,
        created_at INTEGER NOT NULL);
      CREATE INDEX idx_logs_run_id_ts ON logs(run_id, timestamp, id);
      CREATE INDEX idx_runs_job_started ON runs(job_id, started_at DESC);
      CREATE INDEX idx_runs_status ON runs(status);
      CREATE INDEX idx_runs_started ON runs(started_at DESC);
      CREATE INDEX idx_undo_run_id ON undo_items(run_id);
      CREATE INDEX idx_undo_expires ON undo_items(expires_at);
      CREATE INDEX idx_runs_job_status_started ON runs(job_id, status, started_at DESC);
      CREATE INDEX idx_backup_artifacts_wf_created ON backup_artifacts(workflow_id, created_at DESC);
      CREATE UNIQUE INDEX idx_backup_artifacts_path ON backup_artifacts(path);
      INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1);
      INSERT INTO workflows (id,name,steps_json,edges_json,triggers_json,created_at,updated_at)
        VALUES ('w1','Sicherung','[]','[]','[]',1,1);
      INSERT INTO runs (id,job_id,status,started_at,finished_at,files_scanned,files_copied,bytes_total,error_message)
        VALUES ('r1','j1','warning',10,20,5,4,4096,'1 file(s) had errors');
      INSERT INTO runs (id,job_id,status,started_at,remaining_plan)
        VALUES ('r2','j1','paused',30,'{"toCopy":[]}');
      INSERT INTO logs (run_id,level,message,timestamp) VALUES ('r1','info','hello',11);
      INSERT INTO undo_items VALUES ('u1','r1','/a','/b','overwrite',3,9999999999);
      INSERT INTO backup_artifacts VALUES ('a1','w1','old-run','/d/x.7z','archive','x_','/d',7,40);
      ${extraSql}
    `);
    raw.close();
  }

  function openV10(extraSql = ''): Database.Database {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v11-'));
    const dbPath = join(dir, 'v10.db');
    seedV10(dbPath, extraSql);
    return createDatabase(dbPath);
  }

  function countOf(db: Database.Database, table: string): number {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }

  function versionOf(db: Database.Database): number {
    return (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number })
      .ver;
  }

  it('keeps every run, log, undo item and ledger row, with no dangling reference', () => {
    const db = openV10();
    try {
      expect(versionOf(db)).toBe(19);
      expect(countOf(db, 'runs')).toBe(2);
      expect(countOf(db, 'logs')).toBe(1);
      expect(countOf(db, 'undo_items')).toBe(1);
      expect(countOf(db, 'backup_artifacts')).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      const fk = db.pragma('foreign_keys') as Array<{ foreign_keys: number }>;
      expect(fk[0]?.foreign_keys).toBe(1);
    } finally {
      db.close();
    }
  });

  it("keeps every column of an existing run, a paused run's remaining plan included", () => {
    const db = openV10();
    try {
      expect(db.prepare("SELECT * FROM runs WHERE id = 'r1'").get()).toEqual({
        id: 'r1',
        job_id: 'j1',
        workflow_id: null,
        status: 'warning',
        started_at: 10,
        finished_at: 20,
        files_scanned: 5,
        files_copied: 4,
        files_deleted: 0,
        files_skipped: 0,
        bytes_total: 4096,
        error_message: '1 file(s) had errors',
        remaining_plan: null,
        throughput_bytes: null,
        error_code: null,
        paused_at: null,
      });
      expect(db.prepare("SELECT remaining_plan FROM runs WHERE id = 'r2'").get()).toEqual({
        remaining_plan: '{"toCopy":[]}',
      });
    } finally {
      db.close();
    }
  });

  it('lets a run belong to a workflow — and to exactly one owner', () => {
    const db = openV10();
    try {
      // No foreign key on workflow_id (like backup_artifacts.workflow_id):
      // the delete path is explicit, see WorkflowRepository.delete.
      db.prepare(
        "INSERT INTO runs (id, workflow_id, status, started_at) VALUES ('w-run', 'w1', 'running', 50)",
      ).run();
      expect(() =>
        db
          .prepare("INSERT INTO runs (id, status, started_at) VALUES ('orphan', 'running', 60)")
          .run(),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        db
          .prepare(
            "INSERT INTO runs (id, job_id, workflow_id, status, started_at) VALUES ('both', 'j1', 'w1', 'running', 70)",
          )
          .run(),
      ).toThrow(/CHECK constraint failed/);
    } finally {
      db.close();
    }
  });

  it('recreates the V7/V8 run indexes the rebuild dropped and adds the workflow index', () => {
    const db = openV10();
    try {
      const names = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='runs'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'idx_runs_job_started',
          'idx_runs_status',
          'idx_runs_started',
          'idx_runs_job_status_started',
          'idx_runs_workflow_started',
        ]),
      );
    } finally {
      db.close();
    }
  });

  it('serves runs-by-workflow from the new index without a temp sort', () => {
    const db = createDatabase(':memory:');
    try {
      const plan = (
        db
          .prepare(
            'EXPLAIN QUERY PLAN SELECT * FROM runs WHERE workflow_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?',
          )
          .all('w1', 20, 0) as Array<{ detail: string }>
      )
        .map((r) => r.detail)
        .join(' | ');
      expect(plan).toContain('idx_runs_workflow_started');
      expect(plan).not.toContain('TEMP B-TREE');
    } finally {
      db.close();
    }
  });

  it('still cascades a job delete into its runs, logs and undo items — and leaves workflow runs alone', () => {
    const db = openV10();
    try {
      db.prepare(
        "INSERT INTO runs (id, workflow_id, status, started_at) VALUES ('w-run', 'w1', 'success', 50)",
      ).run();
      db.prepare("DELETE FROM jobs WHERE id = 'j1'").run();
      expect(countOf(db, 'logs')).toBe(0);
      expect(countOf(db, 'undo_items')).toBe(0);
      expect(db.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'w-run' }]);
    } finally {
      db.close();
    }
  });

  it('adds a nullable sha256 column to the backup ledger', () => {
    const db = openV10();
    try {
      expect(db.prepare("SELECT sha256 FROM backup_artifacts WHERE id = 'a1'").get()).toEqual({
        sha256: null,
      });
    } finally {
      db.close();
    }
  });

  it('is idempotent: re-running V11 keeps workflow runs and recorded hashes', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v11-'));
    const dbPath = join(dir, 'twice.db');
    const first = createDatabase(dbPath);
    first
      .prepare(
        "INSERT INTO workflows (id,name,steps_json,edges_json,triggers_json,created_at,updated_at) VALUES ('w1','S','[]','[]','[]',1,1)",
      )
      .run();
    first
      .prepare(
        "INSERT INTO runs (id, workflow_id, status, started_at) VALUES ('w-run', 'w1', 'success', 1)",
      )
      .run();
    first
      .prepare(
        "INSERT INTO backup_artifacts (id,workflow_id,run_id,path,kind,name_prefix,dest_dir,size,created_at,sha256) VALUES ('a1','w1','w-run','/d/x.7z','archive','x_','/d',1,1,'abc')",
      )
      .run();
    first.prepare('DELETE FROM schema_version WHERE version >= 11').run();
    first.close();

    const again = createDatabase(dbPath);
    try {
      expect(versionOf(again)).toBe(19);
      expect(again.prepare("SELECT workflow_id FROM runs WHERE id = 'w-run'").get()).toEqual({
        workflow_id: 'w1',
      });
      expect(again.prepare("SELECT sha256 FROM backup_artifacts WHERE id = 'a1'").get()).toEqual({
        sha256: 'abc',
      });
    } finally {
      again.close();
    }
  });

  it('drops a run without an owner together with its log and undo rows instead of refusing to start', () => {
    const db = openV10(`
      INSERT INTO runs (id, job_id, status, started_at) VALUES ('r-none', NULL, 'error', 5);
      INSERT INTO logs (run_id, level, message, timestamp) VALUES ('r-none', 'error', 'lost', 6);
      INSERT INTO undo_items VALUES ('u-none','r-none','/c','/d','delete',1,9999999999);
    `);
    try {
      expect(db.prepare("SELECT id FROM runs WHERE id = 'r-none'").get()).toBeUndefined();
      expect(countOf(db, 'logs')).toBe(1);
      expect(countOf(db, 'undo_items')).toBe(1);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
  });
});

// V12: runs.throughput_bytes — the bytes behind the run average (transfer
// speed). Added by a plain ALTER: existing rows must come through unchanged,
// with NULL (no figure was recorded for them).
describe('V12 migration — runs.throughput_bytes', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function seedV11(dbPath: string): void {
    const raw = new Database(dbPath);
    raw.pragma('foreign_keys = ON');
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
      INSERT INTO schema_version (version) VALUES (1),(2),(3),(4),(5),(6),(7),(8),(9),(10),(11);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
        type TEXT NOT NULL CHECK(type IN ('backup','sync-one','sync-two')),
        source JSON NOT NULL, destination JSON NOT NULL, triggers JSON NOT NULL,
        filters JSON NOT NULL, options JSON NOT NULL, enabled INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL,
        description TEXT DEFAULT '', steps_json TEXT NOT NULL, edges_json TEXT NOT NULL,
        triggers_json TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY,
        job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
        workflow_id TEXT REFERENCES workflows(id),
        status TEXT CHECK(status IN ('running','success','warning','error','cancelled','skipped','paused')),
        started_at INTEGER NOT NULL, finished_at INTEGER, files_scanned INTEGER DEFAULT 0,
        files_copied INTEGER DEFAULT 0, files_deleted INTEGER DEFAULT 0,
        files_skipped INTEGER DEFAULT 0, bytes_total INTEGER DEFAULT 0, error_message TEXT,
        remaining_plan TEXT,
        CHECK ((job_id IS NULL) <> (workflow_id IS NULL)));
      INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1);
      INSERT INTO runs (id,job_id,status,started_at,finished_at,files_scanned,files_copied,bytes_total,error_message)
        VALUES ('r1','j1','warning',10,20,5,4,4096,'1 file(s) had errors');
    `);
    raw.close();
  }

  it('adds throughput_bytes and keeps existing runs, with NULL for the new column', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v12-'));
    const dbPath = join(dir, 'v11.db');
    seedV11(dbPath);
    const db = createDatabase(dbPath);
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      expect(db.prepare("SELECT * FROM runs WHERE id = 'r1'").get()).toEqual({
        id: 'r1',
        job_id: 'j1',
        workflow_id: null,
        status: 'warning',
        started_at: 10,
        finished_at: 20,
        files_scanned: 5,
        files_copied: 4,
        files_deleted: 0,
        files_skipped: 0,
        bytes_total: 4096,
        error_message: '1 file(s) had errors',
        remaining_plan: null,
        throughput_bytes: null,
        error_code: null,
        paused_at: null,
      });
    } finally {
      db.close();
    }
  });

  it('is idempotent: running the migration again does not fail or touch values', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v12-'));
    const dbPath = join(dir, 'twice.db');
    seedV11(dbPath);
    const first = createDatabase(dbPath);
    first.prepare("UPDATE runs SET throughput_bytes = 77 WHERE id = 'r1'").run();
    first.prepare('DELETE FROM schema_version WHERE version >= 12').run();
    first.close();

    const again = createDatabase(dbPath);
    try {
      expect(again.prepare("SELECT throughput_bytes AS t FROM runs WHERE id = 'r1'").get()).toEqual(
        {
          t: 77,
        },
      );
    } finally {
      again.close();
    }
  });
});

// Review 2026-11-12 #53: V13 adds logs.code and runs.error_code — the stable
// codes beside the English diagnostic text. Plain ALTERs: existing rows get
// NULL, and a second pass must not fail.
describe('V13 migration — logs.code and runs.error_code', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('adds both columns with NULL for existing rows, and runs twice without harm', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v13-'));
    const dbPath = join(dir, 'v12.db');
    const first = createDatabase(dbPath);
    first.exec(`INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1)`);
    first.exec(`INSERT INTO runs (id, job_id, status, started_at) VALUES ('r1','j1','error',1)`);
    first.exec(`INSERT INTO logs (run_id, level, message, timestamp) VALUES ('r1','error','x',1)`);
    first.prepare("UPDATE runs SET error_code = 'X' WHERE id = 'r1'").run();
    first.prepare('DELETE FROM schema_version WHERE version >= 13').run();
    first.close();

    const db = createDatabase(dbPath);
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      expect(db.prepare("SELECT error_code FROM runs WHERE id = 'r1'").get()).toEqual({
        error_code: 'X',
      });
      expect(db.prepare('SELECT code FROM logs').get()).toEqual({ code: null });
    } finally {
      db.close();
    }
  });
});

// V14 adds undo_items.created_at — the retention settings judge an entry by
// when it was written, not by its run's start (a resumed run keeps that).
describe('V14 migration — undo_items.created_at', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('adds the column with NULL for existing rows, and runs twice without harm', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v14-'));
    const dbPath = join(dir, 'v13.db');
    const first = createDatabase(dbPath);
    first.exec(`INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1)`);
    first.exec(`INSERT INTO runs (id, job_id, status, started_at) VALUES ('r1','j1','error',1)`);
    first.exec(
      `INSERT INTO undo_items (id, run_id, original_path, backup_path, action, size, expires_at)
       VALUES ('u1','r1','/a','/b','delete',1,9)`,
    );
    first.prepare('DELETE FROM schema_version WHERE version >= 14').run();
    first.close();

    const db = createDatabase(dbPath);
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      // V15 fills the missing write time from the run start (r1: 1).
      expect(db.prepare("SELECT created_at FROM undo_items WHERE id = 'u1'").get()).toEqual({
        created_at: 1,
      });
    } finally {
      db.close();
    }
  });
});

// Review 2026-11-12 #14: V15 fills undo_items.created_at once from the run
// start and indexes it, so the retention sweep and the Undo page no longer
// scan the whole table joined with runs on every start and every run.
describe('V15 migration — undo_items.created_at backfilled and indexed', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('backfills from the run start, keeps written times, indexes the column', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v15-'));
    const dbPath = join(dir, 'v14.db');
    const first = createDatabase(dbPath);
    first.exec(`INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1)`);
    first.exec(`INSERT INTO runs (id, job_id, status, started_at) VALUES ('r1','j1','error',1234)`);
    first.exec(
      `INSERT INTO undo_items (id, run_id, original_path, backup_path, action, size, expires_at, created_at)
       VALUES ('u1','r1','/a','/b','delete',1,9,NULL),
              ('u2','r1','/c','/d','delete',1,9,5678),
              ('u3',NULL,'/e','/f','delete',1,9,NULL)`,
    );
    first.exec('DROP INDEX IF EXISTS idx_undo_created');
    first.prepare('DELETE FROM schema_version WHERE version >= 15').run();
    first.close();

    const db = createDatabase(dbPath);
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      const createdAt = (id: string): unknown =>
        (
          db.prepare('SELECT created_at FROM undo_items WHERE id = ?').get(id) as {
            created_at: unknown;
          }
        ).created_at;
      expect(createdAt('u1')).toBe(1234);
      expect(createdAt('u2')).toBe(5678);
      // No run to fall back on: stays unknown, as before (never purged by age).
      expect(createdAt('u3')).toBeNull();
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_undo_created'",
          )
          .get(),
      ).toEqual({ name: 'idx_undo_created' });
    } finally {
      db.close();
    }
  });
});

// Review 2026-11-12 #191: under WAL + synchronous=NORMAL a power cut rolls
// back every commit the OS has not written yet — not just the last one. The
// few rows that describe state on disk (ledger, undo, final run status) are
// committed with a WAL fsync, which also makes every earlier commit durable.
describe('durableWrite (#191)', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function fileDb(): Database.Database {
    dir = mkdtempSync(join(tmpdir(), 'svault-durable-'));
    return createDatabase(join(dir, 'syncvault.db'));
  }

  it('runs the write under synchronous=FULL and returns to NORMAL', () => {
    const db = fileDb();
    try {
      let inside = -1;
      const out = durableWrite(db, () => {
        inside = db.pragma('synchronous', { simple: true }) as number;
        db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('k', 'v');
        return 42;
      });
      expect(out).toBe(42);
      expect(inside).toBe(2);
      expect(db.pragma('synchronous', { simple: true })).toBe(1);
    } finally {
      db.close();
    }
  });

  it('returns to NORMAL and rolls back when the write throws', () => {
    const db = fileDb();
    try {
      expect(() =>
        durableWrite(db, () => {
          db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('k', 'v');
          throw new Error('boom');
        }),
      ).toThrow('boom');
      expect(db.pragma('synchronous', { simple: true })).toBe(1);
      expect(db.prepare('SELECT COUNT(*) AS n FROM settings WHERE key = ?').get('k')).toEqual({
        n: 0,
      });
    } finally {
      db.close();
    }
  });

  it('inside an open transaction only runs the write (the outer commit decides)', () => {
    const db = fileDb();
    try {
      let inside = -1;
      db.transaction(() => {
        durableWrite(db, () => {
          inside = db.pragma('synchronous', { simple: true }) as number;
        });
      })();
      expect(inside).toBe(1);
    } finally {
      db.close();
    }
  });
});

// Review 2026-11-12 #15: a pause lifts itself after 24 h, counted from the
// moment the run was paused — kept on the run row.
describe('V16 migration — runs.paused_at', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('adds the column, dates an existing pause to the upgrade, and runs twice without harm', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v16-'));
    const dbPath = join(dir, 'v15.db');
    const first = createDatabase(dbPath);
    first.exec(`INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1)`);
    first.exec(
      `INSERT INTO runs (id, job_id, status, started_at) VALUES ('p1','j1','paused',1), ('s1','j1','success',2)`,
    );
    first.exec('ALTER TABLE runs DROP COLUMN paused_at');
    first.prepare('DELETE FROM schema_version WHERE version >= 16').run();
    first.close();

    const before = Date.now();
    const db = createDatabase(dbPath);
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      const pausedAt = (id: string): number | null =>
        (
          db.prepare('SELECT paused_at FROM runs WHERE id = ?').get(id) as {
            paused_at: number | null;
          }
        ).paused_at;
      // The pause start of an older row is unknown: it counts from the upgrade.
      expect(pausedAt('p1')).toBeGreaterThanOrEqual(before - 1000);
      expect(pausedAt('s1')).toBeNull();
    } finally {
      db.close();
    }

    const again = createDatabase(dbPath);
    again.prepare('DELETE FROM schema_version WHERE version >= 16').run();
    again.close();
    createDatabase(dbPath).close();
  });
});

// Review 2026-11-12 #58: the values of a coded log line, so the run log can
// tell "Schritt 2/3 fertig" in the user's language.
describe('V17 migration — logs.params', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('adds the column to an existing log table, keeps its rows and runs twice without harm', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v17-'));
    const dbPath = join(dir, 'v16.db');
    const first = createDatabase(dbPath);
    first.exec(`INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1)`);
    first.exec(`INSERT INTO runs (id, job_id, status, started_at) VALUES ('r1','j1','success',1)`);
    first.exec(
      `INSERT INTO logs (run_id, level, message, file_path, timestamp) VALUES ('r1','info','old',NULL,1)`,
    );
    first.exec('ALTER TABLE logs DROP COLUMN params');
    first.prepare('DELETE FROM schema_version WHERE version >= 17').run();
    first.close();

    const db = createDatabase(dbPath);
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      const row = db.prepare(`SELECT message, params FROM logs WHERE run_id = 'r1'`).get() as {
        message: string;
        params: string | null;
      };
      expect(row).toEqual({ message: 'old', params: null });
    } finally {
      db.close();
    }

    const again = createDatabase(dbPath);
    again.prepare('DELETE FROM schema_version WHERE version >= 17').run();
    again.close();
    createDatabase(dbPath).close();
  });
});

// WP10: registered network shares. A config table (no FK, nothing on disk
// it describes), created additively — an upgrade from 17 keeps every row.
describe('V18 migration — network_shares', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('creates the table on an upgrade from 17 and runs twice without harm', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v18-'));
    const dbPath = join(dir, 'v17.db');
    const first = createDatabase(dbPath);
    first.exec('DROP TABLE network_shares');
    first.prepare('DELETE FROM schema_version WHERE version >= 18').run();
    first.close();

    const db = createDatabase(dbPath);
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      const cols = (
        db.prepare('PRAGMA table_info(network_shares)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(cols).toEqual([
        'id',
        'unc_root',
        'unc_key',
        'username',
        'secret_blob',
        'created_at',
        'updated_at',
        'secret_scope',
      ]);
      db.exec(
        `INSERT INTO network_shares (id, unc_root, unc_key, created_at, updated_at) VALUES ('a','\\\\NAS\\s','\\\\nas\\s',1,1)`,
      );
      expect(() =>
        db.exec(
          `INSERT INTO network_shares (id, unc_root, unc_key, created_at, updated_at) VALUES ('b','\\\\nas\\S','\\\\nas\\s',1,1)`,
        ),
      ).toThrow(/UNIQUE/);
    } finally {
      db.close();
    }

    const again = createDatabase(dbPath);
    again.prepare('DELETE FROM schema_version WHERE version >= 18').run();
    again.close();
    createDatabase(dbPath).close();
  });
});

// Review A4 / D3+: a DPAPI blob is readable only by the account that made
// it. The account (SID) is stored beside it, so a run under another account
// (after hardening LocalSystem → virtual account) says so before trying, and
// `reconfigure` names the shares whose password must be entered again.
describe('schema v19: network_shares.secret_scope', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('adds the column on an upgrade from 18, keeps rows (scope unknown) and runs twice', () => {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-v19-'));
    const dbPath = join(dir, 'v18.db');
    const first = createDatabase(dbPath);
    first.exec('DROP TABLE network_shares');
    first.exec(`CREATE TABLE network_shares (
        id TEXT PRIMARY KEY, unc_root TEXT NOT NULL, unc_key TEXT NOT NULL UNIQUE,
        username TEXT, secret_blob TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    first.exec(
      `INSERT INTO network_shares (id, unc_root, unc_key, username, secret_blob, created_at, updated_at) VALUES ('a','\\\\nas\\s','\\\\nas\\s','u','BLOB',1,1)`,
    );
    first.prepare('DELETE FROM schema_version WHERE version >= 19').run();
    first.close();

    const db = createDatabase(dbPath);
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      expect(db.prepare('SELECT secret_blob, secret_scope FROM network_shares').get()).toEqual({
        secret_blob: 'BLOB',
        secret_scope: null,
      });
    } finally {
      db.close();
    }
    const again = createDatabase(dbPath);
    again.prepare('DELETE FROM schema_version WHERE version >= 19').run();
    again.close();
    createDatabase(dbPath).close();
  });
});

// Review 2026-11-12 #89: foreign_key_check scans every table — one runs
// lookup per log row, seconds with a long per-file history. Only the table
// rebuilds (V3–V5, V11) can add a violation; the additive V12+ steps cannot,
// so the first start after an update from schema 11 or later skips the scan.
describe('foreign_key_check only around the rebuild migrations (#89)', () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Opens a current database rolled back to `version` and counts the scans. */
  function fkScansUpgradingFrom(version: number): number {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-fkscan-'));
    const dbPath = join(dir, 'old.db');
    const first = createDatabase(dbPath);
    first.exec(`INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1)`);
    first.exec(`INSERT INTO runs (id, job_id, status, started_at) VALUES ('r1','j1','success',1)`);
    first.exec(`INSERT INTO logs (run_id, level, message, timestamp) VALUES ('r1','info','x',1)`);
    first.prepare('DELETE FROM schema_version WHERE version > ?').run(version);
    first.close();

    const real = Database.prototype.pragma;
    let scans = 0;
    vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
      this: Database.Database,
      ...args: Parameters<typeof real>
    ) {
      if (args[0].startsWith('foreign_key_check')) scans++;
      return real.apply(this, args);
    });
    const db = createDatabase(dbPath);
    vi.restoreAllMocks();
    try {
      expect(
        (db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as { ver: number }).ver,
      ).toBe(19);
      expect(db.prepare('SELECT COUNT(*) AS n FROM logs').get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
    return scans;
  }

  it('skips the scan for the additive steps from schema 12', () => {
    expect(fkScansUpgradingFrom(12)).toBe(0);
  });

  it('skips the scan from schema 11 (V11 was the last rebuild)', () => {
    expect(fkScansUpgradingFrom(11)).toBe(0);
  });

  it('scans before and after when the V11 rebuild runs', () => {
    expect(fkScansUpgradingFrom(10)).toBe(2);
  });
});

// Review 2026-11-12 #74: with auto_vacuum NONE the file never shrank after
// the 90-day prune — a database that grew to 1.5 GB before #37 stayed that
// size, and every snapshot and uninstall copy copied all its free pages.
describe('incremental auto-vacuum (#74)', () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function fileDb(name = 'v.db'): string {
    dir = mkdtempSync(join(tmpdir(), 'sv-db-vacuum-'));
    return join(dir, name);
  }

  const pragmaNumber = (db: Database.Database, name: string): number =>
    db.pragma(name, { simple: true }) as number;

  /** A database as an install before #74 left it: auto_vacuum NONE, mostly free pages. */
  function legacyBloated(p: string): number {
    const first = createDatabase(p);
    first.close();
    const raw = new Database(p);
    raw.pragma('journal_mode = DELETE');
    raw.pragma('auto_vacuum = NONE');
    raw.exec('VACUUM');
    expect(pragmaNumber(raw, 'auto_vacuum')).toBe(0);
    raw.exec(`INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1)`);
    raw.exec(`INSERT INTO runs (id, job_id, status, started_at) VALUES ('r1','j1','success',1)`);
    const ins = raw.prepare(
      `INSERT INTO logs (run_id, level, message, timestamp) VALUES ('r1','info',?,1)`,
    );
    raw.transaction(() => {
      for (let i = 0; i < 20_000; i++) ins.run(`copied file number ${i} with some padding text`);
    })();
    raw.exec('DELETE FROM logs WHERE id % 10 <> 0');
    expect(pragmaNumber(raw, 'freelist_count')).toBeGreaterThan(100);
    raw.close();
    return statSync(p).size;
  }

  it('a new database is created with incremental auto-vacuum', () => {
    const db = createDatabase(fileDb());
    try {
      expect(pragmaNumber(db, 'auto_vacuum')).toBe(2);
    } finally {
      db.close();
    }
  });

  it('an existing database is switched once at open and gives its free pages back', () => {
    const p = fileDb();
    const before = legacyBloated(p);
    const seen: unknown[] = [];

    const db = createDatabase(p, { onAutoVacuum: (r) => seen.push(r) });
    try {
      expect(pragmaNumber(db, 'auto_vacuum')).toBe(2);
      expect(pragmaNumber(db, 'freelist_count')).toBe(0);
      expect(db.prepare('SELECT COUNT(*) AS n FROM logs').get()).toEqual({ n: 2000 });
    } finally {
      db.close();
    }
    expect(statSync(p).size).toBeLessThan(before / 2);
    expect(seen).toEqual([expect.objectContaining({ converted: true })]);
  });

  it('is skipped (and said so) when the drive has less room than the file needs', () => {
    const p = fileDb();
    legacyBloated(p);
    vi.spyOn(fs, 'statfsSync').mockReturnValue({
      type: 0,
      bsize: 4096,
      frsize: 4096,
      blocks: 1000,
      bfree: 1,
      bavail: 1,
      files: 0,
      ffree: 0,
    });
    const seen: unknown[] = [];

    const db = createDatabase(p, { onAutoVacuum: (r) => seen.push(r) });
    try {
      expect(pragmaNumber(db, 'auto_vacuum')).toBe(0);
    } finally {
      db.close();
    }
    expect(seen).toEqual([{ converted: false, reason: 'low-disk-space' }]);
  });

  it('reclaimFreePages gives back at most the asked number of pages per call', () => {
    const db = createDatabase(fileDb());
    try {
      db.exec(`INSERT INTO jobs VALUES ('j1','Job',NULL,'backup','{}','{}','[]','{}','{}',1,1,1)`);
      db.exec(`INSERT INTO runs (id, job_id, status, started_at) VALUES ('r1','j1','success',1)`);
      const ins = db.prepare(
        `INSERT INTO logs (run_id, level, message, timestamp) VALUES ('r1','info',?,1)`,
      );
      db.transaction(() => {
        for (let i = 0; i < 20_000; i++) ins.run(`copied file number ${i} with some padding text`);
      })();
      db.exec('DELETE FROM logs');
      const free = pragmaNumber(db, 'freelist_count');
      expect(free).toBeGreaterThan(20);

      expect(reclaimFreePages(db, 10)).toBe(free - 10);
      let left = free - 10;
      while (left > 0) left = reclaimFreePages(db, 1000);
      expect(pragmaNumber(db, 'freelist_count')).toBe(0);
    } finally {
      db.close();
    }
  });
});
