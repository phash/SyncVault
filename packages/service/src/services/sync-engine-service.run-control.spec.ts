// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService: run control and the event contract
// (review 2026-11-12 #97, #48, #96, #85, #108, #47, #83, #9)
// ---------------------------------------------------------------------------
// What Stop, Pause and an automatic trigger do to a run that is under way,
// and what the events of a run tell a listener.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus } from '@syncvault/core';
import type { RootProber, WorkflowStep } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import type { SyncEngineService } from './sync-engine-service.js';
import type { Repositories } from '../server.js';

// A stand-in for the Winston file logger (see sync-engine-service.spec.ts).
const fileLoggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    getFileLogger: () => fileLoggerMock as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

/**
 * A drive probe that answers "everything reachable" only once it is released.
 * `executeRun` awaits the probe before it touches any file, so this holds a
 * run open at a known point without any timing.
 */
function gatedProber(): { prober: RootProber; release: () => void; calls: () => number } {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let calls = 0;
  return {
    prober: async () => {
      calls++;
      await gate;
      return { unreachable: [], isReachable: () => true };
    },
    release: () => open(),
    calls: () => calls,
  };
}

describe('SyncEngineService — run control', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    fileLoggerMock.info.mockClear();
    fileLoggerMock.warn.mockClear();
    fileLoggerMock.error.mockClear();
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
    src = mkdtempSync(join(tmpdir(), 'sv-rc-src-'));
    dst = mkdtempSync(join(tmpdir(), 'sv-rc-dst-'));
  });

  afterEach(async () => {
    await app.close();
    rmSync(src, { recursive: true, force: true });
    rmSync(dst, { recursive: true, force: true });
  });

  function localJob(
    overrides: { type?: string; deleteOrphans?: boolean; verifyIntegrity?: boolean } = {},
  ): ReturnType<Repositories['jobs']['create']> {
    return repos.jobs.create({
      name: 'Run Control Job',
      description: '',
      type: (overrides.type ?? 'backup') as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: {
        conflictStrategy: 'newer-wins' as never,
        deleteOrphans: overrides.deleteOrphans ?? false,
        ...(overrides.verifyIntegrity === undefined
          ? {}
          : { verifyIntegrity: overrides.verifyIntegrity }),
      },
      enabled: true,
    });
  }

  function settle(jobId: string): Promise<{ type: 'finished' | 'error'; status?: string }> {
    return new Promise((resolve) => {
      const onFinished = (e: { jobId: string; status: RunStatus }): void => {
        if (e.jobId !== jobId) return;
        cleanup();
        resolve({ type: 'finished', status: e.status });
      };
      const onError = (e: { jobId: string }): void => {
        if (e.jobId !== jobId) return;
        cleanup();
        resolve({ type: 'error' });
      };
      const cleanup = (): void => {
        syncEngine.off('job:finished', onFinished);
        syncEngine.off('job:error', onError);
      };
      syncEngine.on('job:finished', onFinished);
      syncEngine.on('job:error', onError);
    });
  }

  const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  // ── #97: a stale run must not unregister the restarted one ──────────────
  //
  // The job twin of the workflow test "does not let a shut-down run
  // deregister the restarted one". `stop()` clears the map while the old
  // run is still on its way out; a restart registers the same job id again,
  // and the old run then removed THAT entry by key.
  describe('a stopped run and its restarted successor (#97)', () => {
    it('does not let a shut-down job run deregister the restarted one', async () => {
      writeFileSync(join(src, 'a.txt'), 'a');
      const job = localJob();
      const first = gatedProber();
      syncEngine.useRootProber(first.prober);

      const firstRun = syncEngine.runJob(job.id);
      await vi.waitFor(() => expect(first.calls()).toBe(1));

      syncEngine.stop();
      syncEngine.start();
      const second = gatedProber();
      syncEngine.useRootProber(second.prober);
      const secondRun = syncEngine.runJob(job.id);
      expect(secondRun).not.toBe('');
      expect(secondRun).not.toBe(firstRun);
      await vi.waitFor(() => expect(second.calls()).toBe(1));

      // The first run now notices its abort and leaves.
      first.release();
      await tick(20);

      expect(syncEngine.getRunningJobs()).toEqual([job.id]);
      // Dedup is intact: a further start is a duplicate, not a third run.
      expect(syncEngine.runJob(job.id)).toBe('');
      // ...and Stop still reaches the run.
      expect(() => syncEngine.cancelJob(job.id)).not.toThrow();

      second.release();
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
      expect(repos.runs.findById(secondRun)?.status).toBe(RunStatus.Cancelled);
      expect(existsSync(join(dst, 'a.txt'))).toBe(false);
      expect(readdirSync(dst)).toEqual([]);
    });
  });

  function backupWorkflow(name: string): ReturnType<Repositories['workflows']['create']> {
    return repos.workflows.create({
      name,
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: {
            destDir: dst,
            nameTemplate: 'sich_%YYYY%MM%DD_%HH%mm%ss',
            packed: true,
            format: 'zip',
          },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
      triggers: [],
      enabled: true,
    });
  }

  function slowWorkflow(name: string): ReturnType<Repositories['workflows']['create']> {
    const wait = (id: string): WorkflowStep => ({
      id,
      type: 'wait',
      config: { waitMinutes: 0.004 },
      retryCount: 0,
      retryDelayMs: 0,
    });
    return repos.workflows.create({
      name,
      description: '',
      steps: [wait('wait-1'), wait('wait-2')],
      edges: [{ id: 'e1', from: 'wait-1', to: 'wait-2', condition: 'always' }],
      triggers: [],
      enabled: true,
    });
  }

  function workflowFinished(workflowId: string): Promise<{ runId: string; status: RunStatus }> {
    return new Promise((resolve) => {
      const onFinished = (e: { workflowId: string; runId: string; status: RunStatus }): void => {
        if (e.workflowId !== workflowId) return;
        syncEngine.off('workflow:finished', onFinished);
        resolve({ runId: e.runId, status: e.status });
      };
      syncEngine.on('workflow:finished', onFinished);
    });
  }

  // ── #48: every step event names its workflow ────────────────────────────
  //
  // Only `step:started` and `run:summary` carried the workflow id. A window
  // that opens while a Sicherung is inside its one long `backup` step hears
  // `step:progress` first, and with a second thing active it could not tell
  // which card the progress belongs to — no live card until the run ended.
  describe('step events carry the workflow id (#48)', () => {
    it('stamps workflowId on step:progress, step:completed and step:log', async () => {
      writeFileSync(join(src, 'a.txt'), 'alpha');
      writeFileSync(join(src, 'b.txt'), 'beta');
      const workflow = backupWorkflow('Fotos');
      const seen: Array<{ type: string; workflowId: unknown; runId: string }> = [];
      for (const type of ['step:progress', 'step:completed', 'step:log'] as const) {
        syncEngine.on(type, (e) => {
          seen.push({
            type,
            workflowId: (e as { workflowId?: unknown }).workflowId,
            runId: e.runId,
          });
        });
      }
      const done = workflowFinished(workflow.id);

      const runId = await syncEngine.runWorkflow(workflow.id);
      expect((await done).status).toBe(RunStatus.Success);

      for (const type of ['step:progress', 'step:completed', 'step:log']) {
        expect(seen.some((e) => e.type === type)).toBe(true);
      }
      expect(seen.filter((e) => e.workflowId !== workflow.id || e.runId !== runId)).toEqual([]);
    });
  });

  // ── #96: a run that fails before its executor starts still ends ─────────
  //
  // `workflow:finished` is a workflow's only terminal event: the failure
  // mail, the tray and the open pages wait for it. A run whose start threw
  // (a database read failing right after the run row was written) closed its
  // row as Error and said nothing — an unattended Sicherung failed silently.
  describe('a workflow run that cannot start (#96)', () => {
    it('emits workflow:finished as Error once the row is final and the id is free', async () => {
      const workflow = slowWorkflow('Locked DB Workflow');
      const events: Array<Record<string, unknown>> = [];
      const atEvent: Array<{ running: string[]; rowStatus: unknown }> = [];
      syncEngine.on('workflow:finished', (e) => {
        events.push(e);
        atEvent.push({
          running: syncEngine.getRunningWorkflows(),
          rowStatus: repos.runs.findById(e.runId)?.status,
        });
      });
      // A transient fault: the one read right after the run row was written.
      vi.spyOn(repos.settings, 'get').mockImplementationOnce(() => {
        throw new Error('database is locked');
      });

      await expect(syncEngine.runWorkflow(workflow.id)).rejects.toThrow('database is locked');

      const [row] = repos.runs.findByWorkflowId(workflow.id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        workflowId: workflow.id,
        runId: row?.id,
        cancelled: false,
        status: RunStatus.Error,
        summary: { runId: row?.id, workflowId: workflow.id, success: false, errors: 1 },
      });
      expect(atEvent).toEqual([{ running: [], rowStatus: RunStatus.Error }]);
      // The unattended trace: the daily file log names the run.
      expect(fileLoggerMock.error).toHaveBeenCalledWith(
        expect.stringContaining('could not start'),
        expect.objectContaining({ workflowId: workflow.id, runId: row?.id }),
      );
    });

    it('still rejects with the original error when a workflow:finished listener throws', async () => {
      const workflow = slowWorkflow('Throwing Listener Workflow');
      syncEngine.on('workflow:finished', () => {
        throw new Error('listener blew up');
      });
      // A transient fault: the one read right after the run row was written.
      vi.spyOn(repos.settings, 'get').mockImplementationOnce(() => {
        throw new Error('database is locked');
      });

      await expect(syncEngine.runWorkflow(workflow.id)).rejects.toThrow('database is locked');
      expect(syncEngine.getRunningWorkflows()).toEqual([]);
    });
  });
});
