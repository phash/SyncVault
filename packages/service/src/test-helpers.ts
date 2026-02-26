// ---------------------------------------------------------------------------
// SyncVault — Test Helpers
// ---------------------------------------------------------------------------

import { createServer } from './server.js';
import type { FastifyInstance } from 'fastify';
import { ConflictStrategy, JobType } from '@syncvault/core';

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
