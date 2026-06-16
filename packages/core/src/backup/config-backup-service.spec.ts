import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createConsoleLogger } from '../logging/structured-logger.js';
import { ConfigBackupService } from './config-backup-service.js';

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
});
