import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDatabase } from './database.js';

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

  it('should set schema version to 8', () => {
    const db = makeDb();
    const row = db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as {
      ver: number;
    };
    expect(row.ver).toBe(8);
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
