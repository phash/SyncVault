// ---------------------------------------------------------------------------
// Review 2026-11-12 #122: the pre-update snapshot is scrubbed like a manual
// one, and pruning is per kind.
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
  utimesSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  ConfigBackupService,
  createConsoleLogger,
  createDatabase,
  sha256File,
} from '@syncvault/core';
import {
  createPreUpdateBackup,
  createScrubbedBackup,
  PRE_UPDATE_BACKUP_KEEP,
  scrubSnapshotOffThread,
  sweepStagingLeftovers,
} from './scrubbed-backup.js';
import { SENSITIVE_KEYS } from './settings-keys.js';

const logger = createConsoleLogger('scrubbed-backup-spec');

describe('createPreUpdateBackup', () => {
  let dataDir: string;
  let db: Database.Database;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'svault-preupdate-'));
    db = createDatabase(join(dataDir, 'syncvault.db'));
    const set = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    set.run('auth_token', 'TOKEN-SECRET-0001');
    set.run('auth_clients', '[{"id":"c","hash":"CLIENT-SECRET-0004"}]');
    set.run('smtp_pass', 'SMTP-SECRET-0002');
    set.run('smtp_host', 'smtp.example.com');
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('strips every sensitive setting from the copy, keeps the live DB and leaves no staging', async () => {
    const destDir = join(dataDir, 'backups');
    const res = await createPreUpdateBackup({
      db,
      dataDir,
      destDir,
      appVersion: '0.10.8',
      targetVersion: '0.10.9',
      logger,
    });

    const dbFile = join(res.backupDir, 'syncvault.db');
    const bytes = readFileSync(dbFile);
    for (const secret of ['TOKEN-SECRET-0001', 'SMTP-SECRET-0002', 'CLIENT-SECRET-0004']) {
      expect(bytes.includes(Buffer.from(secret))).toBe(false);
    }
    const copy = new Database(dbFile, { readonly: true });
    try {
      const keys = (copy.prepare('SELECT key FROM settings').all() as { key: string }[]).map(
        (r) => r.key,
      );
      for (const key of SENSITIVE_KEYS) expect(keys).not.toContain(key);
      expect(keys).toContain('smtp_host');
    } finally {
      copy.close();
    }

    const manifest = JSON.parse(readFileSync(join(res.backupDir, 'manifest.json'), 'utf-8')) as {
      reason: string;
      targetVersion: string;
      secretsNote: string;
      sha256: string;
    };
    expect(manifest.reason).toBe('pre-update');
    expect(manifest.targetVersion).toBe('0.10.9');
    expect(manifest.secretsNote).toMatch(/removed/);
    expect(manifest.sha256).toBe((await sha256File(dbFile)).sha256);

    expect(db.prepare(`SELECT value FROM settings WHERE key = 'smtp_pass'`).get()).toEqual({
      value: 'SMTP-SECRET-0002',
    });
    expect(readdirSync(dataDir).filter((n) => n.startsWith('.backup-staging-'))).toEqual([]);
  });

  // WP10: a registered share keeps its root and user name in the snapshot —
  // the password blob is dropped (a restore asks for it again). The uninstall
  // backup goes through the same scrub.
  it('drops network share passwords and keeps the shares', async () => {
    db.prepare(
      `INSERT INTO network_shares (id, unc_root, unc_key, username, secret_blob, created_at, updated_at)
       VALUES ('s1', '\\\\nas\\backup', '\\\\nas\\backup', 'backup', 'DPAPI-BLOB-0005', 1, 1)`,
    ).run();
    const res = await createPreUpdateBackup({
      db,
      dataDir,
      destDir: join(dataDir, 'backups'),
      appVersion: '0.11.2',
      logger,
    });

    const dbFile = join(res.backupDir, 'syncvault.db');
    expect(readFileSync(dbFile).includes(Buffer.from('DPAPI-BLOB-0005'))).toBe(false);
    const copy = new Database(dbFile, { readonly: true });
    try {
      expect(copy.prepare('SELECT username, secret_blob FROM network_shares').all()).toEqual([
        { username: 'backup', secret_blob: null },
      ]);
    } finally {
      copy.close();
    }
    const manifest = JSON.parse(readFileSync(join(res.backupDir, 'manifest.json'), 'utf-8')) as {
      secretsNote: string;
    };
    expect(manifest.secretsNote).toMatch(/network share passwords/);
    expect(db.prepare('SELECT secret_blob FROM network_shares').get()).toEqual({
      secret_blob: 'DPAPI-BLOB-0005',
    });
  });

  // Review 2026-11-12 #117: job rows saved by a pre-0.5 editor still carry
  // FTP/SFTP passwords and private keys, and the "credential-free" copy kept
  // them while its manifest said otherwise.
  it('blanks FTP/SFTP credentials of legacy job rows and keeps every row parseable', async () => {
    const insert = db.prepare(
      `INSERT INTO jobs (id, name, type, source, destination, triggers, filters, options,
         created_at, updated_at) VALUES (?, ?, 'backup', ?, ?, '[]', '{}', '{}', 1, 1)`,
    );
    const local = JSON.stringify({ type: 'local', path: '/tmp/a' });
    insert.run(
      'ftp',
      'ftp',
      JSON.stringify({ type: 'ftp', host: 'h', user: 'u', password: 'hunter2-ftp', path: '/' }),
      local,
    );
    insert.run(
      'sftp',
      'sftp',
      local,
      JSON.stringify({
        type: 'sftp',
        host: 'h',
        user: 'u',
        password: 'hunter2-sftp',
        privateKey: '-----BEGIN KEY-----SECRETKEY',
        passphrase: 'PASSPHRASE-SECRET',
        path: '/',
      }),
    );
    insert.run('local', 'local', local, local);
    const before = db.prepare(`SELECT * FROM jobs WHERE id = 'local'`).get();

    const res = await createPreUpdateBackup({
      db,
      dataDir,
      destDir: join(dataDir, 'backups'),
      appVersion: '0.10.8',
      logger,
    });

    const dbFile = join(res.backupDir, 'syncvault.db');
    const bytes = readFileSync(dbFile);
    for (const secret of ['hunter2-ftp', 'hunter2-sftp', 'SECRETKEY', 'PASSPHRASE-SECRET']) {
      expect(bytes.includes(Buffer.from(secret)), secret).toBe(false);
    }
    const copy = new Database(dbFile, { readonly: true });
    try {
      const row = (id: string): { source: string; destination: string } =>
        copy.prepare('SELECT source, destination FROM jobs WHERE id = ?').get(id) as {
          source: string;
          destination: string;
        };
      expect(JSON.parse(row('ftp').source)).toMatchObject({ type: 'ftp', password: '' });
      const sftp = JSON.parse(row('sftp').destination) as Record<string, unknown>;
      expect(sftp).toMatchObject({ type: 'sftp', host: 'h' });
      expect(sftp).not.toHaveProperty('password');
      expect(sftp).not.toHaveProperty('privateKey');
      expect(sftp).not.toHaveProperty('passphrase');
      expect(copy.prepare(`SELECT * FROM jobs WHERE id = 'local'`).get()).toEqual(before);
    } finally {
      copy.close();
    }
    // The live database is not touched.
    expect(
      (db.prepare(`SELECT source FROM jobs WHERE id = 'ftp'`).get() as { source: string }).source,
    ).toContain('hunter2-ftp');
  });

  it(`keeps the newest ${PRE_UPDATE_BACKUP_KEEP} pre-update snapshots and never prunes manual ones`, async () => {
    const destDir = join(dataDir, 'backups');
    const svc = new ConfigBackupService(db, logger);
    for (let i = 0; i < 8; i++) {
      await svc.createBackup({ destDir, reason: 'manual', appVersion: `0.9.${i}` });
    }
    for (let i = 0; i < 3; i++) {
      await svc.createBackup({ destDir, reason: 'pre-update', appVersion: `0.10.${i}` });
    }

    await createPreUpdateBackup({ db, dataDir, destDir, appVersion: '0.10.8', logger });

    const left = svc.listBackups(destDir);
    expect(PRE_UPDATE_BACKUP_KEEP).toBe(3);
    expect(left.filter((e) => e.manifest?.reason === 'pre-update')).toHaveLength(3);
    expect(left.filter((e) => e.manifest?.reason === 'manual')).toHaveLength(8);
  });
});

// Review 2026-11-12 #167: the VACUUM of a snapshot ran on the Electron main
// thread in embedded mode — the window froze ("Keine Rückmeldung") and live
// progress stopped for the whole scrub. It runs in a worker thread now.
describe('scrubSnapshotOffThread (#167)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'svault-scrub-worker-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('scrubs and vacuums the copy in a worker thread', async () => {
    const file = join(dir, 'copy.db');
    const db = createDatabase(file);
    const set = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    set.run('auth_token', 'TOKEN-IN-WORKER-0001');
    set.run('smtp_host', 'smtp.example.com');
    db.close();

    const result = await scrubSnapshotOffThread(file);

    expect(result.threadId).toBeGreaterThan(0);
    expect(readFileSync(file).includes(Buffer.from('TOKEN-IN-WORKER-0001'))).toBe(false);
    const copy = new Database(file, { readonly: true });
    try {
      expect(copy.prepare(`SELECT value FROM settings WHERE key = 'smtp_host'`).get()).toEqual({
        value: 'smtp.example.com',
      });
    } finally {
      copy.close();
    }
  });

  it('rejects for a file that is no database, and createScrubbedBackup leaves no staging', async () => {
    const bad = join(dir, 'bad.db');
    writeFileSync(bad, 'not a database at all, just text that is long enough to matter');
    await expect(scrubSnapshotOffThread(bad)).rejects.toThrow();

    const dataDir = mkdtempSync(join(dir, 'data-'));
    const live = createDatabase(join(dataDir, 'syncvault.db'));
    try {
      await expect(
        createScrubbedBackup({
          db: live,
          dataDir,
          destDir: join(dataDir, 'out'),
          reason: 'manual',
          appVersion: '0.10.8',
          logger,
          scrub: () => Promise.reject(new Error('scrub failed')),
        }),
      ).rejects.toThrow('scrub failed');
    } finally {
      live.close();
    }
    expect(readdirSync(dataDir).filter((n) => n.startsWith('.backup-staging-'))).toEqual([]);
  });
});

// Review 2026-11-12 #166: a kill during "Konfiguration sichern" or a
// pre-update snapshot left the UNSCRUBBED staged copy in the data folder for
// good. The start removes such folders (and nothing else).
describe('sweepStagingLeftovers', () => {
  let dataDir: string;
  const now = new Date('2026-11-13T12:00:00Z').getTime();
  const old = new Date(now - 60 * 60 * 1000);

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'svault-staging-sweep-'));
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  function stagingDir(name: string, mtime: Date): string {
    const d = join(dataDir, name);
    mkdirSync(join(d, 'snap'), { recursive: true });
    writeFileSync(join(d, 'snap', 'syncvault.db'), 'unscrubbed');
    utimesSync(d, mtime, mtime);
    return d;
  }

  it('removes an old staging folder, keeps a fresh one, a link and anything else', async () => {
    stagingDir('.backup-staging-old123', old);
    stagingDir('.backup-staging-new456', new Date(now - 1000));
    const outside = mkdtempSync(join(tmpdir(), 'svault-staging-target-'));
    try {
      writeFileSync(join(outside, 'keep.txt'), 'x');
      symlinkSync(outside, join(dataDir, '.backup-staging-link'));
      utimesSync(outside, old, old);
      stagingDir('backup-staging-noDot', old);

      const removed = await sweepStagingLeftovers(dataDir, logger, { now });

      expect(removed).toEqual(['.backup-staging-old123']);
      expect(readdirSync(dataDir).sort()).toEqual(
        ['.backup-staging-link', '.backup-staging-new456', 'backup-staging-noDot'].sort(),
      );
      expect(readFileSync(join(outside, 'keep.txt'), 'utf-8')).toBe('x');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('does nothing without a data folder', async () => {
    expect(await sweepStagingLeftovers('', logger, { now })).toEqual([]);
  });
});
