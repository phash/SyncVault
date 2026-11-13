// ---------------------------------------------------------------------------
// Review 2026-11-12 #122: the pre-update snapshot is scrubbed like a manual
// one, and pruning is per kind.
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  ConfigBackupService,
  createConsoleLogger,
  createDatabase,
  sha256File,
} from '@syncvault/core';
import { createPreUpdateBackup, PRE_UPDATE_BACKUP_KEEP } from './scrubbed-backup.js';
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
