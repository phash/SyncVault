// ---------------------------------------------------------------------------
// Review C1/D1: a stored file-change trigger on a share folder leaves a trace
// ---------------------------------------------------------------------------
// The routes refuse such a trigger at save time; entries stored before (dev
// builds, imports from older versions) are never watched by the scheduler.
// That refusal used to reach only the file log — history, e-mail and the
// event log saw nothing, and the job simply never ran. Now it is a failed run
// (code WATCH_ON_NETWORK_SHARE), once per service start per entry.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RunStatus, TriggerType } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  const quiet = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  return {
    ...actual,
    getFileLogger: () => quiet as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

const SHARE_DIR = '\\\\nas\\backup\\praxis';

describe('a stored watch trigger on a network share (review C1)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    app.syncEngine.stop();
    await app.close();
  });

  it('a job: one failed run with WATCH_ON_NETWORK_SHARE per start, and job:error with its runId', () => {
    const job = app.repos.jobs.create({
      name: 'NAS watch',
      description: '',
      type: 'sync-one' as never,
      source: { type: 'local', path: SHARE_DIR },
      destination: { type: 'local', path: '/tmp/sv-c1-dst' },
      triggers: [{ type: TriggerType.FileWatcher }],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    });
    const errors: Array<{ jobId: string; runId: string }> = [];
    app.syncEngine.on('job:error', (e) => errors.push(e));

    app.syncEngine.start();
    app.syncEngine.removeJobFromScheduler(job.id);
    app.syncEngine.addJobToScheduler(job);

    const runs = app.repos.runs.findByJobId(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: RunStatus.Error, errorCode: 'WATCH_ON_NETWORK_SHARE' });
    expect(runs[0]?.errorMessage).toMatch(/network share/);
    expect(errors).toEqual([expect.objectContaining({ jobId: job.id, runId: runs[0]?.id })]);
  });

  it('a Sicherung: one failed run with WATCH_ON_NETWORK_SHARE per start, and workflow:finished (error)', async () => {
    const wf = app.repos.workflows.create({
      name: 'NAS-Sicherung',
      description: '',
      steps: [
        {
          id: 's',
          type: 'source',
          config: { path: '/tmp/sv-c1-src' },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'd',
          type: 'destination',
          config: { path: '/tmp/sv-c1-dst' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e', from: 's', to: 'd', condition: 'always' }],
      triggers: [{ type: TriggerType.FileWatcher }],
      enabled: true,
    });
    // Stored before the save-time check (Linux refuses UNC in the schema).
    const stored = app.repos.workflows.update(wf.id, {
      steps: wf.steps.map((s) =>
        s.type === 'source' ? { ...s, config: { ...s.config, path: SHARE_DIR } } : s,
      ),
    });
    const finished: Array<{ workflowId: string; runId: string; status?: string }> = [];
    app.syncEngine.on('workflow:finished', (e) => finished.push(e));

    app.syncEngine.start();
    app.syncEngine.removeWorkflowFromScheduler(wf.id);
    app.syncEngine.addWorkflowToScheduler(stored);
    await app.syncEngine.watchersSettled();

    const runs = app.repos.runs.findByWorkflowId(wf.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: RunStatus.Error, errorCode: 'WATCH_ON_NETWORK_SHARE' });
    expect(finished).toEqual([
      expect.objectContaining({ workflowId: wf.id, runId: runs[0]?.id, status: RunStatus.Error }),
    ]);
  });

  it('a disabled entry leaves no trace (it is not scheduled at all)', () => {
    const job = app.repos.jobs.create({
      name: 'off',
      description: '',
      type: 'sync-one' as never,
      source: { type: 'local', path: SHARE_DIR },
      destination: { type: 'local', path: '/tmp/sv-c1-dst' },
      triggers: [{ type: TriggerType.FileWatcher }],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: false,
    });
    app.syncEngine.start();
    expect(app.repos.runs.findByJobId(job.id)).toHaveLength(0);
  });
});
