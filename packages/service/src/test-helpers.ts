// ---------------------------------------------------------------------------
// SyncVault — Test Helpers
// ---------------------------------------------------------------------------

import { createServer } from './server.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { ConflictStrategy, JobType } from '@syncvault/core';

/**
 * FILE-POLICY-H1 (v0.2.2): the sync engine now defaults to
 * `getDefaultAllowedRoots()` (~/Documents, ~/Pictures, …) when no
 * allowlist is stored in settings. Tests that create tmp dirs under
 * `os.tmpdir()` would fail the runtime allowlist check.
 *
 * Every test server pre-populates an allowlist that covers the OS
 * temp dir + the common Windows test path (`C:\Users\test`). Tests
 * that want to exercise the restriction explicitly can overwrite the
 * `file_path_allowed_roots` settings entry after server creation.
 */
function applyTestAllowlist(app: FastifyInstance): void {
  const roots = [tmpdir()];
  if (process.platform === 'win32') {
    // Some older specs hardcode Windows-style paths like `C:\Users\test`.
    // Include the drive root as a broad allowance for those legacy tests.
    roots.push('C:\\');
  } else {
    // Also include `/` so specs that use `/tmp/...` without dereferencing
    // the canonical tmpdir path (e.g. macOS `/var/folders/...` vs `/tmp`)
    // still resolve. POSIX denylist still catches /etc, /proc etc.
    roots.push('/');
  }
  app.repos.settings.set('file_path_allowed_roots', JSON.stringify(roots));
}

/**
 * Creates a test server with in-memory DB and auth disabled.
 */
export async function createTestServer(): Promise<FastifyInstance> {
  const app = await createServer({
    dbPath: ':memory:',
    logger: false,
    enableAuth: false,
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
