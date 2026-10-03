// ---------------------------------------------------------------------------
// SyncVault — Test Helpers
// ---------------------------------------------------------------------------

import { createServer } from './server.js';
import type { FastifyInstance } from 'fastify';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { ConflictStrategy, JobType } from '@syncvault/core';

/**
 * FILE-POLICY-H1 (v0.2.2): the sync engine defaults to
 * `getDefaultAllowedRoots()` (~/Documents, ~/Pictures, …) when no allowlist
 * is stored, so specs that work in `os.tmpdir()` need an allowlist of their
 * own.
 *
 * TST-5 (review 2026-10-03): this used to push `/` on POSIX and the drive
 * root on Windows, which turned the path policy OFF in every service spec — a
 * route that forgot its allowlist check passed all of them. The default is
 * now only what the fixtures really use:
 *
 *   - the temp directory, both as reported and dereferenced (macOS reports
 *     `/var/folders/…`, which resolves to `/private/var/folders/…`);
 *   - `path.resolve('/tmp')` for the synthetic `/tmp/src`-style literals.
 *     On Windows `path.resolve` maps those to `<cwd drive>:\tmp\…`, so
 *     resolving here keeps the CLAUDE.md requirement: they pass on whatever
 *     drive the repo is checked out on, without allowing the whole drive.
 *     (Before v0.3.0 a literal `C:\\` broke dedup/cancel/resume tests on any
 *     host with the repo outside C: — `executeSync` then deleted the
 *     `runningJobs` entry synchronously.)
 *
 * Specs that need more pass `extraRoots`; specs that exercise the
 * restriction overwrite the `file_path_allowed_roots` setting.
 */
export function applyTestAllowlist(app: FastifyInstance, extraRoots: string[] = []): void {
  const roots = new Set<string>([tmpdir(), path.resolve('/tmp'), ...extraRoots]);
  try {
    roots.add(realpathSync(tmpdir()));
  } catch {
    // tmpdir always exists; nothing to add if it somehow does not resolve.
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
export async function createTestServer(
  options: { undoDir?: string } = {},
): Promise<FastifyInstance> {
  const app = await createServer({
    dbPath: ':memory:',
    undoDir: options.undoDir,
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
