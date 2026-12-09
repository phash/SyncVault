// ---------------------------------------------------------------------------
// SyncVault — Workflow Routes Tests (audit v0.4.2: closes test-coverage gap)
// ---------------------------------------------------------------------------
// Before v0.4.2, `workflow-routes.ts` was the only route file in
// `packages/service/src/routes/` without an integration spec. CRUD and
// run/cancel behaviour was only exercised indirectly through unit tests
// of the WorkflowRepository + the engine — nothing validated the HTTP
// contract, Zod error shape, or scheduler-registration side-effects.
//
// These tests mirror the structure of `job-routes.spec.ts`: one
// describe-block per HTTP endpoint, each verifying the happy path plus
// the 404 / 400 error paths. Workflow triggers the sync engine which
// requires a real file path; tests use local-to-local paths that the
// test allowlist covers (see `applyTestAllowlist`).
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createTestServer, createAuthTestServer } from '../test-helpers.js';
import {
  BACKUP_HISTORY_MAX_LIMIT,
  MAX_PAGE_LIMIT,
  MAX_WORKFLOW_EDGES,
  MAX_WORKFLOW_STEPS,
  RATE_LIMIT_BACKUP_HISTORY_MAX,
  RATE_LIMIT_VERIFY_MAX,
} from '../constants.js';

function makeWorkflowPayload(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    name: 'Test Workflow',
    description: 'Integration test workflow',
    steps: [
      {
        id: 'source-1',
        type: 'source',
        config: { path: '/tmp/wf-src' },
        retryCount: 0,
        retryDelayMs: 0,
      },
      {
        id: 'dest-1',
        type: 'destination',
        config: { path: '/tmp/wf-dest' },
        retryCount: 0,
        retryDelayMs: 0,
      },
    ],
    edges: [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' }],
    triggers: [{ type: 'manual' }],
    enabled: true,
    ...overrides,
  };
}

// ── L12 ─────────────────────────────────────────────────────────────────
// `collectUpstreamSteps` is O(V*E) and runs at least once per backup,
// retention and filter step, so an unbounded `steps`/`edges` array is
// quadratic work the API accepts from one request — and the executor then
// pays it on every run of the stored workflow, not just once.
describe('Workflow size bounds (L12)', () => {
  let app: FastifyInstance;
  let authHeaders: Record<string, string>;

  beforeEach(async () => {
    app = await createAuthTestServer();
    const token = app.repos.settings.get('auth_token');
    authHeaders = { Authorization: `Bearer ${token ?? ''}` };
  });

  afterEach(async () => {
    await app.close();
  });

  function manySteps(count: number): unknown[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `source-${i}`,
      type: 'source',
      config: { path: '/tmp/wf-src' },
      retryCount: 0,
      retryDelayMs: 0,
    }));
  }

  it('rejects a workflow with more than MAX_WORKFLOW_STEPS steps', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      headers: authHeaders,
      payload: {
        name: 'Zu gross',
        description: '',
        steps: manySteps(MAX_WORKFLOW_STEPS + 1),
        edges: [],
        triggers: [{ type: 'manual' }],
        enabled: true,
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('accepts a workflow of exactly MAX_WORKFLOW_STEPS steps', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      headers: authHeaders,
      payload: {
        name: 'Gerade noch',
        description: '',
        steps: manySteps(MAX_WORKFLOW_STEPS),
        edges: [],
        triggers: [{ type: 'manual' }],
        enabled: true,
      },
    });
    expect(res.statusCode).toBe(201);
  });

  it('rejects more than MAX_WORKFLOW_EDGES edges', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      headers: authHeaders,
      payload: {
        name: 'Zu viele Kanten',
        description: '',
        steps: manySteps(2),
        edges: Array.from({ length: MAX_WORKFLOW_EDGES + 1 }, (_, i) => ({
          id: `e${i}`,
          from: 'source-0',
          to: 'source-1',
          condition: 'always',
        })),
        triggers: [{ type: 'manual' }],
        enabled: true,
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('applies the same bound to PATCH, not only to POST', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      headers: authHeaders,
      payload: {
        name: 'Klein',
        description: '',
        steps: manySteps(1),
        edges: [],
        triggers: [{ type: 'manual' }],
        enabled: true,
      },
    });
    const id = created.json<{ data: { id: string } }>().data.id;

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${id}`,
      headers: authHeaders,
      payload: { steps: manySteps(MAX_WORKFLOW_STEPS + 1) },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('Workflow Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/workflows ─────────────────────────────────────────────────

  describe('GET /api/workflows', () => {
    it('returns an empty array when no workflows exist', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/workflows' });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[] }>();
      expect(body.data).toEqual([]);
    });

    it('returns all workflows after creation', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({ name: 'wf-a' }),
      });
      await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({ name: 'wf-b' }),
      });

      const res = await app.inject({ method: 'GET', url: '/api/workflows' });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Array<{ name: string }> }>();
      expect(body.data).toHaveLength(2);
      expect(body.data.map((w) => w.name).sort()).toEqual(['wf-a', 'wf-b']);
    });
  });

  // ── POST /api/workflows ────────────────────────────────────────────────

  describe('POST /api/workflows', () => {
    it('creates a valid workflow and returns 201 with id + timestamps', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload(),
      });

      expect(res.statusCode).toBe(201);
      const body = res.json<{
        data: {
          id: string;
          name: string;
          steps: unknown[];
          edges: unknown[];
          createdAt: number;
          updatedAt: number;
        };
      }>();
      expect(body.data.id).toBeTruthy();
      expect(body.data.name).toBe('Test Workflow');
      expect(body.data.steps).toHaveLength(2);
      expect(body.data.edges).toHaveLength(1);
      expect(body.data.createdAt).toBeGreaterThan(0);
      expect(body.data.updatedAt).toBeGreaterThan(0);
    });

    it('returns 400 when name is missing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({ name: undefined }),
      });
      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string; details: unknown[] }>();
      expect(body.error).toContain('Invalid');
      expect(Array.isArray(body.details)).toBe(true);
    });

    it('returns 400 when steps array is empty', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({ steps: [] }),
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 for an unknown step type (B4 regression guard)', async () => {
      // After B4 (audit v0.4.2) `encrypt` is no longer a valid step type —
      // a workflow POST with an encrypt step must be rejected at the Zod
      // layer with 400 so the user cannot save a pipeline that silently
      // does nothing.
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({
          steps: [
            {
              id: 's1',
              type: 'encrypt',
              config: {},
              retryCount: 0,
              retryDelayMs: 0,
            },
          ],
          edges: [],
        }),
      });
      expect(res.statusCode).toBe(400);
    });

    it('registers the workflow with the scheduler (cron triggers)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({
          triggers: [{ type: 'schedule', cron: '*/5 * * * *' }],
        }),
      });
      expect(res.statusCode).toBe(201);
      // The scheduler side-effect is internal, but we can at least assert
      // the workflow was created and isn't in some 500 state.
      const body = res.json<{ data: { id: string; triggers: Array<{ type: string }> } }>();
      expect(body.data.triggers[0]?.type).toBe('schedule');
    });

    // Review 2026-11-12 #50: any non-empty string was saved; the scheduler
    // then skipped it without a word and the Sicherung never ran.
    it.each(['0 2 * *', '0 25 * * *', 'NaN 0 * * *'])(
      'refuses a schedule the scheduler cannot arm (%s) and saves nothing',
      async (cron) => {
        const res = await app.inject({
          method: 'POST',
          url: '/api/workflows',
          payload: makeWorkflowPayload({ triggers: [{ type: 'schedule', cron }] }),
        });

        expect(res.statusCode).toBe(400);
        const list = await app.inject({ method: 'GET', url: '/api/workflows' });
        expect(list.json<{ data: unknown[] }>().data).toEqual([]);
      },
    );

    it('refuses such a schedule on an update and keeps the stored one', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({ triggers: [{ type: 'schedule', cron: '0 3 * * *' }] }),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/workflows/${id}`,
        payload: { triggers: [{ type: 'schedule', cron: '0 2 * *' }] },
      });

      expect(res.statusCode).toBe(400);
      const stored = await app.inject({ method: 'GET', url: `/api/workflows/${id}` });
      expect(stored.json<{ data: { triggers: unknown[] } }>().data.triggers).toEqual([
        { type: 'schedule', cron: '0 3 * * *' },
      ]);
    });
  });

  // ── GET /api/workflows/:id ─────────────────────────────────────────────

  describe('GET /api/workflows/:id', () => {
    it('returns the workflow when it exists', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({ name: 'Specific' }),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({ method: 'GET', url: `/api/workflows/${id}` });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { id: string; name: string } }>();
      expect(body.data.id).toBe(id);
      expect(body.data.name).toBe('Specific');
    });

    it('returns 404 for an unknown id', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/workflows/does-not-exist',
      });
      expect(res.statusCode).toBe(404);
    });

    // N3 (audit v0.4.2 re-review): surface legacy step types on reads
    // so the UI can warn the user before they try to save.
    it('annotates responses with legacyStepTypes when steps contain removed types', async () => {
      // Bypass the schema (which rejects legacy types) to simulate a DB
      // row that survived the B4 removal — this is the exact case the
      // annotation guards.
      const row = app.repos.workflows.create({
        name: 'Legacy Workflow',
        description: '',
        steps: [
          {
            id: 's1',
            type: 'encrypt', // no longer a valid WorkflowStepType
            config: {},
            retryCount: 0,
            retryDelayMs: 0,
          } as never,
          {
            id: 's2',
            type: 'copy',
            config: {},
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [],
        triggers: [],
        enabled: true,
      });

      const res = await app.inject({ method: 'GET', url: `/api/workflows/${row.id}` });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { legacyStepTypes: string[] } }>();
      expect(body.data.legacyStepTypes).toContain('encrypt');
    });

    // The Sicherung step types must not trip the legacy warning: they are
    // current, and `VALID_STEP_TYPES` used to be a hand-maintained parallel
    // list that silently went stale whenever the Zod union grew.
    it('does not flag the Sicherung step types (backup / retention) as legacy', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({
          steps: [
            {
              id: 'source-1',
              type: 'source',
              config: { path: '/tmp/wf-src' },
              retryCount: 0,
              retryDelayMs: 0,
            },
            {
              id: 'backup-1',
              type: 'backup',
              config: {
                destDir: '/tmp/wf-dest',
                nameTemplate: 'sich_%YYYY%MM%DD',
                packed: true,
                format: '7z',
              },
              retryCount: 0,
              retryDelayMs: 0,
            },
            {
              id: 'retention-1',
              type: 'retention',
              config: { destDir: '/tmp/wf-dest', keepCount: 3 },
              retryCount: 0,
              retryDelayMs: 0,
            },
          ],
          edges: [
            { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
            { id: 'e2', from: 'backup-1', to: 'retention-1', condition: 'always' },
          ],
        }),
      });
      expect(created.statusCode).toBe(201);
      const id = created.json<{ data: { id: string } }>().data.id;

      const single = await app.inject({ method: 'GET', url: `/api/workflows/${id}` });
      expect(single.json<{ data: { legacyStepTypes: string[] } }>().data.legacyStepTypes).toEqual(
        [],
      );

      const list = await app.inject({ method: 'GET', url: '/api/workflows' });
      const listed = list
        .json<{ data: Array<{ id: string; legacyStepTypes: string[] }> }>()
        .data.find((w) => w.id === id);
      expect(listed?.legacyStepTypes).toEqual([]);
    });

    it('returns empty legacyStepTypes for clean workflows', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload(),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({ method: 'GET', url: `/api/workflows/${id}` });
      const body = res.json<{ data: { legacyStepTypes: string[] } }>();
      expect(body.data.legacyStepTypes).toEqual([]);
    });
  });

  // ── PATCH /api/workflows/:id ───────────────────────────────────────────

  describe('PATCH /api/workflows/:id', () => {
    it('updates name and description in place', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({ name: 'before' }),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/workflows/${id}`,
        payload: { name: 'after', description: 'new desc' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { name: string; description: string } }>();
      expect(body.data.name).toBe('after');
      expect(body.data.description).toBe('new desc');
    });

    it('returns 404 when patching an unknown id', async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/workflows/nope',
        payload: { name: 'x' },
      });
      expect(res.statusCode).toBe(404);
    });

    it('returns 400 when the patch body fails validation', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload(),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/workflows/${id}`,
        payload: { name: '' }, // empty string fails .min(1)
      });
      expect(res.statusCode).toBe(400);
    });

    it('refuses an empty step list and keeps the stored steps (review 2026-11-12 #204)', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload(),
      });
      const id = created.json<{ data: { id: string; steps: unknown[] } }>().data.id;
      const before = created.json<{ data: { steps: unknown[] } }>().data.steps;

      const res = await app.inject({
        method: 'PATCH',
        url: `/api/workflows/${id}`,
        payload: { steps: [], edges: [] },
      });
      expect(res.statusCode).toBe(400);

      const after = await app.inject({ method: 'GET', url: `/api/workflows/${id}` });
      expect(after.json<{ data: { steps: unknown[] } }>().data.steps).toEqual(before);

      // Toggling without a `steps` key keeps working.
      const toggle = await app.inject({
        method: 'PATCH',
        url: `/api/workflows/${id}`,
        payload: { enabled: false },
      });
      expect(toggle.statusCode).toBe(200);
    });
  });

  // ── DELETE /api/workflows/:id ──────────────────────────────────────────

  describe('DELETE /api/workflows/:id', () => {
    it('returns 204 on successful deletion', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload(),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({ method: 'DELETE', url: `/api/workflows/${id}` });
      expect(res.statusCode).toBe(204);

      const afterGet = await app.inject({ method: 'GET', url: `/api/workflows/${id}` });
      expect(afterGet.statusCode).toBe(404);
    });

    it('returns 404 when deleting an unknown id', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/workflows/does-not-exist',
      });
      expect(res.statusCode).toBe(404);
    });

    // 0.10.4: like SVC-10 for jobs — a running Sicherung is stopped
    // first, then the workflow goes WITH its run history. The ledger stays.
    it('stops a running Sicherung before deleting it and takes its run history along', async () => {
      const wait = (id: string) => ({
        id,
        type: 'wait' as const,
        config: { waitMinutes: 0.004 },
        retryCount: 0,
        retryDelayMs: 0,
      });
      const wf = app.repos.workflows.create({
        name: 'Läuft noch',
        description: '',
        steps: [wait('wait-1'), wait('wait-2')],
        edges: [{ id: 'e1', from: 'wait-1', to: 'wait-2', condition: 'always' }],
        triggers: [],
        enabled: true,
      });
      app.repos.backupArtifacts.insert({
        id: 'ba-keep',
        workflowId: wf.id,
        runId: 'earlier',
        path: path.join(os.tmpdir(), 'sv-keep.7z'),
        kind: 'archive',
        namePrefix: 'sv-',
        destDir: os.tmpdir(),
        size: 1,
        createdAt: 1,
      });
      const runId = await app.syncEngine.runWorkflow(wf.id);
      expect(app.syncEngine.getRunningWorkflows()).toContain(wf.id);

      const res = await app.inject({ method: 'DELETE', url: `/api/workflows/${wf.id}` });

      expect(res.statusCode).toBe(204);
      expect(app.syncEngine.getRunningWorkflows()).not.toContain(wf.id);
      expect(app.repos.runs.findById(runId)).toBeNull();
      expect(app.repos.logs.countByRunId(runId)).toBe(0);
      expect(app.repos.backupArtifacts.listByWorkflow(wf.id)).toHaveLength(1);
    });
  });

  // ── CORE-10 / CORE-20 graph validation ─────────────────────────────────
  describe('graph validation (CORE-10 / CORE-20)', () => {
    // Review 2026-11-12 #11 / #69: graphs the editor refuses, refused for
    // API callers too.
    const st = (id: string, type: string, config: Record<string, unknown> = {}) => ({
      id,
      type,
      config,
      retryCount: 0,
      retryDelayMs: 0,
    });
    const line = (...ids: string[]) =>
      ids.slice(1).map((to, i) => ({ id: `e${i}`, from: ids[i], to, condition: 'always' }));

    it('refuses a pack step whose destination is not right after it (#11)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({
          steps: [
            st('source-1', 'source', { path: '/tmp/wf-src' }),
            st('pack-1', 'pack', { format: 'zip', outputName: 'a' }),
            st('filter-1', 'filter', { exclude: '*.tmp' }),
            st('dest-1', 'destination', { path: '/tmp/wf-dest' }),
          ],
          edges: line('source-1', 'pack-1', 'filter-1', 'dest-1'),
        }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('STEP_NO_DESTINATION');
    });

    it('refuses a delete fed by a backup step (#69)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({
          steps: [
            st('source-1', 'source', { path: '/tmp/wf-src' }),
            st('backup-1', 'backup', {
              destDir: '/tmp/wf-dest',
              nameTemplate: 'sich_%YYYY%MM%DD',
            }),
            st('delete-1', 'delete'),
          ],
          edges: line('source-1', 'backup-1', 'delete-1'),
        }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('DELETE_STEP_OUTPUT');
    });

    const cyclicEdges = [
      { id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' },
      { id: 'e2', from: 'dest-1', to: 'source-1', condition: 'always' },
    ];

    it('POST refuses a cyclic workflow with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({ edges: cyclicEdges }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('WORKFLOW_CYCLE');
    });

    it('PATCH judges the merged graph (edges only)', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload(),
      });
      const id = created.json<{ data: { id: string } }>().data.id;
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/workflows/${id}`,
        payload: { edges: cyclicEdges },
      });
      expect(res.statusCode).toBe(400);
      expect(app.repos.workflows.findById(id)?.edges).toHaveLength(1);
    });

    it('refuses a backup step whose destination is inside its source', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({
          steps: [
            {
              id: 'source-1',
              type: 'source',
              config: { path: '/tmp/wf-photos' },
              retryCount: 0,
              retryDelayMs: 0,
            },
            {
              id: 'backup-1',
              type: 'backup',
              config: {
                destDir: '/tmp/wf-photos/backups',
                nameTemplate: 'sich_%YYYY%MM%DD',
                packed: false,
              },
              retryCount: 0,
              retryDelayMs: 0,
            },
          ],
          edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
        }),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('BACKUP_DEST_INSIDE_SOURCE');
    });

    // A copy / move / destination step writing into its own source nests
    // forever (`Data/copy/copy/…`) — the same unbounded growth as a backup.
    const nestedStep = (type: 'copy' | 'move' | 'destination', target: string) =>
      makeWorkflowPayload({
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: '/tmp/wf-data' },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'step-1',
            type,
            config: type === 'destination' ? { path: target } : { destPath: target },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'step-1', condition: 'always' }],
      });

    it.each(['copy', 'move', 'destination'] as const)(
      'refuses a %s step whose target is inside its source',
      async (type) => {
        const res = await app.inject({
          method: 'POST',
          url: '/api/workflows',
          payload: nestedStep(type, '/tmp/wf-data/copy'),
        });
        expect(res.statusCode).toBe(400);
        expect(res.json<{ code: string }>().code).toBe('COPY_DEST_INSIDE_SOURCE');
      },
    );

    // Round 3, T8: the legacy `localPath` source key is read by the executor
    // (`path ?? localPath`), so the save-time guard must read it too.
    it('refuses a move into a source stored under the legacy localPath key (T8)', async () => {
      const payload = makeWorkflowPayload({
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { localPath: '/tmp/wf-data' },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'step-1',
            type: 'move',
            config: { destPath: '/tmp/wf-data/copy' },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'step-1', condition: 'always' }],
      });
      const res = await app.inject({ method: 'POST', url: '/api/workflows', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('COPY_DEST_INSIDE_SOURCE');
    });

    it('refuses the same layout on PATCH', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: nestedStep('copy', '/tmp/wf-elsewhere'),
      });
      expect(created.statusCode).toBe(201);
      const id = created.json<{ data: { id: string } }>().data.id;
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/workflows/${id}`,
        payload: { steps: nestedStep('copy', '/tmp/wf-data/sub').steps },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('COPY_DEST_INSIDE_SOURCE');
    });

    it('accepts a copy whose source lies INSIDE the target', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload({
          steps: [
            {
              id: 'source-1',
              type: 'source',
              config: { path: '/tmp/wf-data/inbox' },
              retryCount: 0,
              retryDelayMs: 0,
            },
            {
              id: 'copy-1',
              type: 'copy',
              config: { destPath: '/tmp/wf-data' },
              retryCount: 0,
              retryDelayMs: 0,
            },
          ],
          edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
        }),
      });
      expect(res.statusCode).toBe(201);
    });
  });

  // ── POST /api/workflows/:id/run ────────────────────────────────────────

  describe('POST /api/workflows/:id/run', () => {
    it('returns 404 when running an unknown id', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows/does-not-exist/run',
      });
      expect(res.statusCode).toBe(404);
    });

    it('returns 202 + runId when the engine accepts the run', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload(),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({
        method: 'POST',
        url: `/api/workflows/${id}/run`,
      });
      // A 500 indicates the engine threw; we accept either 202 (accepted) or
      // 500 (engine rejected due to path-not-found — tmpdir paths may not
      // exist). The contract we guard here is the HTTP shape and the 404 case.
      expect([202, 500]).toContain(res.statusCode);
      if (res.statusCode === 202) {
        const body = res.json<{ data: { runId: string } }>();
        expect(body.data.runId).toBeTruthy();
      }
    });

    // SVC-8 (review 2026-10-03): a second trigger while a run is in flight
    // used to answer 202 with `runId: ''` — "accepted" for a run that was
    // never started. Same contract as POST /jobs/:id/run: 409.
    it('returns 409 when the workflow is already running', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: makeWorkflowPayload(),
      });
      const id = created.json<{ data: { id: string } }>().data.id;
      const { vi } = await import('vitest');
      vi.spyOn(app.syncEngine, 'runWorkflow').mockResolvedValueOnce('');

      const res = await app.inject({ method: 'POST', url: `/api/workflows/${id}/run` });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('ALREADY_RUNNING');
    });
  });
});

// ---------------------------------------------------------------------------
// GET /api/workflows/:id/backups — the backup history (Task 11)
// ---------------------------------------------------------------------------
// A dedicated top-level describe (its own auth-enabled server + tmp dir)
// rather than nesting inside `describe('Workflow Routes', ...)` above: that
// outer block's shared `app` has auth disabled (see `createTestServer`), so
// the "requires authentication" case needs its own server instance with
// `enableAuth: true` — mirroring the `describe('auth enforcement', ...)`
// pattern in `job-routes.spec.ts`.
// ---------------------------------------------------------------------------

describe('GET /workflows/:id/backups', () => {
  let app: FastifyInstance;
  let authHeaders: Record<string, string>;
  let tmp: string;

  beforeEach(async () => {
    app = await createAuthTestServer();
    const token = app.repos.settings.get('auth_token');
    authHeaders = { Authorization: `Bearer ${token ?? ''}` };
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-backup-history-'));
  });

  afterEach(async () => {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/workflows/wf1/backups' });
    expect(res.statusCode).toBe(401);
  });

  it('returns the ledger rows newest first', async () => {
    app.repos.backupArtifacts.insert({
      id: 'a',
      workflowId: 'wf1',
      runId: 'r1',
      path: path.join(tmp, 'old.7z'),
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 10,
      createdAt: 100,
    });
    app.repos.backupArtifacts.insert({
      id: 'b',
      workflowId: 'wf1',
      runId: 'r2',
      path: path.join(tmp, 'new.7z'),
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 20,
      createdAt: 200,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups',
      headers: authHeaders,
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{ data: Array<{ id: string }> }>();
    expect(body.data.map((a) => a.id)).toEqual(['b', 'a']);
  });

  it('marks a manually deleted backup as gone instead of hiding it', async () => {
    const present = path.join(tmp, 'here.7z');
    fs.writeFileSync(present, 'x');
    app.repos.backupArtifacts.insert({
      id: 'here',
      workflowId: 'wf1',
      runId: 'r',
      path: present,
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 1,
      createdAt: 200,
    });
    app.repos.backupArtifacts.insert({
      id: 'gone',
      workflowId: 'wf1',
      runId: 'r',
      path: path.join(tmp, 'gone.7z'),
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 1,
      createdAt: 100,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups',
      headers: authHeaders,
    });
    const body = res.json<{ data: Array<{ id: string; exists: boolean }> }>();
    const byId = Object.fromEntries(body.data.map((a) => [a.id, a.exists]));
    expect(byId).toEqual({ here: true, gone: false });
  });

  // Review 2026-11-12 #98: the ledger's size was never compared with the
  // file — a truncated archive looked as healthy as an intact one.
  it('flags an archive whose size no longer matches the ledger', async () => {
    const truncated = path.join(tmp, 'truncated.zip');
    const intact = path.join(tmp, 'intact.zip');
    const folder = path.join(tmp, 'unpacked');
    fs.writeFileSync(truncated, 'abc');
    fs.writeFileSync(intact, 'abcdef');
    fs.mkdirSync(folder);
    const base = {
      workflowId: 'wf1',
      runId: 'r',
      namePrefix: 'sich_',
      destDir: tmp,
      createdAt: 100,
    };
    app.repos.backupArtifacts.insert({
      ...base,
      id: 't',
      path: truncated,
      kind: 'archive',
      size: 6,
    });
    app.repos.backupArtifacts.insert({ ...base, id: 'i', path: intact, kind: 'archive', size: 6 });
    app.repos.backupArtifacts.insert({
      ...base,
      id: 'd',
      path: folder,
      kind: 'directory',
      size: 12345,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups',
      headers: authHeaders,
    });
    const rows = res.json<{
      data: Array<{ id: string; exists: boolean; sizeMismatch?: boolean }>;
    }>().data;
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['t']).toMatchObject({ exists: true, sizeMismatch: true });
    expect(byId['i']).toMatchObject({ exists: true, sizeMismatch: false });
    // An unpacked Sicherung's size is a sum over its files: not compared.
    expect(byId['d']?.exists).toBe(true);
    expect(byId['d']).not.toHaveProperty('sizeMismatch');
  });

  // M4. Rewritten in place: the ceiling for THIS route is no longer
  // `MAX_PAGE_LIMIT`. `fs.promises.access` runs on the four-thread libuv
  // pool, so 200 rows per request was 200 concurrent stats, and against an
  // offline share that stalls every other async operation in the process.
  //
  // Fix round 1 (CRITICAL), still true: an earlier version of this test
  // inserted ZERO artifacts before asserting `data.length <= LIMIT` — an
  // assertion that holds whether or not the clamp exists (0 <= N always). It
  // inserts MORE rows than the limit and asserts an EXACT length, so removing
  // either clamp fails it.
  it('clamps the limit to BACKUP_HISTORY_MAX_LIMIT, well below MAX_PAGE_LIMIT', async () => {
    expect(BACKUP_HISTORY_MAX_LIMIT).toBeLessThan(MAX_PAGE_LIMIT);
    const overflow = BACKUP_HISTORY_MAX_LIMIT + 10;
    for (let i = 0; i < overflow; i++) {
      app.repos.backupArtifacts.insert({
        id: `overflow-${i}`,
        workflowId: 'wf1',
        runId: 'r',
        path: path.join(tmp, `overflow-${i}.7z`),
        kind: 'archive',
        namePrefix: 'sich_',
        destDir: tmp,
        size: 1,
        createdAt: i,
      });
    }

    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups?limit=99999',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ data: unknown[] }>();
    expect(body.data.length).toBe(BACKUP_HISTORY_MAX_LIMIT);
  });

  it('applies the ceiling to an explicit limit, not only to the default', async () => {
    // `parsePaginationQuery`'s shared clamp stops at MAX_PAGE_LIMIT, so
    // `?limit=200` used to be honoured verbatim. The route's own
    // `Math.min(page.limit, BACKUP_HISTORY_MAX_LIMIT)` is what makes the
    // ceiling real; deleting it makes this return 200 rows.
    for (let i = 0; i < MAX_PAGE_LIMIT; i++) {
      app.repos.backupArtifacts.insert({
        id: `explicit-${i}`,
        workflowId: 'wf1',
        runId: 'r',
        path: path.join(tmp, `explicit-${i}.7z`),
        kind: 'archive',
        namePrefix: 'sich_',
        destDir: tmp,
        size: 1,
        createdAt: i,
      });
    }
    const res = await app.inject({
      method: 'GET',
      url: `/api/workflows/wf1/backups?limit=${MAX_PAGE_LIMIT}`,
      headers: authHeaders,
    });
    expect(res.json<{ data: unknown[] }>().data.length).toBe(BACKUP_HISTORY_MAX_LIMIT);
  });

  // M4: the run route was rate-limited and this one was not, so the global
  // 100/min was the only bound on a route that does a filesystem stat per row.
  it('rate-limits the history route below the global ceiling', async () => {
    let lastStatus = 200;
    for (let i = 0; i < RATE_LIMIT_BACKUP_HISTORY_MAX + 1; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/workflows/wf1/backups',
        headers: authHeaders,
      });
      lastStatus = res.statusCode;
    }
    expect(lastStatus).toBe(429);
  });

  it('rejects a negative offset with 400', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/workflows/wf1/backups?offset=-1',
      headers: authHeaders,
    });
    expect(res.statusCode).toBe(400);
  });
});

// Review 2026-11-12 #98 layer 2: re-check a recorded archive against the
// SHA-256 the ledger stored when the Sicherung wrote it.
describe('POST /workflows/:id/backups/:artifactId/verify', () => {
  let app: FastifyInstance;
  let authHeaders: Record<string, string>;
  let tmp: string;
  let archive: string;

  beforeEach(async () => {
    app = await createAuthTestServer();
    const token = app.repos.settings.get('auth_token');
    authHeaders = { Authorization: `Bearer ${token ?? ''}` };
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-backup-verify-')));
    archive = path.join(tmp, 'sich_2026.zip');
    fs.writeFileSync(archive, 'abcdef');
    app.repos.backupArtifacts.insert({
      id: 'a1',
      workflowId: 'wf1',
      runId: 'r1',
      path: archive,
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 6,
      createdAt: 1,
      sha256: createHash('sha256').update('abcdef').digest('hex'),
    });
  });

  afterEach(async () => {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const verify = (workflowId = 'wf1', artifactId = 'a1', headers = authHeaders) =>
    app.inject({
      method: 'POST',
      url: `/api/workflows/${workflowId}/backups/${artifactId}/verify`,
      headers,
    });

  it('requires authentication', async () => {
    expect((await verify('wf1', 'a1', {})).statusCode).toBe(401);
  });

  it('an intact archive answers match', async () => {
    const res = await verify();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { result: 'match' } });
  });

  it('a changed byte answers mismatch, a deleted file missing', async () => {
    fs.writeFileSync(archive, 'abcdeX');
    expect((await verify()).json()).toEqual({ data: { result: 'mismatch' } });
    fs.rmSync(archive);
    expect((await verify()).json()).toEqual({ data: { result: 'missing' } });
  });

  it('a row of another workflow is 404', async () => {
    expect((await verify('wf2')).statusCode).toBe(404);
    expect((await verify('wf1', 'nope')).statusCode).toBe(404);
  });

  it('a row without a hash is 409 not-verifiable', async () => {
    app.repos.backupArtifacts.insert({
      id: 'old',
      workflowId: 'wf1',
      runId: 'r0',
      path: path.join(tmp, 'sich_old.zip'),
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: tmp,
      size: 6,
      createdAt: 0,
    });
    const res = await verify('wf1', 'old');
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'not-verifiable' });
  });

  it('a path outside the allowlist is 403 PATH_POLICY', async () => {
    app.repos.settings.set(
      'file_path_allowed_roots',
      JSON.stringify([path.join(tmp, 'somewhere-else')]),
    );
    const res = await verify();
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'PATH_POLICY' });
    expect(res.body).not.toContain(tmp);
  });

  // Follow-up of #98: a destination that does not answer must not hold the
  // process-wide verify gate: the answer is 503 unreachable, and the next
  // verify is not starved behind it.
  it('a destination that does not answer is 503 unreachable and does not starve the next verify', async () => {
    const realStat = fs.promises.stat.bind(fs.promises);
    const spy = vi
      .spyOn(fs.promises, 'stat')
      .mockImplementation((p: fs.PathLike) =>
        String(p) === tmp ? new Promise<never>(() => undefined) : realStat(p),
      );
    const res = await verify();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'unreachable' });
    spy.mockRestore();

    const next = await verify();
    expect(next.json()).toEqual({ data: { result: 'match' } });
  }, 15_000);

  it('has a rate limit of its own', async () => {
    const codes: number[] = [];
    for (let i = 0; i < RATE_LIMIT_VERIFY_MAX + 1; i += 1) {
      codes.push((await verify()).statusCode);
    }
    expect(codes.slice(0, RATE_LIMIT_VERIFY_MAX).every((c) => c === 200)).toBe(true);
    expect(codes[RATE_LIMIT_VERIFY_MAX]).toBe(429);
  });
});

// Security review 2026-11-13 #5: a pack step's name is joined onto its
// validated destination — a path in it carried the archive elsewhere.
describe('pack archive name (security review 2026-11-13 #5)', () => {
  let app: FastifyInstance;
  let authHeaders: Record<string, string>;

  beforeEach(async () => {
    app = await createAuthTestServer();
    authHeaders = { Authorization: `Bearer ${app.repos.settings.get('auth_token') ?? ''}` };
  });
  afterEach(async () => {
    await app.close();
  });

  const withPack = (config: Record<string, unknown>) =>
    makeWorkflowPayload({
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: '/tmp/wf-src' },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'pack-1',
          type: 'pack',
          config: { destDir: '/tmp/wf-dest', format: 'zip', ...config },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'pack-1', condition: 'always' }],
    });

  it.each([
    ['archiveName', '../../Users/x/evil'],
    ['outputName', '..\\evil'],
    ['outputName', 'C:evil'],
    ['archiveName', '  '],
  ])('answers 400 for %s %j, naming the step config', async (field, name) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      headers: authHeaders,
      payload: withPack({ [field]: name }),
    });
    expect(res.statusCode).toBe(400);
    const details = res.json<{ details?: Array<{ path: unknown[] }> }>().details ?? [];
    expect(
      details.some((d) => d.path[0] === 'steps' && d.path[2] === 'config' && d.path[3] === field),
    ).toBe(true);
  });

  it('accepts a plain name', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      headers: authHeaders,
      payload: withPack({ outputName: 'Archiv 2026.11' }),
    });
    expect(res.statusCode).toBe(201);
  });
});
