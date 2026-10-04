// ---------------------------------------------------------------------------
// SyncVault — the test allowlist must actually restrict (TST-5)
// ---------------------------------------------------------------------------
// `applyTestAllowlist` used to push `/` (POSIX) and the drive root (Windows),
// which switched the path policy off in every service spec: a route that
// forgot its allowlist check passed all of them. The default is now the temp
// directory (plus the synthetic `/tmp` the fixtures use). A path outside it
// that the OS denylist does NOT cover must be refused.

import { describe, it, expect, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from './test-helpers.js';

describe('applyTestAllowlist (TST-5)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('does not allow the filesystem root or the home directory', async () => {
    app = await createTestServer();
    const roots = JSON.parse(app.repos.settings.get('file_path_allowed_roots') ?? '[]') as string[];
    expect(roots).not.toContain('/');
    expect(roots).not.toContain(path.parse(process.cwd()).root);
    expect(roots).not.toContain(os.homedir());
  });

  it('refuses a path outside the allowlist that is not on the denylist', async () => {
    app = await createTestServer();
    const outside = path.join(os.homedir(), 'sv-tst5-not-allowed');
    const res = await app.inject({
      method: 'POST',
      url: '/api/backup',
      payload: { reason: 'manual', destDir: outside },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ code: string }>().code).toBe('PATH_POLICY');
  });
});
