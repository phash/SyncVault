// Review 2026-11-12 #99 / #194: a database SyncVault must not run on is
// refused at open, loudly and without a single write to the file.
import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  openSync,
  writeSync,
  closeSync,
  renameSync,
  utimesSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDatabase, LATEST_SCHEMA_VERSION, markCleanShutdown } from './database.js';
import { DatabaseCorruptError, DatabaseTooNewError } from '../models/errors.js';

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function dbFile(): string {
  dir = mkdtempSync(join(tmpdir(), 'svault-health-'));
  return join(dir, 'syncvault.db');
}

function hashOf(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

/** A valid, fully checkpointed SyncVault database with `logRows` log rows. */
function seed(p: string, logRows = 0): void {
  const db = createDatabase(p);
  db.prepare(
    `INSERT INTO jobs (id,name,type,source,destination,triggers,filters,options,created_at,updated_at)
     VALUES ('j','Job','backup','{}','{}','[]','{}','{}',1,1)`,
  ).run();
  db.prepare(`INSERT INTO runs (id,job_id,status,started_at) VALUES ('r','j','success',1)`).run();
  const ins = db.prepare(
    `INSERT INTO logs (run_id,level,message,timestamp) VALUES ('r','info',?,1)`,
  );
  db.transaction(() => {
    for (let i = 0; i < logRows; i++) ins.run(`copied file number ${i} with some padding text`);
  })();
  // Closing checkpoints the WAL into the file and removes it, so the bytes
  // below are the whole database; the header keeps WAL mode, like a live one.
  db.close();
}

describe('schema newer than this build (#194)', () => {
  it('refuses to open, names both versions and writes nothing', () => {
    const p = dbFile();
    seed(p);
    const raw = new Database(p);
    raw.prepare('INSERT INTO schema_version (version) VALUES (99)').run();
    raw.close();
    const before = hashOf(p);

    let caught: unknown;
    try {
      createDatabase(p);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DatabaseTooNewError);
    const err = caught as DatabaseTooNewError;
    expect(err.code).toBe('DB_SCHEMA_TOO_NEW');
    expect(err.found).toBe(99);
    expect(err.supported).toBe(LATEST_SCHEMA_VERSION);

    expect(hashOf(p)).toBe(before);
    const check = new Database(p, { readonly: true });
    expect(check.prepare('SELECT MAX(version) AS v FROM schema_version').get()).toEqual({ v: 99 });
    check.close();
  });

  it('opens a database at exactly the latest version', () => {
    const p = dbFile();
    seed(p);
    const db = createDatabase(p);
    db.close();
  });
});

describe('damaged or unreadable database (#99)', () => {
  it('a file that is not a database throws DatabaseCorruptError and stays untouched', () => {
    const p = dbFile();
    writeFileSync(p, randomBytes(4096));
    const before = hashOf(p);
    expect(() => createDatabase(p)).toThrow(DatabaseCorruptError);
    try {
      createDatabase(p);
    } catch (err) {
      expect((err as DatabaseCorruptError).code).toBe('DB_CORRUPT');
    }
    expect(hashOf(p)).toBe(before);
  });

  it('a damaged schema page throws DatabaseCorruptError', () => {
    const p = dbFile();
    seed(p);
    // Page 1 holds sqlite_schema after the 100-byte file header.
    const fd = openSync(p, 'r+');
    writeSync(fd, Buffer.alloc(200, 0xa5), 0, 200, 100);
    closeSync(fd);
    const before = hashOf(p);
    expect(() => createDatabase(p)).toThrow(DatabaseCorruptError);
    expect(hashOf(p)).toBe(before);
  });

  it('damage the open itself never reads (a data page) is found by the start check', () => {
    const p = dbFile();
    seed(p, 3000);
    const probe = new Database(p, { readonly: true });
    const pageSize = probe.pragma('page_size', { simple: true }) as number;
    const { rootpage } = probe
      .prepare(`SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'logs'`)
      .get() as { rootpage: number };
    probe.close();
    expect(rootpage).toBeGreaterThan(1);
    // Wreck the b-tree page header of the logs table's root page.
    const fd = openSync(p, 'r+');
    writeSync(fd, Buffer.alloc(16, 0xff), 0, 16, (rootpage - 1) * pageSize);
    closeSync(fd);
    const before = hashOf(p);

    expect(() => createDatabase(p)).toThrow(DatabaseCorruptError);
    expect(hashOf(p)).toBe(before);
  });

  it('a healthy file database opens (the start check passes)', () => {
    const p = dbFile();
    seed(p, 100);
    const db = createDatabase(p);
    expect(db.prepare('SELECT COUNT(*) AS n FROM logs').get()).toEqual({ n: 100 });
    db.close();
  });
});

// Follow-up of #99: quick_check reads every page, synchronously, in the
// Electron main process. Measured cold (page cache dropped) on a 160 MB /
// 1 M-row file: ~2.4 s — past the 1.5 s cold-start budget on its own. After
// a clean shutdown of the SAME file (size, mtime, inode unchanged and no WAL
// left) it is skipped; after a crash, a restore or any change it runs.
describe('start check after a clean shutdown', () => {
  it('is skipped for the file a clean shutdown left, and runs again on the next start', () => {
    const p = dbFile();
    seed(p, 10);
    markCleanShutdown(p);
    const seen: boolean[] = [];

    createDatabase(p, { onHealthCheck: ({ ran }) => seen.push(ran) }).close();
    // No marker this time: the last close was not marked (a crash).
    createDatabase(p, { onHealthCheck: ({ ran }) => seen.push(ran) }).close();

    expect(seen).toEqual([false, true]);
  });

  it('runs when the file changed after the clean shutdown (damage, a restore)', () => {
    const p = dbFile();
    seed(p, 3000);
    markCleanShutdown(p);
    const probe = new Database(p, { readonly: true });
    const pageSize = probe.pragma('page_size', { simple: true }) as number;
    const { rootpage } = probe
      .prepare(`SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'logs'`)
      .get() as { rootpage: number };
    probe.close();
    const fd = openSync(p, 'r+');
    writeSync(fd, Buffer.alloc(16, 0xff), 0, 16, (rootpage - 1) * pageSize);
    closeSync(fd);
    // Same size; a coarse mtime could even match — the inode check and the
    // mtime together decide, and a write through the file keeps the inode.
    utimesSync(p, new Date(), new Date(Date.now() + 5000));

    expect(() => createDatabase(p)).toThrow(DatabaseCorruptError);
  });

  it('runs when the file was swapped for another one (a restore renames into place)', () => {
    const p = dbFile();
    seed(p, 10);
    markCleanShutdown(p);
    const other = `${p}.other`;
    seed(other, 10);
    renameSync(other, p);
    const seen: boolean[] = [];

    createDatabase(p, { onHealthCheck: ({ ran }) => seen.push(ran) }).close();

    expect(seen).toEqual([true]);
  });

  it('reports how long the check took', () => {
    const p = dbFile();
    seed(p, 10);
    let ms = -1;

    createDatabase(p, { onHealthCheck: (r) => (ms = r.ms) }).close();

    expect(ms).toBeGreaterThanOrEqual(0);
  });
});
