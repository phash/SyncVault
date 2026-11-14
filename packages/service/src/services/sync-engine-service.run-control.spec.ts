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
import {
  FileScanner,
  LogLevel,
  PAUSE_AUTO_LIFT_MS,
  RunStatus,
  TriggerType,
  pauseEndsAt,
} from '@syncvault/core';
import type { RootProber, WorkflowStep } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import type { SyncEngineService } from './sync-engine-service.js';
import { JobStateErrorCode } from './job-state-error.js';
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

  /** Start a run and pause it on its first progress frame. Resolves once paused. */
  function runAndPause(jobId: string): Promise<string> {
    return new Promise((resolve) => {
      let requested = false;
      const onProgress = (): void => {
        if (requested) return;
        requested = true;
        syncEngine.pauseJob(jobId);
      };
      const onPaused = (e: { jobId: string; runId: string }): void => {
        if (e.jobId !== jobId) return;
        syncEngine.off('job:progress', onProgress);
        syncEngine.off('job:paused', onPaused);
        resolve(e.runId);
      };
      syncEngine.on('job:progress', onProgress);
      syncEngine.on('job:paused', onPaused);
      syncEngine.runJob(jobId);
    });
  }

  // ── #85: the paused row keeps only what resume reads ────────────────────
  //
  // Pause wrote every action still pending into the run row — tens of MB for
  // a large first sync, stringified on the engine thread — and every run list
  // shipped it to the window, which never reads it. Resume re-plans from a
  // fresh scan (SVC-11) and needs only the two roots and a count.
  describe('paused state (#85)', () => {
    it('stores the roots and a count, not the pending actions; resume completes the run', async () => {
      const total = 600;
      for (let i = 0; i < total; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const job = localJob();

      const runId = await runAndPause(job.id);

      const stored = repos.runs.findById(runId)?.remainingPlan ?? '';
      const copiedAtPause = readdirSync(dst).length;
      expect(copiedAtPause).toBeLessThan(total);
      expect(stored.length).toBeGreaterThan(0);
      expect(stored.length).toBeLessThan(1024);
      const parsed = JSON.parse(stored) as Record<string, unknown>;
      expect(parsed).toMatchObject({ sourceRoot: src, destRoot: dst });
      expect(parsed['remainingCount']).toBe(total - copiedAtPause);
      for (const key of ['plan', 'toCopy', 'toDelete']) expect(parsed).not.toHaveProperty(key);
      // Review 2026-11-12 #40: the pause line is coded for the UI's language.
      const pauseRow = repos.logs.findByRunId(runId).find((l) => l.code === 'JOB_RUN_PAUSED');
      expect(pauseRow?.params).toEqual({
        copied: copiedAtPause,
        remaining: total - copiedAtPause,
      });

      const done = settle(job.id);
      expect(syncEngine.resumeJob(job.id)).toBe(runId);
      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(readdirSync(dst)).toHaveLength(total);
      expect(repos.runs.findById(runId)?.remainingPlan).toBeNull();
    });

    it('refuses to resume when the job folders changed since the pause', async () => {
      for (let i = 0; i < 200; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const job = localJob();
      const runId = await runAndPause(job.id);
      const other = mkdtempSync(join(tmpdir(), 'sv-rc-other-'));
      try {
        repos.jobs.update(job.id, { destination: { type: 'local', path: other } });

        expect(() => syncEngine.resumeJob(job.id)).toThrow(/configuration changed/);
        expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Paused);
        expect(readdirSync(other)).toEqual([]);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it('still reads a paused row written by an older version (v2 wrapper)', () => {
      const job = localJob();
      const paused = repos.runs.create({ jobId: job.id });
      repos.runs.markAsPaused(
        paused.id,
        JSON.stringify({
          __v: 2,
          sourceRoot: src,
          destRoot: join(dst, 'elsewhere'),
          plan: { toCopy: [], toDelete: [], toSkip: [], conflicts: [] },
        }),
      );

      expect(() => syncEngine.resumeJob(job.id)).toThrow(/configuration changed/);
    });
  });

  // ── #108: a resumed run does not count its own copies as skipped ────────
  //
  // Resume re-plans, and the re-plan finds every file the first pass copied
  // identical on both sides. Those were reported as "skipped" next to the
  // cumulative "copied": 1000 copied, 600 skipped, 1000 scanned.
  describe('figures of a paused and resumed run (#108)', () => {
    it('reports no skipped files for a run that left nothing out', async () => {
      const total = 300;
      for (let i = 0; i < total; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const job = localJob();
      const runId = await runAndPause(job.id);
      const copiedAtPause = repos.runs.findById(runId)?.filesCopied ?? 0;
      expect(copiedAtPause).toBeGreaterThan(0);
      expect(copiedAtPause).toBeLessThan(total);

      const results: Array<{ filesSkipped?: number; filesCopied?: number }> = [];
      syncEngine.on('job:finished', (e) => results.push(e.result ?? {}));
      const done = settle(job.id);
      syncEngine.resumeJob(job.id);
      await done;

      expect(repos.runs.findById(runId)).toMatchObject({
        status: RunStatus.Success,
        filesScanned: total,
        filesCopied: total,
        filesSkipped: 0,
      });
      expect(results).toMatchObject([{ filesCopied: total, filesSkipped: 0 }]);
      expect(readdirSync(dst)).toHaveLength(total);
    });

    it('keeps a real skip: a file that was already identical before the run', async () => {
      writeFileSync(join(src, 'already-there.txt'), 'same on both sides');
      const job = localJob();
      const first = settle(job.id);
      syncEngine.runJob(job.id);
      expect(await first).toEqual({ type: 'finished', status: RunStatus.Success });

      const added = 300;
      for (let i = 0; i < added; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const runId = await runAndPause(job.id);
      const done = settle(job.id);
      syncEngine.resumeJob(job.id);
      await done;

      expect(repos.runs.findById(runId)).toMatchObject({
        status: RunStatus.Success,
        filesScanned: added + 1,
        filesCopied: added,
        filesSkipped: 1,
      });
    });
  });

  // ── #47: Stop during the scan, and a start while the run still stops ────
  //
  // Stop marked the run Cancelled at once, but the scan could not be
  // cancelled: both trees were walked to the end (and hashed, with integrity
  // checking on) while the job id stayed taken. Every Start in that window
  // got "could not be started — check that the service is reachable" and
  // wrote an "Übersprungen" row into the history.
  describe('Stop during the scan phase (#47)', () => {
    it("hands the run's signal to the scan and ends quietly when the scan is cancelled", async () => {
      writeFileSync(join(src, 'a.txt'), 'a');
      const job = localJob();
      let scanSignal: AbortSignal | undefined;
      let failScan: (err: unknown) => void = () => undefined;
      const scan = vi
        .spyOn(FileScanner.prototype, 'scan')
        .mockImplementationOnce((_root, options) => {
          scanSignal = options?.signal;
          return new Promise((_resolve, reject) => {
            failScan = reject;
          });
        });
      const errors: unknown[] = [];
      syncEngine.on('job:error', (e) => errors.push(e));

      const runId = syncEngine.runJob(job.id);
      // #31: the destination is scanned at the same time (a real scan,
      // aborted by the same Stop), so the stub is not the only call.
      await vi.waitFor(() => expect(scan).toHaveBeenCalled());
      syncEngine.cancelJob(job.id);

      expect(scanSignal?.aborted).toBe(true);
      // What the real scanner does with an aborted signal.
      failScan(scanSignal?.reason);
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));

      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
      expect(errors).toEqual([]);
      expect(existsSync(join(dst, 'a.txt'))).toBe(false);

      // The id is free: the next start is a real run that copies the file.
      const done = settle(job.id);
      const next = syncEngine.runJob(job.id);
      expect(next).not.toBe('');
      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(existsSync(join(dst, 'a.txt'))).toBe(true);
    });

    it('a real scan stops when the run is cancelled', async () => {
      for (let i = 0; i < 400; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const job = localJob({ verifyIntegrity: true });
      const realScan = FileScanner.prototype.scan;
      let scanned: Promise<unknown> | undefined;
      vi.spyOn(FileScanner.prototype, 'scan').mockImplementationOnce(function (
        this: FileScanner,
        root,
        options,
      ) {
        scanned = realScan.call(this, root, options);
        // Stop as soon as the scan is under way.
        syncEngine.cancelJob(job.id);
        return scanned as ReturnType<typeof realScan>;
      });

      const runId = syncEngine.runJob(job.id);
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));

      await expect(scanned).rejects.toMatchObject({ name: 'AbortError' });
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
      expect(readdirSync(dst)).toEqual([]);
    });
  });

  describe('a start while the previous run is still stopping (#47)', () => {
    it('refuses a job start with the code "stopping" and writes no skipped row', async () => {
      const job = localJob();
      const gate = gatedProber();
      syncEngine.useRootProber(gate.prober);
      const skipped: unknown[] = [];
      syncEngine.on('job:skipped', (e) => skipped.push(e));

      syncEngine.runJob(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      syncEngine.cancelJob(job.id);

      let thrown: unknown;
      try {
        syncEngine.runJob(job.id);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toMatchObject({ name: 'JobStateError', code: JobStateErrorCode.Stopping });
      expect(skipped).toEqual([]);
      expect(repos.runs.findByJobId(job.id).map((r) => r.status)).toEqual([RunStatus.Cancelled]);

      gate.release();
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
    });

    it('a genuine duplicate start is still recorded as skipped', async () => {
      const job = localJob();
      const gate = gatedProber();
      syncEngine.useRootProber(gate.prober);
      syncEngine.runJob(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));

      expect(syncEngine.runJob(job.id)).toBe('');
      expect(
        repos.runs.findByJobId(job.id).filter((r) => r.status === RunStatus.Skipped),
      ).toHaveLength(1);

      syncEngine.cancelJob(job.id);
      gate.release();
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
    });

    it('refuses a workflow start the same way', async () => {
      const workflow = slowWorkflow('Stopping Workflow');
      const started: string[] = [];
      syncEngine.on('step:started', (e) => started.push(e.stepId));
      const done = workflowFinished(workflow.id);
      await syncEngine.runWorkflow(workflow.id);
      await vi.waitFor(() => expect(started).toEqual(['wait-1']));
      syncEngine.cancelJob(workflow.id);

      await expect(syncEngine.runWorkflow(workflow.id)).rejects.toMatchObject({
        code: JobStateErrorCode.Stopping,
      });
      expect(repos.runs.findByWorkflowId(workflow.id).map((r) => r.status)).toEqual([
        RunStatus.Cancelled,
      ]);
      await done;
    });

    // Review of #47: the Stopping refusal is for the user's click (409). A
    // nightly cron slot that hits a run still finishing after Stop left no
    // trace at all; it is recorded as skipped, as before.
    it('a scheduled start while the run is stopping is recorded as skipped', async () => {
      const job = localJob();
      const gate = gatedProber();
      syncEngine.useRootProber(gate.prober);
      const skipped: unknown[] = [];
      syncEngine.on('job:skipped', (e) => skipped.push(e));
      syncEngine.runJob(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      syncEngine.cancelJob(job.id);

      expect(syncEngine.runJob(job.id, 'schedule')).toBe('');
      expect(skippedRuns(job.id)).toBe(1);
      expect(skipped).toEqual([{ jobId: job.id, reason: 'already-running' }]);

      gate.release();
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
    });

    it('a scheduled Sicherung start while it is stopping is recorded as skipped', async () => {
      const workflow = slowWorkflow('Stopping Workflow');
      const started: string[] = [];
      syncEngine.on('step:started', (e) => started.push(e.stepId));
      const done = workflowFinished(workflow.id);
      await syncEngine.runWorkflow(workflow.id);
      await vi.waitFor(() => expect(started).toEqual(['wait-1']));
      syncEngine.cancelJob(workflow.id);

      await expect(syncEngine.runWorkflow(workflow.id, 'schedule')).resolves.toBe('');
      expect(
        repos.runs
          .findByWorkflowId(workflow.id)
          .map((r) => r.status)
          .sort(),
      ).toEqual([RunStatus.Cancelled, RunStatus.Skipped].sort());
      await done;
    });

    it('a scheduler trigger for a stopping or unknown job never throws out of the listener', async () => {
      const job = localJob();
      const gate = gatedProber();
      syncEngine.useRootProber(gate.prober);
      syncEngine.runJob(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      syncEngine.cancelJob(job.id);
      const scheduler = (
        syncEngine as unknown as { scheduler: { emit(event: string, payload: unknown): boolean } }
      ).scheduler;

      expect(() =>
        scheduler.emit('job:trigger', { jobId: job.id, triggerType: TriggerType.Schedule }),
      ).not.toThrow();
      expect(() =>
        scheduler.emit('job:trigger', { jobId: 'no-such-job', triggerType: TriggerType.Schedule }),
      ).not.toThrow();

      gate.release();
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
    });
  });

  /** What the scheduler does when a schedule or a file change fires. */
  function fireTrigger(jobId: string, triggerType: TriggerType): void {
    const scheduler = (
      syncEngine as unknown as { scheduler: { emit(event: string, payload: unknown): boolean } }
    ).scheduler;
    scheduler.emit('job:trigger', { jobId, triggerType });
  }

  const skippedRuns = (jobId: string): number =>
    repos.runs.findByJobId(jobId).filter((r) => r.status === RunStatus.Skipped).length;

  // ── #83: Pause holds against automatic triggers ─────────────────────────
  //
  // Pause frees the job id. The next file change (the default "automatic"
  // trigger) or schedule tick then started a NEW run, which cancelled the
  // paused one as "Superseded by a new run": on a folder in use, Pause held
  // for one debounce window.
  describe('automatic triggers while a run is paused (#83)', () => {
    function pausedRunOf(jobId: string): string {
      const paused = repos.runs.create({ jobId });
      repos.runs.markAsPaused(
        paused.id,
        JSON.stringify({ __v: 3, sourceRoot: src, destRoot: dst, remainingCount: 1 }),
      );
      return paused.id;
    }

    it.each([TriggerType.FileWatcher, TriggerType.Schedule, TriggerType.SystemStart])(
      'a %s trigger does not start a run over the paused one',
      async (triggerType) => {
        writeFileSync(join(src, 'a.txt'), 'a');
        const job = localJob();
        const pausedId = pausedRunOf(job.id);
        const started: unknown[] = [];
        syncEngine.on('job:started', (e) => started.push(e));

        fireTrigger(job.id, triggerType);
        await tick(30);

        expect(started).toEqual([]);
        expect(repos.runs.findByJobId(job.id)).toHaveLength(1);
        const row = repos.runs.findById(pausedId);
        expect(row?.status).toBe(RunStatus.Paused);
        expect(row?.remainingPlan).not.toBeNull();
        expect(existsSync(join(dst, 'a.txt'))).toBe(false);

        // Resume still has its run — and picks up what changed meanwhile.
        const done = settle(job.id);
        expect(syncEngine.resumeJob(job.id)).toBe(pausedId);
        expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
        expect(existsSync(join(dst, 'a.txt'))).toBe(true);
      },
    );

    it('repeated triggers leave one note on the paused run and no skipped rows', () => {
      const job = localJob();
      const pausedId = pausedRunOf(job.id);
      const skipped: unknown[] = [];
      syncEngine.on('job:skipped', (e) => skipped.push(e));

      for (let i = 0; i < 5; i++) fireTrigger(job.id, TriggerType.FileWatcher);

      expect(skippedRuns(job.id)).toBe(0);
      const notes = repos.logs
        .findByRunId(pausedId, { limit: 50, offset: 0 })
        .filter((l) => l.message.includes('held back'));
      expect(notes).toHaveLength(1);
      expect(notes[0]?.level).toBe(LogLevel.Info);
      // One refresh for the pages, not one per file change.
      expect(skipped).toEqual([{ jobId: job.id, reason: 'paused' }]);
    });

    // Review of #83: a shutdown job is started by the quit, not by the user.
    // It cancelled the paused run as "Superseded" and started a re-plan the
    // deadline usually aborted — after the restart nothing was paused.
    it('a shutdown job does not start over the paused run', async () => {
      const job = localJob();
      repos.jobs.update(job.id, { triggers: [{ type: TriggerType.SystemShutdown }] as never });
      const pausedId = pausedRunOf(job.id);

      await syncEngine.runShutdownJobsWithDeadline(500);

      expect(repos.runs.findById(pausedId)?.status).toBe(RunStatus.Paused);
      expect(repos.runs.findByJobId(job.id)).toHaveLength(1);
    });

    // Review 2026-11-12 #15: a pause the user forgot stopped every scheduled
    // backup for good. It now lifts itself 24 h after it began.
    it('a pause older than 24 h lifts itself: the next automatic start runs the job', async () => {
      writeFileSync(join(src, 'a.txt'), 'a');
      const job = localJob();
      const pausedId = pausedRunOf(job.id);
      app.db
        .prepare('UPDATE runs SET paused_at = ? WHERE id = ?')
        .run(Date.now() - PAUSE_AUTO_LIFT_MS - 1000, pausedId);
      const done = settle(job.id);

      fireTrigger(job.id, TriggerType.Schedule);

      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(existsSync(join(dst, 'a.txt'))).toBe(true);
      const ended = repos.runs.findById(pausedId);
      expect(ended?.status).toBe(RunStatus.Cancelled);
      expect(ended?.errorCode).toBe('RUN_PAUSE_LIFTED');
      expect(ended?.remainingPlan).toBeNull();
    });

    it('a younger pause still holds, and its note says until when', () => {
      const job = localJob();
      const pausedId = pausedRunOf(job.id);
      const until = pauseEndsAt(repos.runs.findById(pausedId)!);
      expect(until).not.toBeNull();

      fireTrigger(job.id, TriggerType.Schedule);

      expect(repos.runs.findById(pausedId)?.status).toBe(RunStatus.Paused);
      const note = repos.logs
        .findByRunId(pausedId, { limit: 50, offset: 0 })
        .find((l) => l.message.includes('held back'));
      expect(note?.message).toContain(new Date(until ?? 0).toISOString());
      // Review 2026-11-12 #135: the UI tells the note in the user's language
      // and local time from its code — not the English UTC sentence.
      expect(note?.code).toBe('RUN_HELD_BACK_PAUSED');
      expect(note?.params).toEqual({ until });
    });

    it('a manual start still supersedes the paused run (SVC-11)', async () => {
      const job = localJob();
      const pausedId = pausedRunOf(job.id);
      const done = settle(job.id);

      expect(syncEngine.runJob(job.id)).not.toBe('');
      await done;

      expect(repos.runs.findById(pausedId)?.status).toBe(RunStatus.Cancelled);
    });
  });

  // ── #9: a file change during a run is not lost ──────────────────────────
  //
  // A watcher trigger that found its job busy was dropped (and written to
  // the history as "Übersprungen"). A file saved after the run had passed it
  // stayed unsynced until some later, unrelated change — for a folder then
  // left alone, indefinitely, behind a green run. Now ONE follow-up run
  // starts after the current one ends well. Never more than one, and never
  // after Stop, Pause, a failed run, a disabled job or a stopped engine.
  describe('a file change while the job is running (#9)', () => {
    /** A run held open at its drive probe. */
    function heldRun(jobId: string): { runId: string; gate: ReturnType<typeof gatedProber> } {
      const gate = gatedProber();
      syncEngine.useRootProber(gate.prober);
      const runId = syncEngine.runJob(jobId);
      return { runId, gate };
    }
    const realRuns = (jobId: string): string[] =>
      repos.runs
        .findByJobId(jobId)
        .filter((r) => r.status !== RunStatus.Skipped)
        .map((r) => r.id);
    const FOLLOW_UP_WAIT_MS = 2_500;

    it('starts exactly one follow-up run after the current one, however many changes came', async () => {
      writeFileSync(join(src, 'a.txt'), 'first');
      const job = localJob();
      const skipped: unknown[] = [];
      syncEngine.on('job:skipped', (e) => skipped.push(e));
      const { runId, gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));

      // Saved during the run — in a real run, after the scan had passed it.
      for (let i = 0; i < 3; i++) fireTrigger(job.id, TriggerType.FileWatcher);
      writeFileSync(join(src, 'late.txt'), 'saved during the run');

      expect(skippedRuns(job.id)).toBe(0);
      expect(skipped).toEqual([]);

      const first = settle(job.id);
      gate.release();
      expect(await first).toEqual({ type: 'finished', status: RunStatus.Success });

      await vi.waitFor(() => expect(realRuns(job.id)).toHaveLength(2), {
        timeout: FOLLOW_UP_WAIT_MS,
      });
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
      const followUp = realRuns(job.id).find((id) => id !== runId);
      expect(repos.runs.findById(followUp ?? '')?.status).toBe(RunStatus.Success);
      expect(existsSync(join(dst, 'late.txt'))).toBe(true);

      // One, not a chain: nothing further starts.
      await tick(1_500);
      expect(realRuns(job.id)).toHaveLength(2);
      expect(skippedRuns(job.id)).toBe(0);
    });

    it('a schedule tick during the run is still recorded as skipped, with no follow-up', async () => {
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));

      fireTrigger(job.id, TriggerType.Schedule);
      expect(skippedRuns(job.id)).toBe(1);

      const first = settle(job.id);
      gate.release();
      await first;
      await tick(1_500);
      expect(realRuns(job.id)).toHaveLength(1);
    });

    it('Stop drops the follow-up', async () => {
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      fireTrigger(job.id, TriggerType.FileWatcher);

      syncEngine.cancelJob(job.id);
      gate.release();
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));

      await tick(1_500);
      expect(realRuns(job.id)).toHaveLength(1);
    });

    it('a change that arrives while the run is stopping is not queued either', async () => {
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      syncEngine.cancelJob(job.id);

      fireTrigger(job.id, TriggerType.FileWatcher);
      gate.release();
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));

      await tick(1_500);
      expect(realRuns(job.id)).toHaveLength(1);
      expect(skippedRuns(job.id)).toBe(0);
    });

    it('Pause drops the follow-up: the paused run holds', async () => {
      for (let i = 0; i < 300; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const job = localJob();
      let queued = false;
      syncEngine.on('job:progress', () => {
        if (queued) return;
        queued = true;
        fireTrigger(job.id, TriggerType.FileWatcher);
      });

      const runId = await runAndPause(job.id);
      expect(queued).toBe(true);

      await tick(1_500);
      expect(realRuns(job.id)).toEqual([runId]);
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Paused);
    });

    it('a run that fails gets no follow-up', async () => {
      rmSync(src, { recursive: true, force: true });
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      fireTrigger(job.id, TriggerType.FileWatcher);

      const first = settle(job.id);
      gate.release();
      expect((await first).type).toBe('error');

      await tick(1_500);
      expect(realRuns(job.id)).toHaveLength(1);
    });

    it('taking the job off the scheduler (disable, delete) drops the follow-up', async () => {
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      fireTrigger(job.id, TriggerType.FileWatcher);

      syncEngine.removeJobFromScheduler(job.id);
      const first = settle(job.id);
      gate.release();
      await first;

      await tick(1_500);
      expect(realRuns(job.id)).toHaveLength(1);
    });

    // Review 2026-11-12 #158: saving an edit re-registers the triggers. The
    // file change the follow-up stands for happened before the new watcher
    // existed — dropping it left the destination stale after a green run.
    it('an edit that keeps the job enabled keeps the follow-up (#158)', async () => {
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      fireTrigger(job.id, TriggerType.FileWatcher);

      // What PATCH does for an edit that leaves the job enabled.
      syncEngine.removeJobFromScheduler(job.id, { keepFollowUp: true });
      syncEngine.addJobToScheduler(job);
      expect(syncEngine.pendingFollowUps()).toBe(1);
      const first = settle(job.id);
      gate.release();
      await first;

      await vi.waitFor(() => expect(realRuns(job.id)).toHaveLength(2), {
        timeout: FOLLOW_UP_WAIT_MS,
      });
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
    });

    // Review of fix run 4: the same edit with the job IDLE and a watcher
    // change still waiting out its debounce. removeJob cleared that timer and
    // the new watcher never sees the change — the destination stayed stale.
    it('an edit while a watcher change waits out its debounce still runs the job', async () => {
      const job = localJob();
      const scheduler = (
        syncEngine as unknown as { scheduler: { hasPendingTrigger(id: string): boolean } }
      ).scheduler;
      vi.spyOn(scheduler, 'hasPendingTrigger').mockImplementation((id) => id === job.id);

      syncEngine.removeJobFromScheduler(job.id, { keepFollowUp: true });
      syncEngine.addJobToScheduler(job);

      await vi.waitFor(() => expect(realRuns(job.id)).toHaveLength(1), {
        timeout: FOLLOW_UP_WAIT_MS,
      });
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
    });

    it('a job disabled before the follow-up is due does not run again', async () => {
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      fireTrigger(job.id, TriggerType.FileWatcher);
      const first = settle(job.id);
      gate.release();
      await first;

      repos.jobs.update(job.id, { enabled: false });

      await tick(1_500);
      expect(realRuns(job.id)).toHaveLength(1);
    });

    it('stop() drops the follow-up and leaves no timer behind', async () => {
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      fireTrigger(job.id, TriggerType.FileWatcher);
      const first = settle(job.id);
      gate.release();
      await first;
      expect(syncEngine.pendingFollowUps()).toBe(1);

      syncEngine.stop();

      expect(syncEngine.pendingFollowUps()).toBe(0);
      await tick(1_500);
      expect(realRuns(job.id)).toHaveLength(1);
    });

    it('the follow-up timer never holds the process open', async () => {
      const job = localJob();
      const { gate } = heldRun(job.id);
      await vi.waitFor(() => expect(gate.calls()).toBe(1));
      fireTrigger(job.id, TriggerType.FileWatcher);
      const unrefs = vi.spyOn(globalThis, 'setTimeout');
      const first = settle(job.id);
      gate.release();
      await first;

      const timers = unrefs.mock.results.map((r) => r.value as NodeJS.Timeout);
      unrefs.mockRestore();
      expect(syncEngine.pendingFollowUps()).toBe(1);
      expect(timers.filter((t) => t.hasRef())).toEqual([]);
      syncEngine.removeJobFromScheduler(job.id);
      expect(syncEngine.pendingFollowUps()).toBe(0);
    });

    describe('for a Sicherung', () => {
      it('starts one follow-up run after the current one and writes no skipped row', async () => {
        const workflow = slowWorkflow('Watched Sicherung');
        const finishedRuns: string[] = [];
        syncEngine.on('workflow:finished', (e) => finishedRuns.push(e.runId));
        const skipped: unknown[] = [];
        syncEngine.on('job:skipped', (e) => skipped.push(e));

        const first = await syncEngine.runWorkflow(workflow.id);
        // Two file changes during the run, each past its debounce.
        syncEngine.triggerWorkflowDebounced(workflow.id, 10);
        await tick(60);
        syncEngine.triggerWorkflowDebounced(workflow.id, 10);
        await tick(60);

        expect(skipped).toEqual([]);
        expect(repos.runs.findByWorkflowId(workflow.id)).toHaveLength(1);

        await vi.waitFor(() => expect(finishedRuns).toHaveLength(2), { timeout: 5_000 });
        const rows = repos.runs.findByWorkflowId(workflow.id);
        expect(rows).toHaveLength(2);
        expect(rows.map((r) => r.status)).toEqual([RunStatus.Success, RunStatus.Success]);
        expect(finishedRuns[0]).toBe(first);

        await tick(1_500);
        expect(repos.runs.findByWorkflowId(workflow.id)).toHaveLength(2);
      });

      it('Stop drops the follow-up', async () => {
        const workflow = slowWorkflow('Stopped Sicherung');
        const started: string[] = [];
        syncEngine.on('step:started', (e) => started.push(e.stepId));
        const done = workflowFinished(workflow.id);
        await syncEngine.runWorkflow(workflow.id);
        await vi.waitFor(() => expect(started).toEqual(['wait-1']));
        syncEngine.triggerWorkflowDebounced(workflow.id, 5);
        await tick(40);

        syncEngine.cancelJob(workflow.id);
        await done;

        await tick(1_500);
        expect(repos.runs.findByWorkflowId(workflow.id)).toHaveLength(1);
        expect(syncEngine.pendingWorkflowTriggers(workflow.id)).toBe(0);
      });

      // Review 2026-11-12 #159: a start that failed left the follow-up wish
      // behind, and the next unrelated green run started an extra one.
      it('a start that fails drops the follow-up asked for during it (#159)', async () => {
        const workflow = slowWorkflow('Failing start');
        repos.settings.set('backup_staging_dir', join(dst, 'work'));
        let fail: (err: Error) => void = () => undefined;
        syncEngine.useRootProber(
          () =>
            new Promise((_, reject) => {
              fail = reject;
            }),
        );

        const started = syncEngine.runWorkflow(workflow.id);
        await vi.waitFor(() => expect(syncEngine.getRunningWorkflows()).toEqual([workflow.id]));
        expect(await syncEngine.runWorkflow(workflow.id, 'watcher')).toBe('');
        expect(syncEngine.pendingFollowUps()).toBe(1);

        fail(new Error('probe failed'));
        await expect(started).rejects.toThrow('probe failed');

        expect(syncEngine.pendingFollowUps()).toBe(0);
        expect(repos.runs.findByWorkflowId(workflow.id).map((r) => r.status)).toEqual([
          RunStatus.Error,
        ]);
      });

      it('an edit that keeps the Sicherung enabled keeps the follow-up (#158)', async () => {
        const workflow = slowWorkflow('Edited Sicherung');
        const finishedRuns: string[] = [];
        syncEngine.on('workflow:finished', (e) => finishedRuns.push(e.runId));
        await syncEngine.runWorkflow(workflow.id);
        syncEngine.triggerWorkflowDebounced(workflow.id, 10);
        await tick(60);

        syncEngine.removeWorkflowFromScheduler(workflow.id, { keepFollowUp: true });
        syncEngine.addWorkflowToScheduler(workflow);

        await vi.waitFor(() => expect(finishedRuns).toHaveLength(2), { timeout: 5_000 });
      });

      it('an armed watcher trigger survives an edit that keeps the Sicherung enabled (#158)', async () => {
        const workflow = slowWorkflow('Edited before the debounce');
        const finishedRuns: string[] = [];
        syncEngine.on('workflow:finished', (e) => finishedRuns.push(e.runId));
        syncEngine.triggerWorkflowDebounced(workflow.id, 200);

        syncEngine.removeWorkflowFromScheduler(workflow.id, { keepFollowUp: true });
        syncEngine.addWorkflowToScheduler(workflow);

        await vi.waitFor(() => expect(finishedRuns).toHaveLength(1), { timeout: 5_000 });
      });

      it('a Sicherung disabled underneath gets no follow-up (#158)', async () => {
        const workflow = slowWorkflow('Disabled underneath');
        const done = workflowFinished(workflow.id);
        await syncEngine.runWorkflow(workflow.id);
        syncEngine.triggerWorkflowDebounced(workflow.id, 10);
        await tick(60);
        repos.workflows.update(workflow.id, { enabled: false });
        await done;

        await tick(1_500);
        expect(repos.runs.findByWorkflowId(workflow.id)).toHaveLength(1);
      });

      it('disabling the Sicherung drops the follow-up (#158)', async () => {
        const workflow = slowWorkflow('Disabled Sicherung');
        const done = workflowFinished(workflow.id);
        await syncEngine.runWorkflow(workflow.id);
        syncEngine.triggerWorkflowDebounced(workflow.id, 10);
        await tick(60);
        repos.workflows.update(workflow.id, { enabled: false });
        syncEngine.removeWorkflowFromScheduler(workflow.id);
        await done;

        await tick(1_500);
        expect(repos.runs.findByWorkflowId(workflow.id)).toHaveLength(1);
      });

      it('a manual duplicate start is still recorded as skipped', async () => {
        const workflow = slowWorkflow('Duplicate Sicherung');
        const done = workflowFinished(workflow.id);
        await syncEngine.runWorkflow(workflow.id);

        expect(await syncEngine.runWorkflow(workflow.id)).toBe('');
        expect(
          repos.runs.findByWorkflowId(workflow.id).filter((r) => r.status === RunStatus.Skipped),
        ).toHaveLength(1);
        await done;
        await tick(1_500);
        expect(
          repos.runs.findByWorkflowId(workflow.id).filter((r) => r.status !== RunStatus.Skipped),
        ).toHaveLength(1);
      });
    });
  });
});
