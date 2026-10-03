// ---------------------------------------------------------------------------
// SyncVault — PATCH only re-validates the graph when it changes it
// ---------------------------------------------------------------------------
// Regression review 2026-10-03: the cycle / nested-destination checks ran on
// every PATCH, so a stored legacy workflow with a cycle could not even be
// DISABLED — `{ enabled: false }` returned 400 while it kept running.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

describe('PATCH /api/workflows/:id on a stored workflow the validator would refuse', () => {
  let app: FastifyInstance;
  let id: string;

  beforeEach(async () => {
    app = await createTestServer();
    // Inserted through the repository: the route would refuse this graph.
    const step = (stepId: string, type: string, config: Record<string, unknown>) => ({
      id: stepId,
      type,
      config,
      retryCount: 0,
      retryDelayMs: 0,
    });
    id = app.repos.workflows.create({
      name: 'Legacy cycle',
      steps: [
        step('source-1', 'source', { path: '/tmp/wf-src' }),
        step('copy-1', 'copy', { destPath: '/tmp/wf-dest' }),
        step('wait-1', 'wait', { waitMinutes: 0 }),
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
        { id: 'e2', from: 'copy-1', to: 'wait-1', condition: 'always' },
        { id: 'e3', from: 'wait-1', to: 'copy-1', condition: 'always' },
      ],
      triggers: [{ type: 'manual' }],
      enabled: true,
    } as Parameters<typeof app.repos.workflows.create>[0]).id;
  });

  afterEach(async () => {
    await app.close();
  });

  it('can still be disabled', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${id}`,
      payload: { enabled: false },
    });
    expect(res.statusCode).toBe(200);
    expect(app.repos.workflows.findById(id)?.enabled).toBe(false);
  });

  it('still refuses a PATCH that keeps the cycle while changing the graph', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${id}`,
      payload: {
        edges: [
          { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
          { id: 'e2', from: 'copy-1', to: 'wait-1', condition: 'always' },
          { id: 'e3', from: 'wait-1', to: 'copy-1', condition: 'always' },
        ],
      },
    });
    expect(res.statusCode).toBe(400);
  });
});
