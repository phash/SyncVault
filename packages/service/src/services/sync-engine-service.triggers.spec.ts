// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService: triggers that silently did nothing
// (review 2026-11-12 #21, #24, #20, #50, #8)
// ---------------------------------------------------------------------------
// Every case here is a job or Sicherung that is shown as automatic and did
// not run: a system-start trigger nobody fired, a second source folder
// nobody watched, a schedule that was never armed, a timer that fired late.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import cron from 'node-cron';
import { RunStatus, TriggerType } from '@syncvault/core';
import type { Trigger, WorkflowStep } from '@syncvault/core';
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

// chokidar is replaced by controllable watchers; the real-chokidar cases are
// in sync-engine-service.real-watch.spec.ts.
interface MockWatcher {
  paths: unknown;
  on: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  emit(event: string, ...args: unknown[]): void;
}
const watchers = vi.hoisted(() => ({ list: [] as MockWatcher[] }));

vi.mock('chokidar', () => ({
  watch: vi.fn((paths: unknown) => {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const watcher: MockWatcher = {
      paths,
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
        return watcher;
      }),
      close: vi.fn(() => Promise.resolve()),
      emit(event, ...args) {
        for (const h of handlers.get(event) ?? []) h(...args);
      },
    };
    watchers.list.push(watcher);
    return watcher;
  }),
}));

describe('SyncEngineService — triggers', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;
  let base: string;
  let src: string;
  let src2: string;
  let dst: string;

  beforeEach(async () => {
    watchers.list.length = 0;
    fileLoggerMock.error.mockClear();
    fileLoggerMock.warn.mockClear();
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
    base = mkdtempSync(join(tmpdir(), 'sv-triggers-'));
    src = join(base, 'src');
    src2 = join(base, 'src2');
    dst = join(base, 'dst');
    mkdirSync(src);
    mkdirSync(src2);
    mkdirSync(dst);
    writeFileSync(join(src, 'a.txt'), 'A');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await app.close();
    rmSync(base, { recursive: true, force: true });
  });

  const sourceStep = (id: string, path: string): WorkflowStep => ({
    id,
    type: 'source',
    config: { path },
    retryCount: 0,
    retryDelayMs: 0,
  });

  function workflowWith(
    triggers: Trigger[],
    options: { enabled?: boolean; sources?: string[] } = {},
  ): ReturnType<Repositories['workflows']['create']> {
    return repos.workflows.create({
      name: 'Sicherung',
      description: '',
      steps: (options.sources ?? [src]).map((p, i) => sourceStep(`source-${i + 1}`, p)),
      edges: [],
      triggers,
      enabled: options.enabled ?? true,
    });
  }

  function jobWith(triggers: Trigger[]): ReturnType<Repositories['jobs']['create']> {
    return repos.jobs.create({
      name: 'Kopie',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers,
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    });
  }

  const runsOf = (workflowId: string): ReturnType<Repositories['runs']['findByWorkflowId']> =>
    repos.runs.findByWorkflowId(workflowId, { limit: 50, offset: 0 });

  // ── #21 ──────────────────────────────────────────────────────────────────
  describe('a Sicherung with the system-start trigger (#21)', () => {
    it('runs once when the engine starts', async () => {
      const workflow = workflowWith([{ type: TriggerType.SystemStart }]);
      const finished = new Promise<RunStatus>((resolve) => {
        syncEngine.once('workflow:finished', (e) => resolve(e.status));
      });

      syncEngine.start();

      expect(await finished).toBe(RunStatus.Success);
      const runs = runsOf(workflow.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ kind: 'workflow', status: RunStatus.Success });
      syncEngine.stop();
    });

    it('does not run a disabled one', async () => {
      const workflow = workflowWith([{ type: TriggerType.SystemStart }], { enabled: false });
      const runWorkflow = vi.spyOn(syncEngine, 'runWorkflow');

      syncEngine.start();
      await new Promise((r) => setTimeout(r, 50));

      expect(runWorkflow).not.toHaveBeenCalled();
      expect(runsOf(workflow.id)).toEqual([]);
      syncEngine.stop();
    });

    it('does not run it when it is saved (re-scheduled) — only at start', async () => {
      const workflow = workflowWith([{ type: TriggerType.SystemStart }]);
      const runWorkflow = vi.spyOn(syncEngine, 'runWorkflow');

      // What PUT /api/workflows/:id does.
      syncEngine.removeWorkflowFromScheduler(workflow.id);
      syncEngine.addWorkflowToScheduler(workflow);
      await new Promise((r) => setTimeout(r, 50));

      expect(runWorkflow).not.toHaveBeenCalled();
      expect(runsOf(workflow.id)).toEqual([]);
    });

    it('runs once per start', async () => {
      const workflow = workflowWith([{ type: TriggerType.SystemStart }]);
      const untilFinished = (): Promise<void> =>
        new Promise((resolve) => {
          syncEngine.once('workflow:finished', () => resolve());
        });

      let finished = untilFinished();
      syncEngine.start();
      await finished;
      await vi.waitFor(() => expect(syncEngine.getRunningWorkflows()).toEqual([]));
      syncEngine.stop();

      finished = untilFinished();
      syncEngine.start();
      await finished;

      expect(runsOf(workflow.id)).toHaveLength(2);
      syncEngine.stop();
    });

    // Review 2026-11-12 #73: the app restarts the engine after a config
    // restore; system start is not fired a second time in one process.
    it('fires nothing with fireSystemStart: false', async () => {
      workflowWith([{ type: TriggerType.SystemStart }]);
      const runWorkflow = vi.spyOn(syncEngine, 'runWorkflow');

      syncEngine.start({ fireSystemStart: false });
      await new Promise((r) => setTimeout(r, 50));

      expect(runWorkflow).not.toHaveBeenCalled();
      syncEngine.stop();
    });

    it('says in the log that a shutdown trigger does nothing for a Sicherung', () => {
      const workflow = workflowWith([{ type: TriggerType.SystemShutdown }]);

      syncEngine.addWorkflowToScheduler(workflow);

      expect(fileLoggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining('shutdown'),
        expect.objectContaining({ workflowId: workflow.id }),
      );
    });
  });

  // ── #24 and #20 ──────────────────────────────────────────────────────────
  describe('file-event triggers of a Sicherung (#24, #20)', () => {
    it('watches every source folder, not only the first', async () => {
      const workflow = workflowWith([{ type: TriggerType.FileWatcher, debounceMs: 10 }], {
        sources: [src, src2],
      });

      syncEngine.addWorkflowToScheduler(workflow);

      await syncEngine.watchersSettled();

      expect(watchers.list).toHaveLength(1);
      expect(watchers.list[0]?.paths).toEqual([src, src2]);
      syncEngine.removeWorkflowFromScheduler(workflow.id);
    });

    it('opens one watcher for several file-event triggers', async () => {
      const workflow = workflowWith(
        [
          { type: TriggerType.FileWatcher },
          { type: TriggerType.FileAdded },
          { type: TriggerType.FileDeleted },
        ],
        { sources: [src, src2] },
      );

      syncEngine.addWorkflowToScheduler(workflow);

      await syncEngine.watchersSettled();

      expect(watchers.list).toHaveLength(1);
      syncEngine.removeWorkflowFromScheduler(workflow.id);
    });

    it('arms one run for a change, with the shortest waiting time', async () => {
      vi.useFakeTimers();
      const workflow = workflowWith([
        { type: TriggerType.FileWatcher, debounceMs: 60_000 },
        { type: TriggerType.FileAdded, debounceMs: 5_000 },
      ]);
      const runWorkflow = vi.spyOn(syncEngine, 'runWorkflow').mockResolvedValue('run');
      syncEngine.addWorkflowToScheduler(workflow);
      await syncEngine.watchersSettled();

      watchers.list[0]?.emit('add', join(src, 'new.txt'));
      expect(syncEngine.pendingWorkflowTriggers(workflow.id)).toBe(1);
      vi.advanceTimersByTime(4_999);
      expect(runWorkflow).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);

      expect(runWorkflow).toHaveBeenCalledTimes(1);
      syncEngine.removeWorkflowFromScheduler(workflow.id);
    });

    it('listens only for the events the triggers ask for', async () => {
      vi.useFakeTimers();
      const workflow = workflowWith([{ type: TriggerType.FileAdded, debounceMs: 10 }]);
      syncEngine.addWorkflowToScheduler(workflow);
      await syncEngine.watchersSettled();
      const watcher = watchers.list[0];

      watcher?.emit('change', join(src, 'a.txt'));
      watcher?.emit('unlink', join(src, 'a.txt'));
      expect(syncEngine.pendingWorkflowTriggers(workflow.id)).toBe(0);
      watcher?.emit('add', join(src, 'b.txt'));
      expect(syncEngine.pendingWorkflowTriggers(workflow.id)).toBe(1);

      syncEngine.removeWorkflowFromScheduler(workflow.id);
    });

    it('closes the watcher when the Sicherung is unscheduled', async () => {
      const workflow = workflowWith([{ type: TriggerType.FileWatcher }], { sources: [src, src2] });
      syncEngine.addWorkflowToScheduler(workflow);
      await syncEngine.watchersSettled();

      syncEngine.removeWorkflowFromScheduler(workflow.id);

      expect(watchers.list[0]?.close).toHaveBeenCalledOnce();
    });

    // Review N1: the folders are resolved asynchronously (a sleeping NAS
    // behind a mapped drive froze the main process); scheduling returns at
    // once and the watcher follows — unless the Sicherung is gone by then.
    it('arms the watcher after the folders are resolved, not during scheduling', async () => {
      const workflow = workflowWith([{ type: TriggerType.FileWatcher }]);
      syncEngine.addWorkflowToScheduler(workflow);
      expect(watchers.list).toHaveLength(0);
      await syncEngine.watchersSettled();
      expect(watchers.list).toHaveLength(1);
      syncEngine.removeWorkflowFromScheduler(workflow.id);
    });

    it('puts no watcher on a Sicherung unscheduled before its folders resolved', async () => {
      const workflow = workflowWith([{ type: TriggerType.FileWatcher }]);
      syncEngine.addWorkflowToScheduler(workflow);
      syncEngine.removeWorkflowFromScheduler(workflow.id);
      await syncEngine.watchersSettled();
      expect(watchers.list).toHaveLength(0);
    });
  });

  describe('file-event triggers of a job (#20)', () => {
    it('one added file starts the default "automatic" job once, with no skipped run', async () => {
      // What the simple builder saves by default: changed + added.
      const job = jobWith([
        { type: TriggerType.FileWatcher, debounceMs: 20 },
        { type: TriggerType.FileAdded, debounceMs: 20 },
      ]);
      const skipped = vi.fn();
      syncEngine.on('job:skipped', skipped);
      const done = new Promise<void>((resolve) => {
        syncEngine.once('job:finished', () => resolve());
      });
      syncEngine.addJobToScheduler(job);
      await syncEngine.watchersSettled();
      expect(watchers.list).toHaveLength(1);

      watchers.list[0]?.emit('add', join(src, 'new.txt'));
      await done;
      // Past the debounce of a second watcher, had there been one.
      await new Promise((r) => setTimeout(r, 60));

      const runs = repos.runs.findByJobId(job.id, { limit: 50, offset: 0 });
      expect(runs.map((r) => r.status)).toEqual([RunStatus.Success]);
      expect(skipped).not.toHaveBeenCalled();
      syncEngine.removeJobFromScheduler(job.id);
    });
  });

  // ── #50 ──────────────────────────────────────────────────────────────────
  describe('a stored schedule the scheduler cannot arm (#50)', () => {
    it('is logged for a Sicherung instead of being skipped in silence', () => {
      // A row saved before schedules were validated at save time.
      const workflow = {
        id: 'legacy-workflow',
        enabled: true,
        triggers: [{ type: TriggerType.Schedule, cron: '0 25 * * *' }] as Trigger[],
        steps: [{ type: 'source', config: { path: src } }],
      };

      syncEngine.addWorkflowToScheduler(workflow);

      expect(fileLoggerMock.error).toHaveBeenCalledWith(
        expect.stringContaining('0 25 * * *'),
        expect.objectContaining({ workflowId: 'legacy-workflow' }),
      );
      syncEngine.removeWorkflowFromScheduler(workflow.id);
    });
  });

  // ── #8 ───────────────────────────────────────────────────────────────────
  describe('a cron timer that fires late (#8)', () => {
    it('runs a nightly Sicherung after the computer slept through its time', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(new Date(2026, 0, 1, 2, 59, 50));
      const workflow = workflowWith([{ type: TriggerType.Schedule, cron: '0 3 * * *' }]);
      const runWorkflow = vi.spyOn(syncEngine, 'runWorkflow').mockResolvedValue('run');
      syncEngine.addWorkflowToScheduler(workflow);

      vi.setSystemTime(new Date(2026, 0, 1, 8, 0, 0));
      await vi.runOnlyPendingTimersAsync();

      expect(runWorkflow).toHaveBeenCalledTimes(1);
      expect(runWorkflow).toHaveBeenCalledWith(workflow.id, 'schedule');
      syncEngine.removeWorkflowFromScheduler(workflow.id);
    });

    it('records ONE skipped run when a Sicherung slot was given up for good', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(new Date(2026, 0, 1, 2, 59, 50));
      // Thursdays at 03:00; the computer wakes on Saturday.
      const workflow = workflowWith([{ type: TriggerType.Schedule, cron: '0 3 * * 4' }]);
      const runWorkflow = vi.spyOn(syncEngine, 'runWorkflow').mockResolvedValue('run');
      const skipped = vi.fn();
      syncEngine.on('job:skipped', skipped);
      syncEngine.addWorkflowToScheduler(workflow);

      vi.setSystemTime(new Date(2026, 0, 3, 9, 0, 0));
      await vi.runOnlyPendingTimersAsync();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(runWorkflow).not.toHaveBeenCalled();
      const runs = runsOf(workflow.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe(RunStatus.Skipped);
      expect(runs[0]?.errorMessage).toMatch(/verpasst/);
      expect(skipped).toHaveBeenCalledWith({ jobId: workflow.id, reason: 'missed-schedule' });
      expect(fileLoggerMock.warn).toHaveBeenCalledWith(
        expect.stringContaining('missed'),
        expect.objectContaining({ workflowId: workflow.id }),
      );
      syncEngine.removeWorkflowFromScheduler(workflow.id);
    });

    it('records ONE skipped run for a job, however many slots were missed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(new Date(2026, 0, 1, 12, 0, 30));
      const job = jobWith([{ type: TriggerType.Schedule, cron: '* * * * *' }]);
      const runJob = vi.spyOn(syncEngine, 'runJob').mockReturnValue('run');
      syncEngine.addJobToScheduler(job);

      // Ten minutes asleep. The fake clock keeps the timer's remaining 30 s,
      // so it fires at 12:11:00: the slots 12:01 to 12:10 are gone, 12:11 runs.
      vi.setSystemTime(new Date(2026, 0, 1, 12, 10, 30));
      await vi.runOnlyPendingTimersAsync();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(runJob).toHaveBeenCalledTimes(1);
      const runs = repos.runs.findByJobId(job.id, { limit: 50, offset: 0 });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe(RunStatus.Skipped);
      expect(runs[0]?.errorMessage).toMatch(/^10 geplante Läufe verpasst/);
      syncEngine.removeJobFromScheduler(job.id);
    });

    it('drops a pending report when the engine stops', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(new Date(2026, 0, 1, 2, 59, 50));
      const workflow = workflowWith([{ type: TriggerType.Schedule, cron: '0 3 * * 4' }]);
      syncEngine.addWorkflowToScheduler(workflow);
      vi.setSystemTime(new Date(2026, 0, 3, 9, 0, 0));
      await vi.runOnlyPendingTimersAsync();

      syncEngine.stop();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(runsOf(workflow.id)).toEqual([]);
    });
  });

  // ── Review 2026-11-12 #104 ───────────────────────────────────────────────
  // `stop()` left every removed cron task in node-cron's global registry;
  // each workflow save, pause and resume re-schedules.
  describe('cron tasks of a removed workflow (#104)', () => {
    it("leave node-cron's registry on remove and on engine stop", () => {
      const before = cron.getTasks().size;
      const workflow = workflowWith([{ type: TriggerType.Schedule, cron: '0 3 * * *' }]);
      for (let i = 0; i < 20; i++) {
        syncEngine.addWorkflowToScheduler(workflow);
        syncEngine.removeWorkflowFromScheduler(workflow.id);
      }
      expect(cron.getTasks().size).toBe(before);

      syncEngine.addWorkflowToScheduler(workflow);
      expect(cron.getTasks().size).toBe(before + 1);
      syncEngine.stop();
      expect(cron.getTasks().size).toBe(before);
    });
  });
});
