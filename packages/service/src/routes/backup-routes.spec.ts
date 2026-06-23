import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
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
