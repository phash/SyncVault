// ---------------------------------------------------------------------------
// Review C1/D1: a file-change trigger on a share folder is refused at save
// ---------------------------------------------------------------------------
// A watcher on `\\server\share` would hold an SMB session open as the process
// identity, so the scheduler never arms one — but the job or Sicherung was
// saved silently and never ran (the builder's default was "Automatisch").
// The routes answer 400 `watch-on-network-share` instead. The check reads the
// raw body (no I/O for a UNC spelling), so it runs on every host.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import { STEP_PATH_FIELDS } from '@syncvault/core';
import { workflowWatchOnShareRefusal } from './watch-on-share.js';

const UNC = '\\\\nas\\daten\\praxis';
const WATCH = [{ type: 'file-watcher', debounceMs: 30000 }];

function workflowPayload(srcPath: string, triggers: unknown[]): Record<string, unknown> {
  return {
    name: 'WF',
    steps: [
      { id: 's', type: 'source', config: { path: srcPath }, retryCount: 0, retryDelayMs: 0 },
      {
        id: 'd',
        type: 'destination',
        config: { path: '/tmp/wf-dest' },
        retryCount: 0,
        retryDelayMs: 0,
      },
    ],
    edges: [{ id: 'e', from: 's', to: 'd', condition: 'always' }],
    triggers,
    enabled: true,
  };
}

describe('watch trigger on a network share is refused at save (review C1)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  it('POST /jobs: UNC source + file-watcher → 400 watch-on-network-share', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: makeJobPayload({ source: { type: 'local', path: UNC }, triggers: WATCH }),
    });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ code: string; error: string; field: string }>();
    expect(body.code).toBe('watch-on-network-share');
    expect(body.field).toBe('triggers');
    expect(body.error).toMatch(/schedule/i);
    expect(app.repos.jobs.findAll()).toHaveLength(0);
  });

  it('POST /jobs: every file-event trigger type counts (file-added)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: makeJobPayload({
        source: { type: 'local', path: '//nas/daten' },
        triggers: [{ type: 'file-added' }],
      }),
    });
    expect(res.json<{ code: string }>().code).toBe('watch-on-network-share');
  });

  it('POST /jobs: a local source with a watcher is unaffected', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: makeJobPayload({ triggers: WATCH }),
    });
    expect(res.statusCode).toBe(201);
  });

  it('PUT /jobs/:id: switching the triggers of a job to a watcher is refused against the stored source', async () => {
    const job = app.repos.jobs.create({
      ...(makeJobPayload({ source: { type: 'local', path: UNC } }) as Parameters<
        typeof app.repos.jobs.create
      >[0]),
    });
    const res = await app.inject({
      method: 'PUT',
      url: `/api/jobs/${job.id}`,
      payload: { triggers: WATCH },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('watch-on-network-share');
  });

  it('PUT /jobs/:id: a rename of a legacy job stays possible', async () => {
    const job = app.repos.jobs.create({
      ...(makeJobPayload({ source: { type: 'local', path: UNC }, triggers: WATCH }) as Parameters<
        typeof app.repos.jobs.create
      >[0]),
    });
    const res = await app.inject({
      method: 'PUT',
      url: `/api/jobs/${job.id}`,
      payload: { name: 'renamed', enabled: false },
    });
    expect(res.statusCode).toBe(200);
  });

  it('POST /workflows: a source step on a share + file-watcher → 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: workflowPayload(UNC, WATCH),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('watch-on-network-share');
    expect(app.repos.workflows.findAll()).toHaveLength(0);
  });

  it('PATCH /workflows/:id: adding a watcher to a Sicherung over a share → 400', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: workflowPayload('/tmp/wf-src', [{ type: 'manual' }]),
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ data: { id: string } }>().data.id;
    const wf = app.repos.workflows.findById(id);
    if (wf === null) throw new Error('missing');
    // A stored share source (Linux refuses UNC in the schema, so written directly).
    app.repos.workflows.update(id, {
      steps: wf.steps.map((s) =>
        s.type === 'source' ? { ...s, config: { ...s.config, path: UNC } } : s,
      ),
    });
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${id}`,
      payload: { triggers: WATCH },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('watch-on-network-share');
  });
});

// Round 4, U3: a source step stored under the legacy `localPath` key is a
// watched root too — the check reads every source key the executor reads
// (core `sourceStepPath`), never only `path`.
describe('workflowWatchOnShareRefusal reads every source key (U3)', () => {
  const steps = (config: Record<string, unknown>): unknown[] => [
    { id: 's', type: 'source', config },
  ];

  it('refuses a watcher over a legacy localPath source on a share', async () => {
    await expect(
      workflowWatchOnShareRefusal(
        { triggers: WATCH },
        { steps: steps({ localPath: UNC }), triggers: [] },
      ),
    ).resolves.toMatchObject({ code: 'watch-on-network-share' });
  });

  it('honours every key STEP_PATH_FIELDS lists for a source (drift)', async () => {
    for (const key of STEP_PATH_FIELDS.source) {
      await expect(
        workflowWatchOnShareRefusal({ steps: steps({ [key]: UNC }), triggers: WATCH }),
        key,
      ).resolves.toMatchObject({ code: 'watch-on-network-share' });
    }
  });
});
