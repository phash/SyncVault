import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../server.js';
import { applyTestAllowlist, createAuthTestServer } from '../test-helpers.js';

describe('Backup Routes', () => {
  let app: FastifyInstance;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-routes-'));
    app = await createServer({
      dbPath: join(tempDir, 'syncvault.db'),
      logger: false,
      enableAuth: false,
      appVersion: '9.9.9',
    });
    await app.ready();
    applyTestAllowlist(app);
  });

  afterEach(async () => {
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  // Review 2026-11-12 #150: in service mode the app asks the service for the
  // pre-update snapshot; like the embedded one, only the newest 3 are kept
  // and a manual snapshot is never pruned (#122).
  it('POST /api/backup with reason pre-update keeps the newest 3 and no manual one is pruned', async () => {
    const manual = await app.inject({
      method: 'POST',
      url: '/api/backup',
      payload: { reason: 'manual' },
    });
    expect(manual.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 1_050));
    for (let i = 0; i < 4; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/backup',
        payload: { reason: 'pre-update', targetVersion: '9.9.10' },
      });
      expect(res.statusCode).toBe(200);
      // Snapshot folders are named to the second.
      await new Promise((r) => setTimeout(r, 1_050));
    }
    const list = await app.inject({ method: 'GET', url: '/api/backup' });
    const entries = list.json<{
      data: Array<{ manifest?: { reason?: string }; reason?: string }>;
    }>().data;
    const reasons = entries.map((e) => e.manifest?.reason ?? e.reason);
    expect(reasons.filter((r) => r === 'pre-update')).toHaveLength(3);
    expect(reasons.filter((r) => r === 'manual')).toHaveLength(1);
  }, 15_000);

  // Review 2026-11-12 #151: manual snapshots are never pruned; the user
  // deletes one — only a listed one.
  it('DELETE /api/backup removes a listed snapshot from disk', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/backup',
      payload: { reason: 'manual' },
    });
    const { backupDir } = create.json<{ data: { backupDir: string } }>().data;
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/backup',
      payload: { backupDir },
    });
    expect(res.statusCode).toBe(200);
    expect(existsSync(backupDir)).toBe(false);
  });

  it('DELETE /api/backup refuses a folder the list does not hold, and deletes nothing', async () => {
    const elsewhere = join(tempDir, 'elsewhere');
    const exported = await app.inject({
      method: 'POST',
      url: '/api/backup',
      payload: { reason: 'manual', destDir: elsewhere },
    });
    expect(exported.statusCode).toBe(200);
    const { backupDir } = exported.json<{ data: { backupDir: string } }>().data;
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/backup',
      payload: { backupDir },
    });
    expect(res.statusCode).toBe(404);
    expect(existsSync(backupDir)).toBe(true);
  });

  it('DELETE /api/backup refuses a body without backupDir or with extra keys', async () => {
    for (const payload of [{}, { backupDir: 'x', recursive: true }]) {
      const res = await app.inject({ method: 'DELETE', url: '/api/backup', payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it('POST /api/backup creates a backup and GET lists it', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/backup',
      payload: { reason: 'manual' },
    });
    expect(create.statusCode).toBe(200);
    const body = create.json<{ data: { backupDir: string; manifest: { appVersion: string } } }>();
    expect(existsSync(body.data.backupDir)).toBe(true);
    expect(body.data.manifest.appVersion).toBe('9.9.9');

    const list = await app.inject({ method: 'GET', url: '/api/backup' });
    expect(list.statusCode).toBe(200);
    const listBody = list.json<{ data: unknown[] }>();
    expect(listBody.data).toHaveLength(1);
  });

  // SEC-14 (review 2026-10-03): the snapshot is a full copy of the live DB —
  // bearer token, SMTP password, licence — written to a folder of the user's
  // choosing (and in service mode created by SYSTEM in a user location). A
  // config backup carries configuration, not credentials: every sensitive row
  // is removed from the COPY, the file is vacuumed so the old pages are gone
  // too, and the manifest checksum describes the file actually written.
  it('POST /api/backup strips every secret from the copy, not from the live DB', async () => {
    const { readFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const { default: Database } = await import('better-sqlite3');
    const s = app.repos.settings;
    s.set('auth_token', 'TOKEN-SECRET-0001');
    s.set('smtp_pass', 'SMTP-SECRET-0002');
    s.set('ai_license_key', 'LICENCE-SECRET-0003');
    s.set('smtp_host', 'smtp.example.com');
    const dest = mkdtempSync(join(tmpdir(), 'svault-backup-dest-'));
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/backup',
        payload: { reason: 'manual', destDir: dest },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { backupDir: string; manifest: { sha256: string } } }>();
      expect(body.data.backupDir.startsWith(dest)).toBe(true);

      const dbFile = join(body.data.backupDir, 'syncvault.db');
      const bytes = readFileSync(dbFile);
      for (const secret of ['TOKEN-SECRET-0001', 'SMTP-SECRET-0002', 'LICENCE-SECRET-0003']) {
        expect(bytes.includes(Buffer.from(secret))).toBe(false);
      }
      const copy = new Database(dbFile, { readonly: true });
      try {
        const keys = (copy.prepare('SELECT key FROM settings').all() as { key: string }[]).map(
          (r) => r.key,
        );
        expect(keys).not.toContain('auth_token');
        expect(keys).not.toContain('smtp_pass');
        expect(keys).toContain('smtp_host');
      } finally {
        copy.close();
      }
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(body.data.manifest.sha256);
      const manifest = JSON.parse(
        readFileSync(join(body.data.backupDir, 'manifest.json'), 'utf-8'),
      ) as { sha256: string };
      expect(manifest.sha256).toBe(body.data.manifest.sha256);

      // The live service keeps its credentials.
      expect(s.get('auth_token')).toBe('TOKEN-SECRET-0001');
      expect(s.get('smtp_pass')).toBe('SMTP-SECRET-0002');
      // No staging leftovers next to the live DB.
      const { readdirSync } = await import('node:fs');
      expect(readdirSync(tempDir).filter((n) => n.startsWith('.backup-staging'))).toEqual([]);
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  });

  // Review 2026-11-12 #193: the scrubbed copy was read whole into memory to
  // hash it — a second full read on top of the one in createBackup.
  it('POST /api/backup hashes the scrubbed copy without reading it whole', async () => {
    const readSpy = vi.spyOn(fsp, 'readFile');
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/backup',
        payload: { reason: 'manual' },
      });
      expect(res.statusCode).toBe(200);
      expect(
        readSpy.mock.calls.some(([p]) => typeof p === 'string' && p.endsWith('syncvault.db')),
      ).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  // Review 2026-11-12 #122: a manual snapshot never prunes anything — before,
  // the eleventh one deleted the oldest, pre-update rollback snapshots included.
  it('POST /api/backup never prunes manual or pre-update snapshots in the folder', async () => {
    const { ConfigBackupService, createConsoleLogger } = await import('@syncvault/core');
    const svc = new ConfigBackupService(app.db, createConsoleLogger('spec'));
    const backups = join(tempDir, 'backups');
    for (let i = 0; i < 11; i++) {
      await svc.createBackup({ destDir: backups, reason: 'manual', appVersion: `0.9.${i}` });
    }
    for (let i = 0; i < 3; i++) {
      await svc.createBackup({ destDir: backups, reason: 'pre-update', appVersion: `0.10.${i}` });
    }
    const res = await app.inject({ method: 'POST', url: '/api/backup', payload: {} });
    expect(res.statusCode).toBe(200);
    const left = svc.listBackups(backups);
    expect(left.filter((e) => e.manifest?.reason === 'manual')).toHaveLength(12);
    expect(left.filter((e) => e.manifest?.reason === 'pre-update')).toHaveLength(3);
  });

  it('POST /api/backup rejects a destDir outside the allowed roots', async () => {
    // Platform-aware denied path. The test allowlist permits '/' on POSIX, so a
    // Windows literal like `C:\…` resolves cwd-relative under '/' and would pass;
    // use a path the FilePathPolicy denylist actually rejects on each platform
    // (Windows system dir vs the POSIX /etc denylist entry).
    const deniedDir =
      process.platform === 'win32' ? 'C:\\Windows\\System32\\evil' : '/etc/svault-evil-backup';
    const res = await app.inject({
      method: 'POST',
      url: '/api/backup',
      payload: { reason: 'manual', destDir: deniedDir },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe('PATH_POLICY');
  });
});

describe('Backup Routes — auth', () => {
  it('GET /api/backup requires a bearer token', async () => {
    const app = await createAuthTestServer();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/backup' });
      expect(res.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});

// Review 2026-11-12 (2) #164: the builder preselected 7z where no 7-Zip binary
// exists; the first run then failed. It asks first — a yes/no, never a path.
describe('GET /api/backup/capabilities', () => {
  let app: FastifyInstance;
  let tempDir: string;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'svault-backup-caps-'));
    app = await createServer({
      dbPath: join(tempDir, 'syncvault.db'),
      logger: false,
      enableAuth: false,
    });
    await app.ready();
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    await app.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('says false when no 7-Zip can be found', async () => {
    delete process.env['SYNCVAULT_SEVENZIP_PATH'];
    delete process.env['SYNCVAULT_RESOURCES_DIR'];
    process.env['PATH'] = '';
    const res = await app.inject({ method: 'GET', url: '/api/backup/capabilities' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { sevenZip: false } });
  });

  it('says true for a binary the override points at, and never names its path', async () => {
    const bin = join(tempDir, process.platform === 'win32' ? '7z.exe' : '7z');
    await fsp.writeFile(bin, '#!/bin/sh\n');
    await fsp.chmod(bin, 0o755);
    process.env['SYNCVAULT_SEVENZIP_PATH'] = bin;
    const res = await app.inject({ method: 'GET', url: '/api/backup/capabilities' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { sevenZip: true } });
    expect(res.body).not.toContain(tempDir);
  });

  it('requires a bearer token', async () => {
    const authed = await createAuthTestServer();
    try {
      const res = await authed.inject({ method: 'GET', url: '/api/backup/capabilities' });
      expect(res.statusCode).toBe(401);
    } finally {
      await authed.close();
    }
  });
});
