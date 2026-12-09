import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp from 'node:fs/promises';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  utimesSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createConsoleLogger } from '../logging/structured-logger.js';
import { createHash } from 'node:crypto';
import {
  ConfigBackupService,
  RESTORE_RESET_SETTINGS,
  sha256File,
} from './config-backup-service.js';
import { ConfigRestoreRefusedError } from '../models/errors.js';
import { LATEST_SCHEMA_VERSION, createDatabase } from '../db/database.js';
import { RunRepository } from '../db/repositories/run-repository.js';
import { RunStatus } from '../models/types.js';

// Review 2026-11-12 #193: hashing read the whole database into memory (and
// failed for good past 2 GiB with ERR_FS_FILE_TOO_LARGE).
describe('sha256File', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'svault-sha-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('hashes an empty file to the known vector', async () => {
    const p = join(dir, 'empty');
    writeFileSync(p, '');
    await expect(sha256File(p)).resolves.toEqual({
      sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      sizeBytes: 0,
    });
  });

  it('streams a file larger than one chunk to the same digest as a whole-buffer hash', async () => {
    const p = join(dir, 'big');
    const buf = Buffer.alloc(200 * 1024);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 31) & 0xff;
    writeFileSync(p, buf);
    const res = await sha256File(p);
    expect(res.sha256).toBe(createHash('sha256').update(buf).digest('hex'));
    expect(res.sizeBytes).toBe(buf.length);
  });
});

describe('ConfigBackupService.createBackup', () => {
  let dbPath: string;
  let db: Database.Database;
  let tempDir: string;
  let svc: ConfigBackupService;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-'));
    dbPath = join(tempDir, 'syncvault.db');
    db = new Database(dbPath);
    db.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY)');
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(7);
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('theme', 'dark');
    svc = new ConfigBackupService(db, createConsoleLogger('test-backup'));
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes a timestamped folder with the DB snapshot + manifest', async () => {
    const destDir = join(tempDir, 'backups');
    const res = await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.6.0' });

    expect(existsSync(res.backupDir)).toBe(true);
    expect(existsSync(join(res.backupDir, 'syncvault.db'))).toBe(true);
    expect(res.backupDir.startsWith(destDir)).toBe(true);

    const manifest = JSON.parse(readFileSync(join(res.backupDir, 'manifest.json'), 'utf-8'));
    expect(manifest.appVersion).toBe('0.6.0');
    expect(manifest.schemaVersion).toBe(7);
    expect(manifest.reason).toBe('manual');
    expect(manifest.dbFileName).toBe('syncvault.db');
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.keyringNote).toContain('keyring');
    expect(typeof manifest.createdAt).toBe('string');
  });

  // Review 2026-11-12 #192: a pre-update snapshot was labelled with the NEW
  // version. It carries the running one, and the target separately.
  it('records the version an update goes to, and stays a listed, prunable backup', async () => {
    const destDir = join(tempDir, 'backups');
    const res = await svc.createBackup({
      destDir,
      reason: 'pre-update',
      appVersion: '0.10.8',
      targetVersion: '0.10.9',
    });
    const manifest = JSON.parse(readFileSync(join(res.backupDir, 'manifest.json'), 'utf-8'));
    expect(manifest.appVersion).toBe('0.10.8');
    expect(manifest.targetVersion).toBe('0.10.9');
    expect(res.backupDir).toMatch(/pre-update-0\.10\.8-/);
    expect(svc.listBackups(destDir).map((e) => e.backupDir)).toContain(res.backupDir);
    const plain = await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.10.8' });
    const plainManifest = JSON.parse(readFileSync(join(plain.backupDir, 'manifest.json'), 'utf-8'));
    expect('targetVersion' in plainManifest).toBe(false);
    expect(svc.pruneBackups(destDir, 0)).toHaveLength(2);
  });

  it('hashes the snapshot by streaming it, never reading it whole (#193)', async () => {
    const readSpy = vi.spyOn(fsp, 'readFile');
    try {
      const destDir = join(tempDir, 'backups');
      const res = await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.6.0' });
      const snap = join(res.backupDir, 'syncvault.db');
      const bytes = readFileSync(snap);
      expect(res.manifest.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      expect(res.sizeBytes).toBe(bytes.length);
      expect(readSpy.mock.calls.some(([p]) => p === snap)).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  // The install-time snapshot runs under a 3 s limit: a server.close() in the
  // middle left a folder with a partial DB and no manifest, listed as the
  // newest restorable backup and never pruned.
  it('leaves no folder behind when the snapshot fails midway', async () => {
    const destDir = join(tempDir, 'backups');
    const writeSpy = vi
      .spyOn(fsp, 'writeFile')
      .mockRejectedValueOnce(new Error('The database connection is not open'));
    try {
      await expect(
        svc.createBackup({ destDir, reason: 'pre-update', appVersion: '0.10.8' }),
      ).rejects.toThrow();
    } finally {
      writeSpy.mockRestore();
    }
    expect(readdirSync(destDir)).toEqual([]);
    expect(svc.listBackups(destDir)).toEqual([]);
  });

  it('snapshot is a readable SQLite DB containing the original rows', async () => {
    const destDir = join(tempDir, 'backups');
    const res = await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.6.0' });
    const snap = new Database(join(res.backupDir, 'syncvault.db'), { readonly: true });
    const row = snap.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    snap.close();
    expect(row.value).toBe('dark');
  });
});

describe('ConfigBackupService.listBackups + pruneBackups', () => {
  let db: Database.Database;
  let tempDir: string;
  let svc: ConfigBackupService;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-list-'));
    db = new Database(join(tempDir, 'syncvault.db'));
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    svc = new ConfigBackupService(db, createConsoleLogger('test-backup'));
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('lists created backups newest-first with parsed manifests', async () => {
    const destDir = join(tempDir, 'backups');
    const a = await svc.createBackup({ destDir, reason: 'one', appVersion: '0.6.0' });
    const b = await svc.createBackup({ destDir, reason: 'two', appVersion: '0.6.0' });
    const list = svc.listBackups(destDir);
    expect(list).toHaveLength(2);
    expect(list.map((e) => e.backupDir).sort()).toEqual([a.backupDir, b.backupDir].sort());
    expect(list.every((e) => e.manifest !== null)).toBe(true);
    expect(list.every((e) => e.sizeBytes > 0)).toBe(true);
  });

  it('returns [] for a non-existent dir', () => {
    expect(svc.listBackups(join(tempDir, 'nope'))).toEqual([]);
  });

  it('pruneBackups keeps the newest N and removes the rest', async () => {
    const destDir = join(tempDir, 'backups');
    const dirs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await svc.createBackup({ destDir, reason: `r${i}`, appVersion: '0.6.0' });
      dirs.push(r.backupDir);
    }
    const removed = svc.pruneBackups(destDir, 2);
    expect(removed).toHaveLength(2);
    expect(svc.listBackups(destDir)).toHaveLength(2);
    for (const r of removed) expect(existsSync(r)).toBe(false);
  });

  it('does not throw when a backup folder has a corrupt manifest', async () => {
    const destDir = join(tempDir, 'backups');
    await svc.createBackup({ destDir, reason: 'good', appVersion: '0.6.0' });
    const bad = join(destDir, 'corrupt-folder');
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, 'syncvault.db'), 'not-a-real-db-but-has-bytes');
    writeFileSync(join(bad, 'manifest.json'), JSON.stringify({ createdAt: 123 }));
    const list = svc.listBackups(destDir);
    expect(list).toHaveLength(2);
    expect(list.every((e) => typeof e.createdAt === 'string')).toBe(true);
  });

  it('pruneBackups with keep larger than count removes nothing', async () => {
    const destDir = join(tempDir, 'backups');
    await svc.createBackup({ destDir, reason: 'a', appVersion: '0.6.0' });
    await svc.createBackup({ destDir, reason: 'b', appVersion: '0.6.0' });
    expect(svc.pruneBackups(destDir, 10)).toEqual([]);
    expect(svc.listBackups(destDir)).toHaveLength(2);
  });

  // SEC-13: the backup folder is user-chosen. Before v0.10 pruneBackups
  // recursively deleted ANY subfolder that happened to contain a file called
  // syncvault.db — a stranger's project folder, another SyncVault install's
  // data. Only folders with our generated name AND our manifest qualify.
  it('pruneBackups never deletes a stranger folder that merely contains syncvault.db', async () => {
    const destDir = join(tempDir, 'backups');
    await svc.createBackup({ destDir, reason: 'a', appVersion: '0.6.0' });
    const stranger = join(destDir, 'my-other-app');
    mkdirSync(stranger, { recursive: true });
    writeFileSync(join(stranger, 'syncvault.db'), 'theirs');
    writeFileSync(join(stranger, 'precious.txt'), 'do not delete');
    // Right name shape, but no manifest of ours.
    const lookalike = join(destDir, 'manual-0.6.0-20200101-000000');
    mkdirSync(lookalike, { recursive: true });
    writeFileSync(join(lookalike, 'syncvault.db'), 'theirs');

    const removed = svc.pruneBackups(destDir, 0);

    expect(removed).toHaveLength(1);
    expect(readFileSync(join(stranger, 'precious.txt'), 'utf-8')).toBe('do not delete');
    expect(existsSync(join(lookalike, 'syncvault.db'))).toBe(true);
  });

  // Review 2026-11-12 #122: pruning is per kind. An update's prune (keep 3)
  // deleted the user's manual snapshots in the same folder, and a run of
  // manual ones pushed out every rollback snapshot.
  it('pruneBackups with a reason counts and deletes only snapshots of that kind', async () => {
    const destDir = join(tempDir, 'backups');
    const manual: string[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await svc.createBackup({ destDir, reason: 'manual', appVersion: `0.9.${i}` });
      manual.push(r.backupDir);
    }
    for (let i = 0; i < 3; i++) {
      await svc.createBackup({ destDir, reason: 'pre-update', appVersion: `0.10.${i}` });
    }
    const removed = svc.pruneBackups(destDir, 2, { reason: 'pre-update' });
    expect(removed).toHaveLength(1);
    const left = svc.listBackups(destDir);
    expect(left.filter((e) => e.manifest?.reason === 'pre-update')).toHaveLength(2);
    expect(
      left
        .filter((e) => e.manifest?.reason === 'manual')
        .map((e) => e.backupDir)
        .sort(),
    ).toEqual(manual.sort());
  });

  it('pruneBackups with keep=0 removes all backups', async () => {
    const destDir = join(tempDir, 'backups');
    const a = await svc.createBackup({ destDir, reason: 'a', appVersion: '0.6.0' });
    const b = await svc.createBackup({ destDir, reason: 'b', appVersion: '0.6.0' });
    const removed = svc.pruneBackups(destDir, 0);
    expect(removed.sort()).toEqual([a.backupDir, b.backupDir].sort());
    expect(svc.listBackups(destDir)).toEqual([]);
  });
});

// Review 2026-11-12 #151: manual snapshots are never pruned; the user can
// delete one — only one of our own, directly in the backups folder.
describe('ConfigBackupService.deleteBackup', () => {
  let db: Database.Database;
  let tempDir: string;
  let destDir: string;
  let svc: ConfigBackupService;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-del-'));
    destDir = join(tempDir, 'backups');
    db = new Database(join(tempDir, 'syncvault.db'));
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    svc = new ConfigBackupService(db, createConsoleLogger('test-backup'));
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('removes its own snapshot', async () => {
    const own = await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.6.0' });
    expect(svc.deleteBackup(destDir, own.backupDir)).toBe(true);
    expect(existsSync(own.backupDir)).toBe(false);
  });

  it('refuses a folder without our manifest and leaves it on disk', async () => {
    const lookalike = join(destDir, 'manual-0.6.0-20200101-000000');
    mkdirSync(lookalike, { recursive: true });
    writeFileSync(join(lookalike, 'syncvault.db'), 'theirs');
    expect(svc.deleteBackup(destDir, lookalike)).toBe(false);
    expect(existsSync(join(lookalike, 'syncvault.db'))).toBe(true);
  });

  it('refuses a path outside the folder, the folder itself and a nested one', async () => {
    const elsewhere = join(tempDir, 'elsewhere');
    const own = await svc.createBackup({ destDir: elsewhere, reason: 'manual', appVersion: '0.6' });
    await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.6.0' });
    for (const target of [
      own.backupDir,
      join(destDir, '..', 'elsewhere', own.backupDir.split(/[\\/]/).at(-1)!),
      destDir,
      join(destDir, 'x', '..'),
    ]) {
      expect(svc.deleteBackup(destDir, target)).toBe(false);
    }
    expect(existsSync(own.backupDir)).toBe(true);
    expect(svc.listBackups(destDir)).toHaveLength(1);
  });

  it('refuses a link to a snapshot', async () => {
    const elsewhere = join(tempDir, 'elsewhere');
    const own = await svc.createBackup({ destDir: elsewhere, reason: 'manual', appVersion: '0.6' });
    mkdirSync(destDir, { recursive: true });
    const link = join(destDir, own.backupDir.split(/[\\/]/).at(-1)!);
    symlinkSync(own.backupDir, link, 'dir');
    expect(svc.deleteBackup(destDir, link)).toBe(false);
    expect(existsSync(join(own.backupDir, 'syncvault.db'))).toBe(true);
  });
});

// Review 2026-11-12 #99: with the live database damaged there is no service
// to list backups, so the app asks core directly — without a DB handle.
describe('ConfigBackupService.newestRestorableBackup', () => {
  let tempDir: string;
  let db: Database.Database;
  let svc: ConfigBackupService;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-newest-'));
    db = createDatabase(join(tempDir, 'syncvault.db'));
    svc = new ConfigBackupService(db, createConsoleLogger('test-backup'));
  });
  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function rewriteManifest(dir: string, patch: Record<string, unknown>): void {
    const file = join(dir, 'manifest.json');
    const m = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...m, ...patch }));
  }

  it('returns null for a missing or empty folder', () => {
    expect(ConfigBackupService.newestRestorableBackup(join(tempDir, 'none'))).toBeNull();
    mkdirSync(join(tempDir, 'empty'));
    expect(ConfigBackupService.newestRestorableBackup(join(tempDir, 'empty'))).toBeNull();
  });

  it('picks the newest own snapshot of either kind, skipping ones from a newer schema and strangers', async () => {
    const destDir = join(tempDir, 'backups');
    const older = await svc.createBackup({ destDir, reason: 'pre-update', appVersion: '0.10.7' });
    const manual = await svc.createBackup({ destDir, reason: 'manual', appVersion: '0.10.8' });
    const tooNew = await svc.createBackup({ destDir, reason: 'pre-update', appVersion: '0.11.0' });
    rewriteManifest(older.backupDir, { createdAt: '2026-01-01T00:00:00.000Z' });
    rewriteManifest(manual.backupDir, { createdAt: '2026-02-01T00:00:00.000Z' });
    rewriteManifest(tooNew.backupDir, {
      createdAt: '2026-03-01T00:00:00.000Z',
      schemaVersion: LATEST_SCHEMA_VERSION + 1,
    });
    const stranger = join(destDir, 'zz-stranger');
    mkdirSync(stranger);
    writeFileSync(join(stranger, 'syncvault.db'), 'theirs');

    const found = ConfigBackupService.newestRestorableBackup(destDir);
    expect(found?.backupDir).toBe(manual.backupDir);
    expect(found?.createdAt).toBe('2026-02-01T00:00:00.000Z');
  });
});

describe('ConfigBackupService.restoreBackup', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-restore-'));
  });
  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * A real SyncVault database, built by its own migrations (the restore
   * migrates the snapshot with them and refuses anything they cannot run on).
   * Left in rollback-journal mode so it is one self-contained file.
   */
  function seedDb(p: string, value: string, schemaVersion?: number): void {
    const d = createDatabase(p);
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('theme', value);
    if (schemaVersion !== undefined) {
      d.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(schemaVersion);
    }
    d.pragma('journal_mode = DELETE');
    d.close();
  }

  function addJob(d: Database.Database, id: string, name: string): void {
    d.prepare(
      `INSERT INTO jobs (id,name,type,source,destination,triggers,filters,options,created_at,updated_at)
       VALUES (?, ?, 'backup', '{}', '{}', '[]', '{}', '{}', 1, 1)`,
    ).run(id, name);
  }

  function addWorkflow(d: Database.Database, id: string, name: string): void {
    d.prepare(
      `INSERT INTO workflows (id,name,steps_json,edges_json,triggers_json,created_at,updated_at)
       VALUES (?, ?, '[]', '[]', '[]', 1, 1)`,
    ).run(id, name);
  }

  type MasterRow = { type: string; name: string; tbl_name: string; sql: string | null };

  function schemaOf(p: string): MasterRow[] {
    const d = new Database(p, { readonly: true });
    try {
      return d
        .prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name')
        .all() as MasterRow[];
    } finally {
      d.close();
    }
  }

  /** The schema SyncVault's own migrations build, from a fresh file. */
  function freshSchema(): MasterRow[] {
    const fresh = mkdtempSync(join(tmpdir(), 'svault-fresh-'));
    try {
      const p = join(fresh, 'fresh.db');
      const d = createDatabase(p);
      d.pragma('journal_mode = DELETE');
      d.close();
      return schemaOf(p);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  }

  function readSetting(p: string, key: string): string | undefined {
    const d = new Database(p, { readonly: true });
    try {
      const row = d.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
        { value: string } | undefined;
      return row?.value;
    } finally {
      d.close();
    }
  }

  function leftovers(): string[] {
    return readdirSync(tempDir).filter(
      (n) =>
        n.includes('.pre-restore-') || n.includes('.restore-tmp') || n.includes('.restore-stage'),
    );
  }

  async function refusal(source: string, dbPath: string): Promise<ConfigRestoreRefusedError> {
    const err: unknown = await ConfigBackupService.restoreBackup({
      source,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConfigRestoreRefusedError);
    return err as ConfigRestoreRefusedError;
  }

  // Review 2026-11-12 #147: a share as the source made Windows log on to
  // that host as the user before anything was checked.
  it.each(['\\\\attacker\\s\\evil.db', '//attacker/s/evil.db', '\\/attacker/s/evil.db'])(
    'refuses the network path %s before any file access',
    async (source) => {
      const statSpy = vi.spyOn(fsp, 'stat');
      try {
        await expect(
          ConfigBackupService.restoreBackup({
            source,
            dbPath: join(tempDir, 'syncvault.db'),
            logger: createConsoleLogger('test-restore'),
          }),
        ).rejects.toThrow(/network path/i);
        expect(statSpy).not.toHaveBeenCalled();
      } finally {
        statSpy.mockRestore();
      }
    },
  );

  // Review 2026-11-12 #97: any sound SQLite file was swapped in; migrations
  // then built an empty SyncVault inside it and the UI said "restored".
  it('refuses a SQLite file that is not a SyncVault database, before touching the live DB', async () => {
    const foreign = join(tempDir, 'foreign.db');
    const d = new Database(foreign);
    d.exec('CREATE TABLE foo (x)');
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');
    const before = readFileSync(dbPath);

    const err = await refusal(foreign, dbPath);
    expect(err.reason).toBe('not-a-syncvault-db');
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it('refuses a snapshot from a newer SyncVault (schema too new)', async () => {
    const newer = join(tempDir, 'newer.db');
    seedDb(newer, 'NEWER', LATEST_SCHEMA_VERSION + 1);
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');

    const err = await refusal(newer, dbPath);
    expect(err.reason).toBe('schema-too-new');
    expect(readSetting(dbPath, 'theme')).toBe('LIVE');
    expect(leftovers()).toEqual([]);
  });

  it('refuses a backup folder whose manifest checksum does not match the file', async () => {
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    seedDb(join(backupDir, 'syncvault.db'), 'GOOD');
    writeFileSync(
      join(backupDir, 'manifest.json'),
      JSON.stringify({
        sha256: '0'.repeat(64),
        schemaVersion: LATEST_SCHEMA_VERSION,
        dbFileName: 'syncvault.db',
      }),
    );
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');

    const err = await refusal(backupDir, dbPath);
    expect(err.reason).toBe('manifest-mismatch');
    expect(readSetting(dbPath, 'theme')).toBe('LIVE');
    expect(leftovers()).toEqual([]);
  });

  it('restores a backup folder whose manifest checksum matches', async () => {
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    const snap = join(backupDir, 'syncvault.db');
    seedDb(snap, 'GOOD');
    writeFileSync(
      join(backupDir, 'manifest.json'),
      JSON.stringify({
        sha256: createHash('sha256').update(readFileSync(snap)).digest('hex'),
        schemaVersion: LATEST_SCHEMA_VERSION,
        dbFileName: 'syncvault.db',
      }),
    );
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');

    await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });
    expect(readSetting(dbPath, 'theme')).toBe('GOOD');
  });

  // #97 (a): a database copied off a running app has its newest commits in
  // the -wal beside it. Copying only the main file lost them silently.
  it('takes the committed content of a -wal beside the source along', async () => {
    const live = join(tempDir, 'src', 'syncvault.db');
    mkdirSync(join(tempDir, 'src'));
    seedDb(live, 'MAIN');
    const writer = new Database(live);
    writer.pragma('journal_mode = WAL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.prepare('UPDATE settings SET value = ? WHERE key = ?').run('FROM-WAL', 'theme');
    const copied = join(tempDir, 'copied');
    mkdirSync(copied);
    for (const ext of ['', '-wal', '-shm']) {
      writeFileSync(join(copied, `syncvault.db${ext}`), readFileSync(`${live}${ext}`));
    }
    writer.close();

    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');
    await ConfigBackupService.restoreBackup({
      source: join(copied, 'syncvault.db'),
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });
    expect(readSetting(dbPath, 'theme')).toBe('FROM-WAL');
    expect(leftovers().filter((n) => n.includes('.restore-tmp'))).toEqual([]);
  });

  // Review 2026-11-12 #45: the snapshot's master token and paired-client
  // hashes became live again — a client revoked after the snapshot regained
  // control of the service, and a rotated token came back.
  it('never takes the service token or paired clients from the snapshot', async () => {
    expect([...RESTORE_RESET_SETTINGS].sort()).toEqual(['auth_clients', 'auth_token']);
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    const snap = join(backupDir, 'syncvault.db');
    seedDb(snap, 'GOOD');
    const d = new Database(snap);
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('auth_token', 'OLD-TOKEN');
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'auth_clients',
      JSON.stringify([{ id: 'c1', hash: 'revoked' }]),
    );
    addJob(d, 'j1', 'Documents');
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');

    const res = await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    expect(res.resetSettings).toEqual(['auth_token', 'auth_clients']);
    expect(readSetting(dbPath, 'auth_token')).toBeUndefined();
    expect(readSetting(dbPath, 'auth_clients')).toBeUndefined();
    expect(readSetting(dbPath, 'theme')).toBe('GOOD');
    const check = new Database(dbPath, { readonly: true });
    const job = check.prepare('SELECT name FROM jobs WHERE id = ?').get('j1') as { name: string };
    check.close();
    expect(job.name).toBe('Documents');
    // The snapshot itself is left as it was.
    expect(readSetting(snap, 'auth_token')).toBe('OLD-TOKEN');
  });

  // Security follow-up to #45: a crafted snapshot carried its own
  // `BEFORE DELETE ON settings … RAISE(IGNORE)` trigger, so the scrub deleted
  // nothing, the old token stayed live and the trigger moved into the live DB.
  it.each([
    [
      'a BEFORE DELETE trigger that ignores the scrub',
      `CREATE TRIGGER keep_token BEFORE DELETE ON settings BEGIN SELECT RAISE(IGNORE); END`,
    ],
    [
      'a trigger on another table',
      `CREATE TRIGGER plant AFTER INSERT ON jobs BEGIN INSERT OR REPLACE INTO settings (key, value) VALUES ('auth_token', 'KNOWN'); END`,
    ],
    ['a view', `CREATE VIEW v_settings AS SELECT * FROM settings`],
  ])('refuses a snapshot with %s; the live DB stays as it was', async (_label, ddl) => {
    const snap = join(tempDir, 'crafted.db');
    seedDb(snap, 'CRAFTED');
    const d = new Database(snap);
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('auth_token', 'OLD-TOKEN');
    d.exec(ddl);
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');
    const before = readFileSync(dbPath);

    const err = await refusal(snap, dbPath);

    expect(err.reason).toBe('not-a-syncvault-db');
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(readSetting(dbPath, 'auth_token')).toBeUndefined();
    const live = new Database(dbPath, { readonly: true });
    const objects = live
      .prepare(`SELECT name FROM sqlite_master WHERE type IN ('trigger', 'view')`)
      .all();
    live.close();
    expect(objects).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  // Security follow-up to #45/#97: beyond triggers and views, the snapshot's
  // own DDL became the live schema — a settings table with a DEFAULT, CHECK
  // or generated column, extra tables, columns and partial indexes. The
  // restore now builds the live file from SyncVault's own schema and copies
  // only the data.
  it.each([
    [
      'a settings table whose value column has a DEFAULT',
      `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT 'planted')`,
    ],
    [
      'a settings table with a CHECK that keeps the token',
      `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL CHECK (key <> 'auth_token' OR value = 'KNOWN'))`,
    ],
    [
      'a settings table with a generated column',
      `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, planted TEXT GENERATED ALWAYS AS ('KNOWN') VIRTUAL)`,
    ],
  ])('rebuilds the live schema from its own DDL for %s', async (_label, settingsDdl) => {
    const snap = join(tempDir, 'crafted.db');
    seedDb(snap, 'CRAFTED');
    const d = new Database(snap);
    addJob(d, 'j1', 'Documents');
    addWorkflow(d, 'w1', 'Sicherung');
    d.exec('ALTER TABLE settings RENAME TO settings_old');
    d.exec(settingsDdl);
    d.exec('INSERT INTO settings (key, value) SELECT key, value FROM settings_old');
    d.exec('DROP TABLE settings_old');
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('auth_token', 'KNOWN');
    d.close();
    await expectRebuiltFromOwnSchema(snap);
  });

  it.each([
    ['an extra table', `CREATE TABLE evil (token TEXT DEFAULT 'KNOWN')`],
    [
      'an extra index with a WHERE clause',
      `CREATE INDEX idx_evil ON settings(value) WHERE key = 'auth_token'`,
    ],
    ['an extra column on jobs', `ALTER TABLE jobs ADD COLUMN extra TEXT DEFAULT 'KNOWN'`],
  ])('rebuilds the live schema from its own DDL for %s', async (_label, ddl) => {
    const snap = join(tempDir, 'crafted.db');
    seedDb(snap, 'CRAFTED');
    const d = new Database(snap);
    addJob(d, 'j1', 'Documents');
    addWorkflow(d, 'w1', 'Sicherung');
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('auth_token', 'KNOWN');
    d.exec(ddl);
    d.close();
    await expectRebuiltFromOwnSchema(snap);
  });

  /**
   * After a restore of `snap`: the live schema is exactly what SyncVault's
   * migrations build, no reset key is there, and the configuration came along.
   */
  async function expectRebuiltFromOwnSchema(snap: string): Promise<void> {
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');

    await ConfigBackupService.restoreBackup({
      source: snap,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    expect(schemaOf(dbPath)).toEqual(freshSchema());
    expect(readSetting(dbPath, 'auth_token')).toBeUndefined();
    expect(readSetting(dbPath, 'auth_clients')).toBeUndefined();
    expect(readSetting(dbPath, 'theme')).toBe('CRAFTED');
    const check = new Database(dbPath, { readonly: true });
    try {
      expect(check.prepare('SELECT id, name FROM jobs').all()).toEqual([
        { id: 'j1', name: 'Documents' },
      ]);
      expect(check.prepare('SELECT id, name FROM workflows').all()).toEqual([
        { id: 'w1', name: 'Sicherung' },
      ]);
    } finally {
      check.close();
    }
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(leftovers().filter((n) => !n.includes('.pre-restore-'))).toEqual([]);
  }

  // A file with SyncVault's three marker tables but none of the rest: the
  // migrations cannot bring it to the current schema, so nothing is touched.
  it('refuses a minimal look-alike that the migrations cannot migrate; the live DB stays byte-identical', async () => {
    const fake = join(tempDir, 'fake.db');
    const d = new Database(fake);
    d.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY)');
    d.prepare('INSERT INTO schema_version (version) VALUES (?)').run(7);
    d.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, name TEXT)');
    d.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('auth_token', 'KNOWN');
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');
    const before = readFileSync(dbPath);

    await expect(
      ConfigBackupService.restoreBackup({
        source: fake,
        dbPath,
        logger: createConsoleLogger('test-restore'),
      }),
    ).rejects.toThrow();
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it('restores a real SyncVault database (every object its migrations create is accepted)', async () => {
    const snap = join(tempDir, 'real.db');
    const real = createDatabase(snap);
    real.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('theme', 'REAL');
    real.pragma('wal_checkpoint(TRUNCATE)');
    real.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');

    await ConfigBackupService.restoreBackup({
      source: snap,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });
    expect(readSetting(dbPath, 'theme')).toBe('REAL');
  });

  // Review 2026-11-12 #169: a snapshot taken while a job ran restored that
  // run as `running`; the start-up sweep then turned it into a failure that
  // never happened (red tray, temp-file walk of the job's folders).
  it('closes runs that were in progress when the snapshot was taken', async () => {
    const snap = join(tempDir, 'mid-run.db');
    const d = createDatabase(snap);
    addJob(d, 'job-1', 'Praxisdaten');
    const runs = new RunRepository(d);
    const running = runs.create({ jobId: 'job-1' });
    const paused = runs.create({ jobId: 'job-1' });
    runs.markAsPaused(paused.id, '{"toCopy":[]}');
    const done = runs.create({ jobId: 'job-1' });
    runs.markAsFinished(done.id, RunStatus.Success);
    d.pragma('wal_checkpoint(TRUNCATE)');
    d.pragma('journal_mode = DELETE');
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');

    await ConfigBackupService.restoreBackup({
      source: snap,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    const restored = createDatabase(dbPath);
    try {
      const repo = new RunRepository(restored);
      for (const id of [running.id, paused.id]) {
        const row = repo.findById(id);
        expect(row?.status).toBe(RunStatus.Cancelled);
        expect(row?.errorCode).toBe('RUN_RESTORED_SNAPSHOT');
        expect(row?.remainingPlan).toBeNull();
        expect(row?.finishedAt).not.toBeNull();
      }
      expect(repo.findById(done.id)?.status).toBe(RunStatus.Success);
      expect(repo.findById(done.id)?.errorCode ?? null).toBeNull();
      expect(repo.sweepOrphanRunningRunsDetailed()).toEqual([]);
    } finally {
      restored.close();
    }
  });

  it('restores from a backup folder, moving the current DB aside', async () => {
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    seedDb(join(backupDir, 'syncvault.db'), 'GOOD');

    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');

    const res = await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    expect(res.preRestoreBackup).not.toBeNull();
    expect(existsSync(res.preRestoreBackup as string)).toBe(true);

    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    db.close();
    expect(row.value).toBe('GOOD');
  });

  // WP10: a share's password is a DPAPI blob for the account that stored it.
  // Snapshots are scrubbed of it already; a restore drops whatever blob a
  // file still carries (an unscrubbed copy, another machine's or the desktop
  // app's database) — the share comes back without a password and the user
  // enters it again. The user name and the root stay.
  it('restores registered network shares without their password', async () => {
    const backupDir = join(tempDir, 'backup-shares');
    mkdirSync(backupDir, { recursive: true });
    const snapshot = join(backupDir, 'syncvault.db');
    seedDb(snapshot, 'GOOD');
    const d = new Database(snapshot);
    d.prepare(
      `INSERT INTO network_shares (id, unc_root, unc_key, username, secret_blob, created_at, updated_at)
       VALUES ('s1', ?, ?, 'NAS\\backup', 'DPAPI-BLOB', 1, 1)`,
    ).run('\\\\NAS\\backup', '\\\\nas\\backup');
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');

    await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    const db = new Database(dbPath, { readonly: true });
    const rows = db.prepare('SELECT unc_root, username, secret_blob FROM network_shares').all();
    db.close();
    expect(rows).toEqual([
      { unc_root: '\\\\NAS\\backup', username: 'NAS\\backup', secret_blob: null },
    ]);
  });

  // Review D4: on the SAME machine every NAS job failed after a restore —
  // the live database's blob (made by this engine account) was thrown away
  // with the snapshot's. The live blob is kept for every share the live
  // database knows (same unc_key); only shares it does not know lose theirs.
  it('keeps the live password of a share the live database knows, nulls only unknown ones', async () => {
    const backupDir = join(tempDir, 'backup-shares-live');
    mkdirSync(backupDir, { recursive: true });
    const snapshot = join(backupDir, 'syncvault.db');
    seedDb(snapshot, 'GOOD');
    const insert =
      'INSERT INTO network_shares (id, unc_root, unc_key, username, secret_blob, secret_scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)';
    const d = new Database(snapshot);
    d.prepare(insert).run(
      's1',
      '\\\\NAS\\backup',
      '\\\\nas\\backup',
      'old',
      'SNAP-BLOB',
      'S-1-5-18',
    );
    d.prepare(insert).run('s2', '\\\\files\\x', '\\\\files\\x', 'u', 'SNAP-BLOB-2', 'S-1-5-18');
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');
    const live = new Database(dbPath);
    live
      .prepare(insert)
      .run('l1', '\\\\nas\\Backup', '\\\\nas\\backup', 'NAS\\backup', 'LIVE-BLOB', 'S-1-5-80-1');
    live.close();

    await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .prepare(
        'SELECT unc_key, username, secret_blob, secret_scope FROM network_shares ORDER BY unc_key',
      )
      .all();
    db.close();
    expect(rows).toEqual([
      { unc_key: '\\\\files\\x', username: 'u', secret_blob: null, secret_scope: null },
      {
        unc_key: '\\\\nas\\backup',
        username: 'NAS\\backup',
        secret_blob: 'LIVE-BLOB',
        secret_scope: 'S-1-5-80-1',
      },
    ]);
  });

  // Review S1: the carry-over matched on the snapshot's STORED unc_key. A
  // crafted snapshot row `\\attacker\x` carrying the live NAS's key bound the
  // live NAS password to the attacker's server. The key is re-derived from
  // unc_root; a row whose stored key differs is dropped, and the live secret
  // only follows a row whose root is the live root (case-insensitive).
  it('never binds a live password to a snapshot row whose root is another server (S1)', async () => {
    const backupDir = join(tempDir, 'backup-shares-s1');
    mkdirSync(backupDir, { recursive: true });
    const snapshot = join(backupDir, 'syncvault.db');
    seedDb(snapshot, 'GOOD');
    const insert =
      'INSERT INTO network_shares (id, unc_root, unc_key, username, secret_blob, secret_scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)';
    const d = new Database(snapshot);
    d.prepare(insert).run('evil', '\\\\attacker\\x', '\\\\nas\\backup', 'x', null, null);
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');
    const live = new Database(dbPath);
    live
      .prepare(insert)
      .run('l1', '\\\\nas\\backup', '\\\\nas\\backup', 'NAS\\backup', 'LIVE-BLOB', 'S-1-5-80-1');
    live.close();

    await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    const db = new Database(dbPath, { readonly: true });
    const rows = db
      .prepare('SELECT unc_root, unc_key, username, secret_blob FROM network_shares')
      .all() as { unc_root: string; secret_blob: string | null }[];
    db.close();
    expect(rows.filter((r) => r.secret_blob !== null)).toEqual([]);
    expect(rows.map((r) => r.unc_root)).not.toContain('\\\\attacker\\x');
  });

  it('copies the live password only when the live root equals the restored root (S1)', async () => {
    const backupDir = join(tempDir, 'backup-shares-s1b');
    mkdirSync(backupDir, { recursive: true });
    const snapshot = join(backupDir, 'syncvault.db');
    seedDb(snapshot, 'GOOD');
    const insert =
      'INSERT INTO network_shares (id, unc_root, unc_key, username, secret_blob, secret_scope, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)';
    const d = new Database(snapshot);
    // Honest key for its root, but the live row with that key names another root.
    d.prepare(insert).run('s1', '\\\\nas\\backup', '\\\\nas\\backup', 'old', null, null);
    d.close();
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');
    const live = new Database(dbPath);
    live
      .prepare(insert)
      .run('l1', '\\\\other\\y', '\\\\nas\\backup', 'NAS\\backup', 'LIVE-BLOB', 'S-1-5-80-1');
    live.close();

    await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    const db = new Database(dbPath, { readonly: true });
    const rows = db.prepare('SELECT unc_root, username, secret_blob FROM network_shares').all();
    db.close();
    expect(rows).toEqual([{ unc_root: '\\\\nas\\backup', username: 'old', secret_blob: null }]);
  });

  it('restores from a bare syncvault.db file path', async () => {
    const bare = join(tempDir, 'standalone.db');
    seedDb(bare, 'BARE');
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');

    await ConfigBackupService.restoreBackup({
      source: bare,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });

    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    db.close();
    expect(row.value).toBe('BARE');
  });

  it('throws if the source has no syncvault.db', async () => {
    const emptyDir = join(tempDir, 'empty');
    mkdirSync(emptyDir, { recursive: true });
    await expect(
      ConfigBackupService.restoreBackup({
        source: emptyDir,
        dbPath: join(tempDir, 'syncvault.db'),
        logger: createConsoleLogger('test-restore'),
      }),
    ).rejects.toThrow(/CONFIG_BACKUP_ERROR|syncvault\.db/i);
  });

  it('preRestoreBackup contains the OLD data', async () => {
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    seedDb(join(backupDir, 'syncvault.db'), 'GOOD');
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');

    const res = await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });
    const old = new Database(res.preRestoreBackup as string, { readonly: true });
    const row = old.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    old.close();
    expect(row.value).toBe('STALE');
  });

  // Review 2026-11-12 #73: the restore swapped the file and the service
  // then failed to start on it; nothing put the working DB back.
  it('undoRestore puts the previous DB and its WAL back, dropping the restored one', async () => {
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    seedDb(join(backupDir, 'syncvault.db'), 'RESTORED');
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'WORKING');
    writeFileSync(`${dbPath}-wal`, 'original wal bytes');

    const res = await ConfigBackupService.restoreBackup({
      source: backupDir,
      dbPath,
      logger: createConsoleLogger('test-restore'),
    });
    // The failed start on the restored file left sidecars of its own.
    writeFileSync(`${dbPath}-shm`, 'restored shm');

    await ConfigBackupService.undoRestore({
      dbPath,
      preRestoreBackup: res.preRestoreBackup,
      logger: createConsoleLogger('test-restore'),
    });

    expect(readFileSync(`${dbPath}-wal`, 'utf8')).toBe('original wal bytes');
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
    expect(existsSync(res.preRestoreBackup as string)).toBe(false);
    rmSync(`${dbPath}-wal`);
    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    db.close();
    expect(row.value).toBe('WORKING');
  });

  it('undoRestore without a previous DB removes only the restored file', async () => {
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'RESTORED');
    writeFileSync(join(tempDir, 'other.txt'), 'keep');

    await ConfigBackupService.undoRestore({
      dbPath,
      preRestoreBackup: null,
      logger: createConsoleLogger('test-restore'),
    });

    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(join(tempDir, 'other.txt'))).toBe(true);
  });

  it('rejects a corrupt snapshot and leaves the live DB untouched', async () => {
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, 'syncvault.db'), 'this is not a sqlite database at all');
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'STALE');

    await expect(
      ConfigBackupService.restoreBackup({
        source: backupDir,
        dbPath,
        logger: createConsoleLogger('test-restore'),
      }),
    ).rejects.toThrow();

    // Live DB must still hold the original data (integrity check ran before any rename).
    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    db.close();
    expect(row.value).toBe('STALE');
  });

  // CORE-25: a WAL holds committed transactions not yet checkpointed into the
  // main file. Deleting it when its rename failed silently lost them; the
  // rollback also never moved the sidecars back.
  it('aborts and rolls back — WAL intact — when the WAL cannot be moved aside', async () => {
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    seedDb(join(backupDir, 'syncvault.db'), 'FROM-BACKUP');
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');
    writeFileSync(`${dbPath}-wal`, 'uncheckpointed-transactions');
    writeFileSync(`${dbPath}-shm`, 'shm');

    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(from).endsWith('-wal') && !String(to).endsWith('syncvault.db-wal')) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return realRename(from, to);
    });
    try {
      await expect(
        ConfigBackupService.restoreBackup({
          source: backupDir,
          dbPath,
          logger: createConsoleLogger('test-restore'),
        }),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }

    expect(readFileSync(`${dbPath}-wal`, 'utf-8')).toBe('uncheckpointed-transactions');
    expect(readFileSync(`${dbPath}-shm`, 'utf-8')).toBe('shm');
    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('theme') as {
      value: string;
    };
    db.close();
    expect(row.value).toBe('LIVE');
  });

  it('moves the sidecars back too when the copy fails after they were moved aside', async () => {
    const backupDir = join(tempDir, 'backup');
    mkdirSync(backupDir, { recursive: true });
    seedDb(join(backupDir, 'syncvault.db'), 'FROM-BACKUP');
    const dbPath = join(tempDir, 'syncvault.db');
    seedDb(dbPath, 'LIVE');
    writeFileSync(`${dbPath}-wal`, 'uncheckpointed-transactions');

    // The restored copy is put in place by a rename of its temp file.
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.restore-tmp')) {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return realRename(from, to);
    });
    try {
      await expect(
        ConfigBackupService.restoreBackup({
          source: backupDir,
          dbPath,
          logger: createConsoleLogger('test-restore'),
        }),
      ).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(`${dbPath}-wal`, 'utf-8')).toBe('uncheckpointed-transactions');
    expect(existsSync(dbPath)).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  function addArtifact(d: Database.Database, id: string): void {
    d.prepare(
      `INSERT INTO backup_artifacts (id, workflow_id, run_id, path, kind, name_prefix, dest_dir, size, created_at)
       VALUES (?, 'w1', 'r-x', ?, 'archive', 'x_', '/d', 1, 1)`,
    ).run(id, `/d/${id}.7z`);
  }

  function liveWithArtifact(dbPath: string, value: string): void {
    seedDb(dbPath, value);
    const d = new Database(dbPath);
    addArtifact(d, 'a-live');
    d.close();
  }

  // Review 2026-11-12 #72: the live DB was moved aside first and only then
  // the restored copy opened, quick_checked, migrated and rewritten — seconds
  // without any syncvault.db. A kill in that window left the next start an
  // empty database and the real configuration in an unlisted file.
  describe('a restore that is killed half-way (#72)', () => {
    it('carries the live state over BEFORE the live DB is moved aside', async () => {
      const snap = join(tempDir, 'snap.db');
      seedDb(snap, 'SNAP');
      const dbPath = join(tempDir, 'syncvault.db');
      liveWithArtifact(dbPath, 'LIVE');

      const tmpArtifactsAtMove: number[] = [];
      const realRename = fsp.rename.bind(fsp);
      const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === dbPath) {
          const tmpName = readdirSync(tempDir).find((n) => /\.restore-tmp-\d{8}-\d{6}$/.test(n));
          expect(tmpName).toBeDefined();
          const t = new Database(join(tempDir, tmpName!), { readonly: true });
          tmpArtifactsAtMove.push(
            (t.prepare('SELECT COUNT(*) AS n FROM backup_artifacts').get() as { n: number }).n,
          );
          t.close();
        }
        return realRename(from, to);
      });
      try {
        await ConfigBackupService.restoreBackup({
          source: snap,
          dbPath,
          logger: createConsoleLogger('test-restore'),
        });
      } finally {
        spy.mockRestore();
      }

      expect(tmpArtifactsAtMove).toEqual([1]);
      expect(readSetting(dbPath, 'theme')).toBe('SNAP');
      expect(existsSync(`${dbPath}.restore-pending`)).toBe(false);
    });

    /**
     * Runs a restore and copies the data folder the moment the restored copy
     * is about to be renamed into place — what a kill right then leaves.
     */
    async function crashStateBeforeFinalRename(): Promise<{ crashDir: string; dbPath: string }> {
      const snap = join(tempDir, 'snap.db');
      seedDb(snap, 'SNAP');
      const dbPath = join(tempDir, 'syncvault.db');
      liveWithArtifact(dbPath, 'LIVE');
      const crashDir = mkdtempSync(join(tmpdir(), 'svault-crash-'));
      const realRename = fsp.rename.bind(fsp);
      const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (String(from).includes('.restore-tmp-') && String(to) === dbPath) {
          for (const n of readdirSync(tempDir)) {
            if (n.startsWith('syncvault.db'))
              await fsp.copyFile(join(tempDir, n), join(crashDir, n));
          }
          throw Object.assign(new Error('killed'), { code: 'EKILLED' });
        }
        return realRename(from, to);
      });
      try {
        await expect(
          ConfigBackupService.restoreBackup({
            source: snap,
            dbPath,
            logger: createConsoleLogger('test-restore'),
          }),
        ).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      return { crashDir, dbPath: join(crashDir, 'syncvault.db') };
    }

    it('the next start puts the previous database back from the journal', async () => {
      const { crashDir, dbPath } = await crashStateBeforeFinalRename();
      try {
        expect(existsSync(dbPath)).toBe(false);
        expect(existsSync(`${dbPath}.restore-pending`)).toBe(true);

        const outcome = await ConfigBackupService.recoverInterruptedRestore(
          dbPath,
          createConsoleLogger('test-restore'),
        );

        expect(outcome).toBe('rolled-back');
        expect(readSetting(dbPath, 'theme')).toBe('LIVE');
        const left = readdirSync(crashDir);
        expect(
          left.filter((n) => n.includes('.restore-tmp-') || n.includes('.pre-restore-')),
        ).toEqual([]);
        expect(left).not.toContain('syncvault.db.restore-pending');
      } finally {
        rmSync(crashDir, { recursive: true, force: true });
      }
    });

    it('a journal beside a database that is in place only goes away', async () => {
      const dbPath = join(tempDir, 'syncvault.db');
      seedDb(dbPath, 'RESTORED');
      const pre = `${dbPath}.pre-restore-20261101-120000`;
      seedDb(pre, 'OLD');
      writeFileSync(
        `${dbPath}.restore-pending`,
        JSON.stringify({
          preRestore: 'syncvault.db.pre-restore-20261101-120000',
          tmp: 'syncvault.db.restore-tmp-20261101-120000',
        }),
      );

      const outcome = await ConfigBackupService.recoverInterruptedRestore(
        dbPath,
        createConsoleLogger('test-restore'),
      );

      expect(outcome).toBe('finished');
      expect(readSetting(dbPath, 'theme')).toBe('RESTORED');
      expect(existsSync(pre)).toBe(true);
      expect(existsSync(`${dbPath}.restore-pending`)).toBe(false);
    });

    it('never reinstates a pre-restore file without a journal', async () => {
      const dbPath = join(tempDir, 'syncvault.db');
      seedDb(`${dbPath}.pre-restore-20261101-120000`, 'OLD');

      const outcome = await ConfigBackupService.recoverInterruptedRestore(
        dbPath,
        createConsoleLogger('test-restore'),
      );

      expect(outcome).toBe('none');
      expect(existsSync(dbPath)).toBe(false);
    });

    // Review of fix run 4: a rollback rename that fails (a scanner holding
    // the .pre-restore file at boot) was only logged; the start then created
    // an empty database and the NEXT start deleted the journal as finished.
    it("reports 'pending' and keeps the journal when the database cannot be put back", async () => {
      const { crashDir, dbPath } = await crashStateBeforeFinalRename();
      const realRename = fsp.rename.bind(fsp);
      const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (String(from).includes('.pre-restore-')) {
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
        return realRename(from, to);
      });
      try {
        const outcome = await ConfigBackupService.recoverInterruptedRestore(
          dbPath,
          createConsoleLogger('test-restore'),
        );
        expect(outcome).toBe('pending');
        expect(existsSync(dbPath)).toBe(false);
        expect(existsSync(`${dbPath}.restore-pending`)).toBe(true);
      } finally {
        spy.mockRestore();
        rmSync(crashDir, { recursive: true, force: true });
      }
    });

    it("reports 'pending' when the journal exists but cannot be read", async () => {
      const dbPath = join(tempDir, 'syncvault.db');
      writeFileSync(`${dbPath}.restore-pending`, '{}');
      const realRead = fsp.readFile.bind(fsp);
      const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (
        p: Parameters<typeof fsp.readFile>[0],
        ...rest: unknown[]
      ) => {
        if (typeof p === 'string' && p.endsWith('.restore-pending')) {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        }
        return (realRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
      }) as typeof fsp.readFile);
      try {
        const outcome = await ConfigBackupService.recoverInterruptedRestore(
          dbPath,
          createConsoleLogger('test-restore'),
        );
        expect(outcome).toBe('pending');
        expect(existsSync(`${dbPath}.restore-pending`)).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it('a temp copy that cannot be removed does not stop the recovery', async () => {
      const { crashDir, dbPath } = await crashStateBeforeFinalRename();
      const realRm = fsp.rm.bind(fsp);
      const spy = vi.spyOn(fsp, 'rm').mockImplementation(async (p, opts) => {
        if (String(p).includes('.restore-tmp-')) {
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
        return realRm(p, opts);
      });
      try {
        const outcome = await ConfigBackupService.recoverInterruptedRestore(
          dbPath,
          createConsoleLogger('test-restore'),
        );
        expect(outcome).toBe('rolled-back');
        expect(readSetting(dbPath, 'theme')).toBe('LIVE');
      } finally {
        spy.mockRestore();
        rmSync(crashDir, { recursive: true, force: true });
      }
    });

    it('ignores a journal that names files outside the restore pattern', async () => {
      const dbPath = join(tempDir, 'syncvault.db');
      const outside = join(tempDir, 'elsewhere.db');
      seedDb(outside, 'STRANGER');
      writeFileSync(
        `${dbPath}.restore-pending`,
        JSON.stringify({ preRestore: '../elsewhere.db', tmp: 'elsewhere.db' }),
      );

      const outcome = await ConfigBackupService.recoverInterruptedRestore(
        dbPath,
        createConsoleLogger('test-restore'),
      );

      expect(outcome).toBe('unusable-journal');
      expect(existsSync(dbPath)).toBe(false);
      expect(readSetting(outside, 'theme')).toBe('STRANGER');
    });
  });

  // Review 2026-11-12 #168: the stage (a page copy of a snapshot that
  // integrity_check had just passed) and the restored copy (written by this
  // very call) were each quick_checked again — two more full reads of the
  // database on the main thread. The start after the restore still checks.
  it('reads the database in full only once: the integrity_check of the snapshot', async () => {
    const snap = join(tempDir, 'snap.db');
    seedDb(snap, 'SNAP');
    const dbPath = join(tempDir, 'syncvault.db');
    liveWithArtifact(dbPath, 'LIVE');

    const checks: string[] = [];
    const realPragma = Database.prototype.pragma;
    const spy = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
      this: Database.Database,
      ...args: Parameters<typeof realPragma>
    ) {
      if (/^(quick|integrity)_check/.test(args[0])) checks.push(args[0]);
      return realPragma.apply(this, args);
    });
    try {
      await ConfigBackupService.restoreBackup({
        source: snap,
        dbPath,
        logger: createConsoleLogger('test-restore'),
      });
    } finally {
      spy.mockRestore();
    }

    expect(checks).toEqual(['integrity_check']);
    const seen: boolean[] = [];
    createDatabase(dbPath, { onHealthCheck: ({ ran }) => seen.push(ran) }).close();
    expect(seen).toEqual([true]);
  });
});

// Review 2026-11-12 #166: every restore left a full copy of the previous
// database (with that era's SMTP password) for good, and a kill left the
// stage and temp copies too. The start sweeps them.
describe('ConfigBackupService.sweepRestoreLeftovers', () => {
  let dir: string;
  const now = new Date('2026-11-13T12:00:00Z').getTime();
  const old = new Date(now - 60 * 60 * 1000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'svault-sweep-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function file(name: string, mtime: Date = old): string {
    const p = join(dir, name);
    writeFileSync(p, name);
    utimesSync(p, mtime, mtime);
    return p;
  }

  it('keeps the newest two pre-restore copies, removes old stage/tmp files, touches nothing else', async () => {
    file('syncvault.db');
    file('syncvault.db-wal');
    file('syncvault.db.pre-restore-20261001-100000');
    file('syncvault.db.pre-restore-20261001-100000-wal');
    file('syncvault.db.pre-restore-20261101-100000');
    file('syncvault.db.pre-restore-20261101-100000-wal');
    file('syncvault.db.pre-restore-20261110-100000');
    file('syncvault.db.pre-restore-20261110-100000-shm');
    file('syncvault.db.restore-tmp-20261001-100000');
    file('syncvault.db.restore-tmp-20261001-100000-journal');
    file('syncvault.db.restore-stage-20261001-100000');
    file('syncvault.db.restore-stage-20261113-115959', new Date(now - 1000));
    file('other.db.pre-restore-20261001-100000');
    file('syncvault.db.pre-restore-notes.txt');

    const removed = await ConfigBackupService.sweepRestoreLeftovers(
      join(dir, 'syncvault.db'),
      createConsoleLogger('test-sweep'),
      { now },
    );

    expect(removed.sort()).toEqual(
      [
        'syncvault.db.pre-restore-20261001-100000',
        'syncvault.db.pre-restore-20261001-100000-wal',
        'syncvault.db.restore-stage-20261001-100000',
        'syncvault.db.restore-tmp-20261001-100000',
        'syncvault.db.restore-tmp-20261001-100000-journal',
      ].sort(),
    );
    expect(readdirSync(dir).sort()).toEqual(
      [
        'other.db.pre-restore-20261001-100000',
        'syncvault.db',
        'syncvault.db-wal',
        'syncvault.db.pre-restore-20261101-100000',
        'syncvault.db.pre-restore-20261101-100000-wal',
        'syncvault.db.pre-restore-20261110-100000',
        'syncvault.db.pre-restore-20261110-100000-shm',
        'syncvault.db.pre-restore-notes.txt',
        'syncvault.db.restore-stage-20261113-115959',
      ].sort(),
    );
  });

  it('never follows a link named like a leftover', async () => {
    const target = join(dir, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.db'), 'x');
    file('syncvault.db.pre-restore-20261110-100000');
    file('syncvault.db.pre-restore-20261111-100000');
    symlinkSync(join(target, 'keep.db'), join(dir, 'syncvault.db.pre-restore-20261001-100000'));
    symlinkSync(target, join(dir, 'syncvault.db.restore-tmp-20261001-100000'));

    await ConfigBackupService.sweepRestoreLeftovers(
      join(dir, 'syncvault.db'),
      createConsoleLogger('test-sweep'),
      { now },
    );

    expect(readFileSync(join(target, 'keep.db'), 'utf-8')).toBe('x');
    expect(existsSync(join(dir, 'syncvault.db.restore-tmp-20261001-100000'))).toBe(true);
  });

  it('leaves the pre-restore copies alone while a restore journal is pending', async () => {
    for (const s of ['20261001-100000', '20261002-100000', '20261003-100000']) {
      file(`syncvault.db.pre-restore-${s}`);
    }
    file('syncvault.db.restore-pending');

    const removed = await ConfigBackupService.sweepRestoreLeftovers(
      join(dir, 'syncvault.db'),
      createConsoleLogger('test-sweep'),
      { now },
    );

    expect(removed).toEqual([]);
  });
});
