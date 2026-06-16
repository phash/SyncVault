// ---------------------------------------------------------------------------
// SyncVault — Test Helpers
// ---------------------------------------------------------------------------

import { createServer } from './server.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConflictStrategy, JobType } from '@syncvault/core';

/**
 * FILE-POLICY-H1 (v0.2.2): the sync engine now defaults to
 * `getDefaultAllowedRoots()` (~/Documents, ~/Pictures, …) when no
 * allowlist is stored in settings. Tests that create tmp dirs under
 * `os.tmpdir()` would fail the runtime allowlist check.
 *
 * Every test server pre-populates an allowlist that covers the OS
 * temp dir + the drive root of the current working directory +
 * (on Windows) `C:\`. Tests that want to exercise the restriction
 * explicitly can overwrite the `file_path_allowed_roots` settings
 * entry after server creation.
 *
 * Why `path.parse(process.cwd()).root` — on Windows `path.resolve`
 * treats POSIX-style literals like `/tmp/src` as "absolute from the
 * current drive", so they become `E:\tmp\src` when the repo lives
 * on E:. If the helper only pushes `C:\\`, those synthetic paths fall
 * outside the allowlist and the runtime check rejects them — which
 * then causes `executeSync` to clean up `runningJobs` synchronously
 * in its catch block, breaking every dedup/cancel/resume test that
 * depends on the map still having the entry after `runJob` returns.
 * Pushing the drive root of `process.cwd()` makes the tests work
 * regardless of which drive the repo is checked out on.
 */
export function applyTestAllowlist(app: FastifyInstance): void {
  const roots = new Set<string>([tmpdir()]);
  if (process.platform === 'win32') {
    // Cover the drive root of the current repo (E:\ when the repo lives
    // on E:) so POSIX-style literals like `/tmp/src` — which path.resolve
    // translates to `<drive>:\tmp\src` on Windows — pass the allowlist.
    roots.add(path.parse(process.cwd()).root);
    // Also keep C:\ for legacy Windows-hardcoded specs.
    roots.add('C:\\');
  } else {
    // Also include `/` so specs that use `/tmp/...` without dereferencing
    // the canonical tmpdir path (e.g. macOS `/var/folders/...` vs `/tmp`)
    // still resolve. POSIX denylist still catches /etc, /proc etc.
    roots.add('/');
  }
  app.repos.settings.set('file_path_allowed_roots', JSON.stringify([...roots]));
}

/**
 * Creates a test server with in-memory DB and auth disabled.
 *
 * C1/C2 (audit v0.4.2): default to `enableCompanion: true, enableRelay: true`
 * for tests so the existing companion/mobile/relay specs continue to reach
 * their routes without each test file having to flip the flag. Specs that
 * want to assert "not mounted when flag is off" should call
 * `createTestServerWithoutOptionalRoutes()` instead.
 */
export async function createTestServer(): Promise<FastifyInstance> {
  const app = await createServer({
    dbPath: ':memory:',
    logger: false,
    enableAuth: false,
    enableCompanion: true,
    enableRelay: true,
  });

  await app.ready();
  applyTestAllowlist(app);
  return app;
}

/**
 * Creates a test server with auth enabled.
 */
export async function createAuthTestServer(): Promise<FastifyInstance> {
  const app = await createServer({
    dbPath: ':memory:',
    logger: false,
    enableAuth: true,
    enableCompanion: true,
    enableRelay: true,
  });

  await app.ready();
  applyTestAllowlist(app);
  return app;
}

/**
 * C1/C2 (audit v0.4.2): a test server with companion + relay explicitly
 * disabled, for regression tests that assert those endpoints are not mounted
 * when the respective flags are off.
 */
export async function createTestServerWithoutOptionalRoutes(): Promise<FastifyInstance> {
  const app = await createServer({
    dbPath: ':memory:',
    logger: false,
    enableAuth: false,
    enableCompanion: false,
    enableRelay: false,
  });

  await app.ready();
  applyTestAllowlist(app);
  return app;
}

/**
 * Valid job payload for testing.
 */
export function makeJobPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    name: 'Test Backup Job',
    description: 'A test job for unit tests',
    type: JobType.Backup,
    source: {
      type: 'local',
      path: '/tmp/source',
    },
    destination: {
      type: 'local',
      path: '/tmp/dest',
    },
    triggers: [],
    filters: {},
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      retryCount: 3,
      retryDelayMs: 1000,
      versionBackup: false,
      deleteOrphans: false,
    },
    enabled: true,
    ...overrides,
  };
}
