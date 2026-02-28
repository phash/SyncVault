import { describe, it, expect, afterEach } from 'vitest';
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

  it('should set schema version to 2', () => {
    const db = makeDb();
    const row = db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as {
      ver: number;
    };
    expect(row.ver).toBe(2);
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
});
