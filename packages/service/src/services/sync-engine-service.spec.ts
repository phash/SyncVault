// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  chmodSync,
  readdirSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';
import type { SyncEngineService } from './sync-engine-service.js';
import type { Repositories } from '../server.js';
import { LogLevel, RunStatus, type WorkflowStep } from '@syncvault/core';

// A stand-in for the Winston file logger. `getFileLogger()` hands back a fresh
// silent logger whenever `initFileLogger` was never called, so spying on the
// value it returns is useless — the module has to be intercepted instead.
// `importOriginal` keeps `initFileLogger` real so nothing else in the graph
// changes.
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
    // The four levels this service uses are all the mock needs to stand in
    // for; the cast is what lets a 4-method double satisfy `winston.Logger`.
    getFileLogger: () => fileLoggerMock as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

describe('SyncEngineService', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;

  beforeEach(async () => {
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
  });

  afterEach(async () => {
    await app.close();
  });

  describe('getRunningJobs', () => {
    it('should return empty array initially', () => {
      expect(syncEngine.getRunningJobs()).toEqual([]);
    });
  });

  describe('runJob', () => {
    it('should throw for non-existent job', () => {
      expect(() => syncEngine.runJob('non-existent')).toThrow('Job not found');
    });

    it('should create a run record and return run ID', () => {
      const job = repos.jobs.create({
        name: 'Test Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const runId = syncEngine.runJob(job.id);
      expect(runId).toBeDefined();
      expect(typeof runId).toBe('string');

      // Verify run record was created
      const run = repos.runs.findById(runId);
      expect(run).not.toBeNull();
      expect(run?.jobId).toBe(job.id);
    });

    it('should prevent duplicate runs of the same job', () => {
      const job = repos.jobs.create({
        name: 'Test Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      syncEngine.runJob(job.id);
      const result = syncEngine.runJob(job.id);
      expect(result).toBe('');
    });
  });

  describe('cancelJob', () => {
    it('should throw when job is not running', () => {
      expect(() => syncEngine.cancelJob('non-existent')).toThrow('not running');
    });

    it('should cancel a running job', () => {
      const job = repos.jobs.create({
        name: 'Test Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const runId = syncEngine.runJob(job.id);
      syncEngine.cancelJob(job.id);

      // Verify the run was marked as cancelled
      const run = repos.runs.findById(runId);
      expect(run?.status).toBe('cancelled');
    });
  });

  describe('addJobToScheduler / removeJobFromScheduler', () => {
    it('should not throw when adding a job without triggers', () => {
      const job = repos.jobs.create({
        name: 'Scheduler Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      expect(() => syncEngine.addJobToScheduler(job)).not.toThrow();
    });

    it('should not throw when removing a non-existent job', () => {
      expect(() => syncEngine.removeJobFromScheduler('ghost-id')).not.toThrow();
    });

    it('should add then remove a job from the scheduler', () => {
      const job = repos.jobs.create({
        name: 'Add/Remove Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      expect(() => syncEngine.addJobToScheduler(job)).not.toThrow();
      expect(() => syncEngine.removeJobFromScheduler(job.id)).not.toThrow();
    });
  });

  describe('executeSync (async completion)', () => {
    let srcDir: string;
    let dstDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'sv-src-'));
      dstDir = mkdtempSync(join(tmpdir(), 'sv-dst-'));
    });

    afterEach(() => {
      try {
        rmdirSync(srcDir);
      } catch {
        /* ignore */
      }
      try {
        rmdirSync(dstDir);
      } catch {
        /* ignore */
      }
    });

    it('should emit job:finished with Success status for an empty source', async () => {
      const job = repos.jobs.create({
        name: 'Empty Sync',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const finished = new Promise<{ status: string }>((resolve) => {
        syncEngine.once('job:finished', (event) => resolve(event as { status: string }));
      });

      const runId = syncEngine.runJob(job.id);
      const event = await finished;

      expect(event.status).toBe('success');

      // Run should be marked as finished in the DB
      const run = repos.runs.findById(runId);
      expect(run?.status).toBe('success');
    });

    it('should emit job:error when source directory does not exist', async () => {
      const job = repos.jobs.create({
        name: 'Bad Path Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/nonexistent/source/dir' },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const result = await new Promise<{
        type: 'error' | 'finished';
        status?: string;
        error?: string;
      }>((resolve) => {
        syncEngine.once('job:error', (event) =>
          resolve({ type: 'error', error: (event as { error: string }).error }),
        );
        syncEngine.once('job:finished', (event) =>
          resolve({ type: 'finished', status: (event as { status: string }).status }),
        );
        syncEngine.runJob(job.id);
      });

      // Either an error or a warning/success (depending on FileScanner behavior)
      expect(['error', 'finished']).toContain(result.type);
    });

    it('should reject run with Error status when paths violate the allowlist (SEC-C2)', async () => {
      // Configure a restrictive allowlist — only C:\Users\test is permitted
      repos.settings.set('file_path_allowed_roots', JSON.stringify(['C:\\Users\\test']));

      const job = repos.jobs.create({
        name: 'Blocked Path Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: 'C:\\Users\\other\\evil' },
        destination: { type: 'local', path: 'C:\\Users\\other\\evil\\dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const result = await new Promise<{ type: string; error?: string; status?: string }>(
        (resolve) => {
          syncEngine.once('job:error', (event) =>
            resolve({ type: 'error', error: (event as { error: string }).error }),
          );
          syncEngine.once('job:finished', (event) =>
            resolve({ type: 'finished', status: (event as { status: string }).status }),
          );
          syncEngine.runJob(job.id);
        },
      );

      // The run must end with error status (either via job:error event or job:finished with Error)
      if (result.type === 'error') {
        expect(result.error).toBeDefined();
        // error message comes from PathNotAllowedError — just ensure it fired
      } else {
        // Alternatively the run is marked finished with Error status in the DB
        const runs = repos.runs.findByJobId(job.id);
        const run = runs[0];
        expect(run?.status).toBe(RunStatus.Error);
      }
    });

    it('should log warning for non-local source jobs without aborting', async () => {
      const job = repos.jobs.create({
        name: 'Non-Local Job',
        description: '',
        type: 'backup' as never,
        // Empty path triggers the non-local warning path
        source: { type: 'local', path: '' },
        destination: { type: 'local', path: '' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const result = await new Promise<{ type: string }>((resolve) => {
        syncEngine.once('job:error', () => resolve({ type: 'error' }));
        syncEngine.once('job:finished', () => resolve({ type: 'finished' }));
        syncEngine.runJob(job.id);
      });

      expect(['error', 'finished']).toContain(result.type);
    });

    it('creates a missing destination and copies the source (missing dest = empty)', async () => {
      // Regression for the production "Root path does not exist: <dest>"
      // failure (W:\entwickelte bilder never created). The first run of a
      // backup legitimately has no destination folder yet — a missing
      // DESTINATION must be treated as an empty tree (copy everything),
      // not as a hard error.
      writeFileSync(join(srcDir, 'photo.jpg'), 'image-bytes');
      const missingDest = join(dstDir, 'created-by-sync');
      expect(existsSync(missingDest)).toBe(false);

      const job = repos.jobs.create({
        name: 'Backup to missing dest',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: missingDest },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const settled = new Promise<{ type: 'finished' | 'error'; status?: string; error?: string }>(
        (resolve) => {
          syncEngine.once('job:finished', (event) =>
            resolve({ type: 'finished', status: (event as { status: string }).status }),
          );
          syncEngine.once('job:error', (event) =>
            resolve({ type: 'error', error: (event as { error: string }).error }),
          );
        },
      );

      const runId = syncEngine.runJob(job.id);
      const outcome = await settled;

      expect(outcome.type).toBe('finished');
      expect(outcome.status).toBe('success');
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Success);

      // The destination was created and the source file copied to disk.
      expect(existsSync(join(missingDest, 'photo.jpg'))).toBe(true);
      expect(readFileSync(join(missingDest, 'photo.jpg'), 'utf-8')).toBe('image-bytes');
    });

    it('still fails with Error when the SOURCE directory is missing (asymmetry guard)', async () => {
      // Counterpart to the missing-destination case above: a missing SOURCE
      // must still produce an Error run — you cannot back up from nothing.
      // Guards the intentional asymmetry between source (strict scan) and
      // destination (lenient, missing = empty) root handling.
      const missingSource = join(srcDir, 'does-not-exist');

      const job = repos.jobs.create({
        name: 'Backup from missing source',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: missingSource },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      const settled = new Promise<void>((resolve) => {
        syncEngine.once('job:error', () => resolve());
        syncEngine.once('job:finished', () => resolve());
      });

      const runId = syncEngine.runJob(job.id);
      await settled;

      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Error);
    });
  });

  describe('stop with running jobs', () => {
    let srcDir: string;
    let dstDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'sv-src-'));
      dstDir = mkdtempSync(join(tmpdir(), 'sv-dst-'));
    });

    afterEach(() => {
      try {
        rmdirSync(srcDir);
      } catch {
        /* ignore */
      }
      try {
        rmdirSync(dstDir);
      } catch {
        /* ignore */
      }
    });

    it('should cancel all running jobs when stop is called', () => {
      const job = repos.jobs.create({
        name: 'Long Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      syncEngine.runJob(job.id);
      expect(syncEngine.getRunningJobs()).toContain(job.id);

      // stop() cancels all running jobs
      syncEngine.stop();

      expect(syncEngine.getRunningJobs()).toHaveLength(0);
    });
  });

  describe('runWorkflow', () => {
    it('should throw for non-existent workflow', async () => {
      await expect(syncEngine.runWorkflow('no-such-workflow')).rejects.toThrow(
        'Workflow not found',
      );
    });

    it('should return a run ID string for an existing workflow', async () => {
      const workflow = repos.workflows.create({
        name: 'Pack Workflow',
        description: '',
        steps: [
          { id: 's1', type: 'source', config: { path: '/tmp' }, retryCount: 0, retryDelayMs: 0 },
        ],
        edges: [],
        triggers: [],
        enabled: true,
      });

      const runId = await syncEngine.runWorkflow(workflow.id);
      // 0.10.4: the run id is the id of the workflow's row in `runs`.
      expect(repos.runs.findById(runId)).toMatchObject({ kind: 'workflow', jobId: workflow.id });
    });

    // ── CRITICAL 3: workflow runs were never registered in `runningJobs` ────
    //
    // `runWorkflow` checked `this.runningJobs.has(workflowId)` but never set
    // it, so the dedup guard was dead code for every workflow. Consequences,
    // all confirmed: two concurrent runs of one Sicherung resolved the same
    // artifact name and the second one's `fsp.rm` of `<target>.tmp` wiped the
    // first one's half-written archive; the Stop button threw
    // `JobStateError('is not running')`; and shutdown left the run alive.

    /** Two chained `wait` steps — long enough to observe, short enough to run. */
    function slowWorkflow(name: string) {
      const waitStep = (id: string): WorkflowStep => ({
        id,
        type: 'wait',
        // 0.004 min = 240 ms.
        config: { waitMinutes: 0.004 },
        retryCount: 0,
        retryDelayMs: 0,
      });
      return repos.workflows.create({
        name,
        description: '',
        steps: [waitStep('wait-1'), waitStep('wait-2')],
        edges: [{ id: 'e1', from: 'wait-1', to: 'wait-2', condition: 'always' }],
        triggers: [],
        enabled: true,
      });
    }

    it('registers a running workflow, skips a concurrent trigger, and cancels it', async () => {
      const workflow = slowWorkflow('Registered Workflow');
      const skipped: unknown[] = [];
      const started: string[] = [];
      syncEngine.on('job:skipped', (e) => skipped.push(e));
      syncEngine.on('step:started', (e) => started.push(e.stepId));
      const finished = new Promise<void>((resolve) => {
        syncEngine.once('run:summary', () => resolve());
      });

      await syncEngine.runWorkflow(workflow.id);
      // The entry the dedup guard, `cancelJob` and `stop()` all read.
      expect(syncEngine.getRunningWorkflows()).toContain(workflow.id);
      // …and NOT among the job-shaped ids, which are counted against the
      // `jobs` table by `/mobile/status`.
      expect(syncEngine.getRunningJobs()).toEqual([]);

      // A cron tick or file-watcher trigger arriving mid-run is refused.
      const second = await syncEngine.runWorkflow(workflow.id);
      expect(second).toBe('');
      expect(skipped).toEqual([{ jobId: workflow.id, reason: 'already-running' }]);
      // Review 2026-11-12 #53: the skipped row carries a code beside its
      // German text, so the history can say it in any language.
      expect(
        repos.runs.findByWorkflowId(workflow.id).find((r) => r.status === RunStatus.Skipped)
          ?.errorCode,
      ).toBe('RUN_ALREADY_RUNNING');

      // The executor asks the drives before its first step (review
      // 2026-11-12 #0), so the step starts a moment after `runWorkflow`
      // returns. Cancel once it is really running.
      await vi.waitFor(() => expect(started).toEqual(['wait-1']));

      // The Stop button. This threw before.
      expect(() => syncEngine.cancelJob(workflow.id)).not.toThrow();

      await finished;
      // The abort actually reached the executor: the second step never ran.
      expect(started).toEqual(['wait-1']);
      // `run:summary` is emitted from INSIDE `execute()`, so the deregistering
      // `finally` has not run yet at this point — one turn of the event loop
      // separates them.
      await new Promise((resolve) => setTimeout(resolve, 0));
      // …and the id is free again for the next scheduled run.
      expect(syncEngine.getRunningWorkflows()).not.toContain(workflow.id);
    });

    it('aborts a running workflow on stop() so shutdown does not leave it writing', async () => {
      const workflow = slowWorkflow('Shutdown Workflow');
      const started: string[] = [];
      syncEngine.on('step:started', (e) => started.push(e.stepId));
      const finished = new Promise<void>((resolve) => {
        syncEngine.once('run:summary', () => resolve());
      });

      await syncEngine.runWorkflow(workflow.id);
      expect(syncEngine.getRunningWorkflows()).toContain(workflow.id);
      // The first step starts once the drives have answered (see above).
      await vi.waitFor(() => expect(started).toEqual(['wait-1']));

      // The Electron `before-quit` path.
      syncEngine.stop();

      await finished;
      expect(started).toEqual(['wait-1']);
    });

    // ── W2-4: a shut-down run must not deregister the restarted one ────────
    //
    // `stop()` clears the whole map while the previous run's deregistering
    // `.finally` is still pending. A same-id restart before it settles then
    // had the STALE `.finally` delete the FRESH entry — leaving a live
    // Sicherung unregistered again, with no dedup, no cancel and no shutdown
    // abort, which is the whole failure CRITICAL 3 was about.
    it('does not let a shut-down run deregister the restarted one', async () => {
      const workflow = slowWorkflow('Restart Workflow');
      const summaries: string[] = [];
      syncEngine.on('run:summary', (e) => summaries.push(e.runId));

      await syncEngine.runWorkflow(workflow.id);
      // Electron `before-quit`: the map is cleared, but the run is still
      // finishing its current step and its `.finally` has not fired yet.
      syncEngine.stop();
      // ...and the relaunch starts the engine again (a stopped engine refuses
      // new runs — SVC-16).
      syncEngine.start();

      const second = await syncEngine.runWorkflow(workflow.id);
      expect(repos.runs.findById(second)?.kind).toBe('workflow');

      // Past the point where the FIRST run's `.finally` fires (it observes the
      // abort only after its current `wait` step ends) and before the second
      // run's own two steps are done.
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(syncEngine.getRunningWorkflows()).toContain(workflow.id);

      syncEngine.cancelJob(workflow.id);
      await vi.waitFor(() => expect(summaries).toHaveLength(2));
    });

    // ── W2-1: the registration must not leak on a synchronous throw ─────────
    //
    // `runWorkflow` registers the id and THEN does a better-sqlite3 read
    // (`settings.get('file_path_allowed_roots')`), resolves the allowlist and
    // constructs the executor — all synchronous, all able to throw. On any of
    // them the id stayed in `runningJobs` forever, so every later cron tick
    // hit the dedup guard, logged `job:skipped`, and that Sicherung never ran
    // again until the service was restarted.
    it('frees the workflow id when the run cannot even be started', async () => {
      const workflow = slowWorkflow('Locked DB Workflow');
      const skipped: unknown[] = [];
      syncEngine.on('job:skipped', (e) => skipped.push(e));

      // What SQLITE_BUSY / a closed or corrupt DB looks like from here.
      const settingsGet = vi.spyOn(repos.settings, 'get').mockImplementation(() => {
        throw new Error('database is locked');
      });

      await expect(syncEngine.runWorkflow(workflow.id)).rejects.toThrow('database is locked');
      expect(syncEngine.getRunningWorkflows()).not.toContain(workflow.id);
      // ...and the row it had already written is closed with the reason, not
      // left `running` until the next start's sweep (0.10.4).
      expect(repos.runs.findByWorkflowId(workflow.id)).toMatchObject([
        { status: RunStatus.Error, errorMessage: 'database is locked' },
      ]);

      settingsGet.mockRestore();

      // The point of the fix: tonight's failure must not disable tomorrow's
      // run. A leaked entry would make this a silent `job:skipped` with an
      // empty run id instead.
      const finished = new Promise<void>((resolve) => {
        syncEngine.once('run:summary', () => resolve());
      });
      const runId = await syncEngine.runWorkflow(workflow.id);
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Running);
      expect(skipped).toEqual([]);

      syncEngine.cancelJob(workflow.id);
      await finished;
    });
  });

  describe('start/stop', () => {
    it('should emit service:status on start', () => {
      const events: unknown[] = [];
      syncEngine.on('service:status', (status) => events.push(status));

      syncEngine.start();

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ running: true, activeJobs: [] });
    });

    it('should emit service:status on stop', () => {
      const events: unknown[] = [];
      syncEngine.on('service:status', (status) => events.push(status));

      syncEngine.start();
      syncEngine.stop();

      expect(events).toHaveLength(2);
      expect(events[1]).toEqual({ running: false, activeJobs: [] });
    });
  });

  // ---------------------------------------------------------------------------
  // Regression tests — CODE-H1 and CODE-H4
  // ---------------------------------------------------------------------------

  describe('resumeJob regression — CODE-H1', () => {
    it('resumes the paused run even when a skipped run was inserted afterwards', async () => {
      const job = repos.jobs.create({
        name: 'Pause-Resume Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      // Directly create a paused run with an empty remaining plan in the DB
      const pausedRun = repos.runs.create({ jobId: job.id });
      const remainingPlan = JSON.stringify({
        toCopy: [],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      });
      repos.runs.markAsPaused(pausedRun.id, remainingPlan);

      // Simulate #55: a cron trigger fires while job is paused → inserts a skipped run
      const skippedRun = repos.runs.createSkipped({ jobId: job.id }, 'Job läuft bereits');

      // Deterministically patch started_at so the skipped run is definitively more-recent
      // than the paused run. Without this, both runs share Date.now() to the same ms and
      // the ORDER BY tie-break is implementation-defined (flaky under fast execution).
      const db = (repos.runs as unknown as { db: Database.Database }).db;
      db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(1000, pausedRun.id);
      db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(2000, skippedRun.id);

      // Confirm the bug scenario: findByJobId(limit:1) now returns the skipped run first
      const latestRuns = repos.runs.findByJobId(job.id, { limit: 1 });
      expect(latestRuns[0]?.status).toBe(RunStatus.Skipped);

      // Await the run's end so the background executor completes before
      // afterEach teardown. Since SVC-11 a resume re-plans against the real
      // trees; `/tmp/src` does not exist here, so that pass ends in job:error
      // — the assertion of this test is only that resumeJob found the run.
      const finished = new Promise<void>((resolve) => {
        syncEngine.once('job:finished', () => resolve());
        syncEngine.once('job:error', () => resolve());
      });

      // resumeJob should NOT throw — it must find the paused run via status filter
      // (old code: findByJobId(limit:1).find(Paused) fails when skipped run is most-recent)
      expect(() => syncEngine.resumeJob(job.id)).not.toThrow();

      await finished;
    });

    it('throws when no paused run exists for the job', () => {
      const job = repos.jobs.create({
        name: 'No-Pause Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '/tmp/dst' },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      // Only a skipped run — no paused run
      repos.runs.createSkipped({ jobId: job.id }, 'nothing running');

      expect(() => syncEngine.resumeJob(job.id)).toThrow('No paused run found');
    });
  });

  describe('executeSyncResume cumulative counts regression — CODE-H4', () => {
    let srcDir: string;
    let dstDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'sv-resume-src-'));
      dstDir = mkdtempSync(join(tmpdir(), 'sv-resume-dst-'));
    });

    afterEach(() => {
      try {
        rmSync(srcDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      try {
        rmSync(dstDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });

    it('emits job:finished with cumulative filesCopied after resume (CODE-H4)', async () => {
      // Create 2 source files
      writeFileSync(join(srcDir, 'a.txt'), 'hello');
      writeFileSync(join(srcDir, 'b.txt'), 'world');

      const job = repos.jobs.create({
        name: 'Cumulative Counts Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      // Manually create a paused run that already copied 2 files
      const pausedRun = repos.runs.create({ jobId: job.id });
      repos.runs.updateStats(pausedRun.id, { filesCopied: 2, bytesTotal: 10 });
      // The remaining plan has 2 more files to copy (the actual src files)
      const remainingPlan = JSON.stringify({
        toCopy: [
          { type: 'copy', fileInfo: { relativePath: 'a.txt', size: 5, mtime: 0 } },
          { type: 'copy', fileInfo: { relativePath: 'b.txt', size: 5, mtime: 0 } },
        ],
        toDelete: [],
        toSkip: [],
        conflicts: [],
      });
      repos.runs.markAsPaused(pausedRun.id, remainingPlan);

      // Capture job:finished events
      const finishedEvents: Array<{
        jobId: string;
        runId: string;
        status: RunStatus;
        result?: { filesCopied: number; bytesTotal: number };
      }> = [];
      syncEngine.on('job:finished', (event) => {
        finishedEvents.push(event);
      });

      // Resume the job
      syncEngine.resumeJob(job.id);

      // Wait for job:finished
      await new Promise<void>((resolve) => {
        const checkInterval = setInterval(() => {
          if (finishedEvents.length > 0) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 10);
        // Timeout safety
        setTimeout(() => {
          clearInterval(checkInterval);
          resolve();
        }, 5000);
      });

      expect(finishedEvents).toHaveLength(1);
      const evt = finishedEvents[0]!;
      expect(evt.jobId).toBe(job.id);

      // CODE-H4 fix: result.filesCopied should be cumulative (prev 2 + resumed 2 = 4)
      // Before fix: result.filesCopied would be 2 (only the resumed portion)
      expect(evt.result?.filesCopied).toBe(4);
      // bytesTotal should also be cumulative (prev 10 + resumed 10 = 20)
      expect(evt.result?.bytesTotal).toBe(20);
    });
  });

  // ---------------------------------------------------------------------------
  // SystemShutdown trigger (v0.2.3 feature)
  // ---------------------------------------------------------------------------

  describe('runShutdownJobsWithDeadline', () => {
    let srcDir: string;
    let dstDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'sv-shutdown-src-'));
      dstDir = mkdtempSync(join(tmpdir(), 'sv-shutdown-dst-'));
    });

    afterEach(() => {
      try {
        rmSync(srcDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      try {
        rmSync(dstDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    });

    it('returns immediately when no jobs have a SystemShutdown trigger', async () => {
      const startedAt = Date.now();
      await syncEngine.runShutdownJobsWithDeadline(5_000);
      // Should be almost instant (< 100 ms) since there's nothing to do.
      expect(Date.now() - startedAt).toBeLessThan(500);
    });

    it('runs one job with SystemShutdown trigger and drains within deadline', async () => {
      writeFileSync(join(srcDir, 'a.txt'), 'shutdown-test');

      const job = repos.jobs.create({
        name: 'Shutdown Backup',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [{ type: 'system-shutdown' }] as never,
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      await syncEngine.runShutdownJobsWithDeadline(5_000);

      // After runShutdownJobsWithDeadline resolves, the destination file
      // must exist — otherwise the shutdown sync didn't actually run.
      const destFile = join(dstDir, 'a.txt');
      const { existsSync, readFileSync } = await import('node:fs');
      expect(existsSync(destFile)).toBe(true);
      expect(readFileSync(destFile, 'utf-8')).toBe('shutdown-test');

      // No job is still in runningJobs — deadline drain complete
      expect(syncEngine.getRunningJobs()).toHaveLength(0);
      // The run was recorded in the DB
      const runs = repos.runs.findByJobId(job.id);
      expect(runs.length).toBeGreaterThan(0);
    });

    it('does NOT run jobs that are disabled even if they have a SystemShutdown trigger', async () => {
      writeFileSync(join(srcDir, 'b.txt'), 'disabled');

      repos.jobs.create({
        name: 'Disabled Shutdown Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [{ type: 'system-shutdown' }] as never,
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: false,
      });

      await syncEngine.runShutdownJobsWithDeadline(5_000);

      // Destination file must NOT exist
      const { existsSync } = await import('node:fs');
      expect(existsSync(join(dstDir, 'b.txt'))).toBe(false);
    });

    it('skips jobs whose triggers do not include SystemShutdown', async () => {
      writeFileSync(join(srcDir, 'c.txt'), 'manual-only');

      repos.jobs.create({
        name: 'Manual Only Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [{ type: 'manual' }] as never,
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });

      await syncEngine.runShutdownJobsWithDeadline(5_000);

      const { existsSync } = await import('node:fs');
      expect(existsSync(join(dstDir, 'c.txt'))).toBe(false);
    });
  });
  // ── Workflow step:log persistence (audit finding 4) ───────────────────────
  //
  // `step:log` is otherwise live-only. A scheduled overnight workflow has no
  // WebSocket client attached, so without this the warnings that justify the
  // Sicherung step types' "warn instead of fail" behaviour leave no trace at
  // all. The level gate is the load-bearing part: `info` must NOT be
  // persisted, or the per-file skip line floods the day's log file.
  describe('workflow step:log persistence', () => {
    let emptySrc: string;
    let backupDest: string;

    beforeEach(() => {
      fileLoggerMock.info.mockClear();
      fileLoggerMock.warn.mockClear();
      fileLoggerMock.error.mockClear();
      emptySrc = mkdtempSync(join(tmpdir(), 'syncvault-steplog-src-'));
      backupDest = mkdtempSync(join(tmpdir(), 'syncvault-steplog-dest-'));
    });

    afterEach(() => {
      rmSync(emptySrc, { recursive: true, force: true });
      rmSync(backupDest, { recursive: true, force: true });
    });

    it('persists warn and error step logs with context, and never info', async () => {
      const workflow = repos.workflows.create({
        name: 'Step Log Workflow',
        description: '',
        steps: [
          // Emits an `info` step log ("Scanning source directory: …").
          {
            id: 'source-1',
            type: 'source',
            config: { path: emptySrc },
            retryCount: 0,
            retryDelayMs: 0,
          },
          // Empty source → the decision (b) `warn`.
          {
            id: 'backup-1',
            type: 'backup',
            config: { destDir: backupDest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false },
            retryCount: 0,
            retryDelayMs: 0,
          },
          // A legacy type the schema no longer accepts, written straight to
          // the repository — the executor's default branch emits an `error`.
          {
            id: 'legacy-1',
            type: 'encrypt',
            config: {},
            retryCount: 0,
            retryDelayMs: 0,
          } as never,
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
        triggers: [],
        enabled: true,
      });

      const finished = new Promise<void>((resolve) => {
        syncEngine.once('run:summary', () => resolve());
      });
      const runId = await syncEngine.runWorkflow(workflow.id);
      await finished;

      const warnCall = fileLoggerMock.warn.mock.calls.find(([message]) =>
        String(message).includes('Found no files to back up'),
      );
      expect(warnCall).toBeDefined();
      expect(warnCall?.[1]).toEqual({ workflowId: workflow.id, runId, stepId: 'backup-1' });

      const errorCall = fileLoggerMock.error.mock.calls.find(([message]) =>
        String(message).includes('Unknown step type'),
      );
      expect(errorCall).toBeDefined();
      expect(errorCall?.[1]).toEqual({ workflowId: workflow.id, runId, stepId: 'legacy-1' });

      // The level gate. Asserted across EVERY persistence level, not just
      // `info`: the handler routes anything that passes the gate to `warn` or
      // `error`, so checking only `fileLoggerMock.info` would still pass with
      // the gate widened to let `info` events through — which is exactly the
      // regression this assertion exists to catch.
      const persisted = [
        ...fileLoggerMock.info.mock.calls,
        ...fileLoggerMock.warn.mock.calls,
        ...fileLoggerMock.error.mock.calls,
      ];
      expect(
        persisted.some(([message]) => String(message).includes('Scanning source directory')),
      ).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // 0.10.4 §A.3 — a Sicherung run is a row in `runs`, with a log and an end
  // ---------------------------------------------------------------------------
  // Before 0.10.4 a workflow run left nothing in `runs` / `logs`: a Sicherung
  // that failed every night for weeks was visible nowhere — the field report
  // behind this release. Every case reads the ROW, and the success case
  // compares its numbers with the archive on disk.
  describe('workflow runs in the run history (0.10.4)', () => {
    let src: string;
    let dest: string;

    beforeEach(() => {
      src = mkdtempSync(join(tmpdir(), 'sv-wfrun-src-'));
      dest = mkdtempSync(join(tmpdir(), 'sv-wfrun-dest-'));
      writeFileSync(join(src, 'a.txt'), 'alpha');
      writeFileSync(join(src, 'b.txt'), 'beta');
    });

    afterEach(() => {
      rmSync(src, { recursive: true, force: true });
      rmSync(dest, { recursive: true, force: true });
    });

    function backupWorkflow(name: string, destDir = dest, sourcePath = src) {
      return repos.workflows.create({
        name,
        description: '',
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: sourcePath },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'backup-1',
            type: 'backup',
            config: {
              destDir,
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

    function slowWorkflow(name: string) {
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

    function finished(workflowId: string): Promise<{ runId: string; status: RunStatus }> {
      return new Promise((resolve) => {
        const onFinished = (e: { workflowId: string; runId: string; status: RunStatus }): void => {
          if (e.workflowId !== workflowId) return;
          syncEngine.off('workflow:finished', onFinished);
          resolve({ runId: e.runId, status: e.status });
        };
        syncEngine.on('workflow:finished', onFinished);
      });
    }

    it('records a Sicherung that found nothing to back up as a Warning (review 2026-11-12 #65)', async () => {
      const emptySrc = mkdtempSync(join(tmpdir(), 'sv-wfrun-empty-'));
      try {
        const workflow = backupWorkflow('Leer', dest, emptySrc);
        const done = finished(workflow.id);
        const runId = await syncEngine.runWorkflow(workflow.id);

        expect(await done).toEqual({ runId, status: RunStatus.Warning });
        expect(readdirSync(dest)).toEqual([]);
        const row = repos.runs.findById(runId);
        expect(row?.status).toBe(RunStatus.Warning);
        expect(row?.errorMessage ?? '').toContain('Found no files to back up');
        expect(repos.backupArtifacts.listByWorkflow(workflow.id)).toEqual([]);
      } finally {
        rmSync(emptySrc, { recursive: true, force: true });
      }
    });

    it("records a successful Sicherung with the archive's real numbers", async () => {
      const workflow = backupWorkflow('Fotos');
      const done = finished(workflow.id);
      const runId = await syncEngine.runWorkflow(workflow.id);
      expect(repos.runs.findById(runId)).toMatchObject({
        kind: 'workflow',
        jobId: workflow.id,
        status: RunStatus.Running,
      });

      expect(await done).toEqual({ runId, status: RunStatus.Success });

      const archives = readdirSync(dest);
      expect(archives).toHaveLength(1);
      const size = statSync(join(dest, archives[0] ?? '')).size;
      const row = repos.runs.findById(runId);
      expect(row).toMatchObject({
        status: RunStatus.Success,
        filesScanned: 2,
        filesCopied: 2,
        bytesTotal: size,
        errorMessage: null,
      });
      expect(row?.finishedAt).not.toBeNull();
      // The ledger row and the history name the same run.
      expect(repos.backupArtifacts.listByWorkflow(workflow.id)[0]?.runId).toBe(runId);

      const messages = repos.logs
        .findByRunId(runId, { limit: 200, offset: 0 })
        .map((l) => l.message);
      expect(messages).toContain('Starting workflow "Fotos"');
      expect(messages).toContain('Step 1/2 started: source');
      expect(messages).toContain('Step 2/2 started: backup (zip)');
      expect(messages.some((m) => m.startsWith('Step 2/2 finished: backup (zip)'))).toBe(true);
      expect(messages.some((m) => m.startsWith('Created backup:'))).toBe(true);

      // #58: the step and end lines are stored with a code and their values,
      // so the run log can tell them in the user's language.
      const coded = repos.logs
        .findByRunId(runId, { limit: 200, offset: 0 })
        .filter((l) => l.code === 'WF_STEP_STARTED' || l.code === 'WF_RUN_FINISHED');
      expect(coded.map((l) => l.params)).toEqual([
        { position: 1, total: 2, type: 'source' },
        { position: 2, total: 2, type: 'backup', packed: true, format: 'zip' },
        { status: 'success', filesScanned: 2, filesCopied: 2, bytes: size },
      ]);
    });

    it('stores the source bytes the Sicherung packed as throughputBytes', async () => {
      writeFileSync(join(src, 'a.txt'), 'x'.repeat(1000));
      writeFileSync(join(src, 'b.txt'), 'y'.repeat(2000));
      const workflow = backupWorkflow('Bytes');
      const done = finished(workflow.id);
      const runId = await syncEngine.runWorkflow(workflow.id);
      await done;
      expect(repos.runs.findById(runId)?.throughputBytes).toBe(3000);
    });

    it('records a failed Sicherung as Error, naming the first cause', async () => {
      const workflow = backupWorkflow('Fehlt', dest, join(src, 'unplugged'));
      const done = finished(workflow.id);
      const runId = await syncEngine.runWorkflow(workflow.id);
      expect(await done).toEqual({ runId, status: RunStatus.Error });

      const row = repos.runs.findById(runId);
      // The ROOT cause — the missing source — not the backup step's refusal
      // that followed from it.
      expect(row?.errorMessage).toMatch(/Source folder is not available/);
      const errors = repos.logs
        .findByRunId(runId, { limit: 200, offset: 0 })
        .filter((l) => l.level === LogLevel.Error);
      expect(errors.some((l) => l.message.startsWith('Step 1/2 failed: source'))).toBe(true);
      expect(readdirSync(dest)).toEqual([]);
    });

    it('records a failure that only step:completed carries (a plain errno error)', async () => {
      // A FILE where the destination's parent folder should be: `mkdir`
      // fails with ENOTDIR — no SyncVaultError, so no `step:log` line.
      const blocker = join(dest, 'blocker');
      writeFileSync(blocker, 'not a folder');
      const workflow = backupWorkflow('Blockiert', join(blocker, 'archive'));
      const done = finished(workflow.id);
      const runId = await syncEngine.runWorkflow(workflow.id);
      expect((await done).status).toBe(RunStatus.Error);

      expect(repos.runs.findById(runId)?.errorMessage).toContain('blocker');
      const logs = repos.logs.findByRunId(runId, { limit: 200, offset: 0 });
      expect(
        logs.some(
          (l) =>
            l.level === LogLevel.Error &&
            l.message.startsWith('Step 2/2 failed: backup (zip)') &&
            l.message.includes('blocker'),
        ),
      ).toBe(true);
      expect(readFileSync(blocker, 'utf8')).toBe('not a folder');
    });

    it('records a partial Sicherung as Warning with its first warning (CORE-19)', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      mkdirSync(join(src, 'locked'));
      writeFileSync(join(src, 'locked', 'secret.txt'), 'x');
      chmodSync(join(src, 'locked'), 0o000);
      try {
        const workflow = backupWorkflow('Teilweise');
        const done = finished(workflow.id);
        const runId = await syncEngine.runWorkflow(workflow.id);
        expect((await done).status).toBe(RunStatus.Warning);
        expect(repos.runs.findById(runId)?.errorMessage).toMatch(/could not be read/);
      } finally {
        chmodSync(join(src, 'locked'), 0o700);
      }
    });

    it('closes a cancelled run at once, and sends no job:* event for it', async () => {
      const workflow = slowWorkflow('Abbruch');
      const jobEvents: string[] = [];
      syncEngine.on('job:finished', () => jobEvents.push('job:finished'));
      syncEngine.on('job:error', () => jobEvents.push('job:error'));
      const done = finished(workflow.id);
      const runId = await syncEngine.runWorkflow(workflow.id);

      syncEngine.cancelJob(workflow.id);
      // Final now — the Verlauf does not wait for the step to notice.
      expect(repos.runs.findById(runId)).toMatchObject({
        status: RunStatus.Cancelled,
        errorMessage: 'Cancelled by user',
        // Review 2026-11-12 #53: the code the history translates.
        errorCode: 'RUN_CANCELLED',
      });

      expect(await done).toEqual({ runId, status: RunStatus.Cancelled });
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
      expect(jobEvents).toEqual([]);
    });

    it('closes a running Sicherung on stop()', async () => {
      const workflow = slowWorkflow('Stop');
      const done = finished(workflow.id);
      const runId = await syncEngine.runWorkflow(workflow.id);

      syncEngine.stop();

      expect(repos.runs.findById(runId)).toMatchObject({
        status: RunStatus.Cancelled,
        errorMessage: 'Service stopped',
      });
      await done;
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
    });

    it('records a duplicate trigger as a skipped run of the workflow', async () => {
      const workflow = slowWorkflow('Doppelt');
      const done = finished(workflow.id);
      await syncEngine.runWorkflow(workflow.id);

      expect(await syncEngine.runWorkflow(workflow.id)).toBe('');

      const skipped = repos.runs
        .findByWorkflowId(workflow.id)
        .filter((r) => r.status === RunStatus.Skipped);
      expect(skipped).toHaveLength(1);
      expect(skipped[0]).toMatchObject({
        kind: 'workflow',
        jobId: workflow.id,
        errorMessage: 'Sicherung läuft bereits',
      });
      syncEngine.cancelJob(workflow.id);
      await done;
    });

    // Review 2026-11-12 #12: the drive probe ran before the first
    // step:started, so a Sicherung to a sleeping NAS was invisible for up to
    // 30 s — no running row, no Stop, and a second click got 409.
    it('emits workflow:started before anything async, once per run', async () => {
      const workflow = backupWorkflow('Sofort sichtbar');
      let release: () => void = () => undefined;
      syncEngine.useRootProber(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ unreachable: [], isReachable: () => true });
          }),
      );
      const started: Array<{ workflowId: string; runId: string; origin: string }> = [];
      const stepStarted: string[] = [];
      syncEngine.on('workflow:started', (e) => started.push(e));
      syncEngine.on('step:started', (e: { stepId: string }) => stepStarted.push(e.stepId));
      const done = finished(workflow.id);

      const runIdPromise = syncEngine.runWorkflow(workflow.id);

      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ workflowId: workflow.id, origin: 'manual' });
      expect(stepStarted).toEqual([]);
      // A duplicate trigger while it runs is skipped without a second event.
      release();
      const runId = await runIdPromise;
      expect(started[0]?.runId).toBe(runId);
      expect(await syncEngine.runWorkflow(workflow.id)).toBe('');
      expect(started).toHaveLength(1);
      await done;
    });

    it('emits workflow:finished only once the row is final', async () => {
      const workflow = backupWorkflow('Reihenfolge');
      const seen = new Promise<RunStatus | undefined>((resolve) => {
        syncEngine.once('workflow:finished', (e) => resolve(repos.runs.findById(e.runId)?.status));
      });
      await syncEngine.runWorkflow(workflow.id);
      expect(await seen).toBe(RunStatus.Success);
    });
  });

  // ---------------------------------------------------------------------------
  // Review 2026-10-03 — engine lifecycle findings
  // ---------------------------------------------------------------------------

  function localJob(
    src: string,
    dst: string,
    overrides: { type?: string; deleteOrphans?: boolean } = {},
  ): ReturnType<Repositories['jobs']['create']> {
    return repos.jobs.create({
      name: 'Review Job',
      description: '',
      type: (overrides.type ?? 'backup') as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: {
        conflictStrategy: 'newer-wins' as never,
        deleteOrphans: overrides.deleteOrphans ?? false,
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

  describe('review 2026-10-03', () => {
    let src: string;
    let dst: string;

    beforeEach(() => {
      src = mkdtempSync(join(tmpdir(), 'sv-review-src-'));
      dst = mkdtempSync(join(tmpdir(), 'sv-review-dst-'));
    });

    afterEach(() => {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    });

    // TST-15: the old cancel test cancelled a run on a non-existent dir
    // before it had done anything. This one cancels a real copy mid-flight.
    it('cancels a real 500-file copy mid-flight and leaves no staging files (TST-15)', async () => {
      const total = 500;
      for (let i = 0; i < total; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const job = localJob(src, dst);
      const done = settle(job.id);
      let cancelled = false;
      // Cancel on the very first progress frame — the copy is under way.
      syncEngine.on('job:progress', () => {
        if (!cancelled) {
          cancelled = true;
          syncEngine.cancelJob(job.id);
        }
      });

      const runId = syncEngine.runJob(job.id);
      await done;

      const { readdirSync } = await import('node:fs');
      const names = readdirSync(dst);
      expect(cancelled).toBe(true);
      expect(names.length).toBeLessThan(total);
      expect(names.some((n) => n.includes('.svtmp-'))).toBe(false);
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
    });

    it('job:progress carries the run row start as runStartedAt (scan included)', async () => {
      writeFileSync(join(src, 'one.txt'), 'x'.repeat(100));
      const job = localJob(src, dst);
      const done = settle(job.id);
      const seen: Array<number | undefined> = [];
      syncEngine.on('job:progress', (p: { runStartedAt?: number }) => seen.push(p.runStartedAt));
      const runId = syncEngine.runJob(job.id);
      await done;

      const row = repos.runs.findById(runId);
      expect(seen.length).toBeGreaterThan(0);
      for (const s of seen) expect(s).toBe(row?.startedAt);
    });

    it('a finished sync run stores the bytes it copied as throughputBytes', async () => {
      writeFileSync(join(src, 'five.txt'), 'x'.repeat(500));
      const job = localJob(src, dst);
      const done = settle(job.id);
      const runId = syncEngine.runJob(job.id);
      await done;
      expect(repos.runs.findById(runId)).toMatchObject({
        status: RunStatus.Success,
        throughputBytes: 500,
      });
    });

    it('a cancelled sync run keeps the throughput of the bytes already copied', async () => {
      const total = 500;
      for (let i = 0; i < total; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const job = localJob(src, dst);
      const done = settle(job.id);
      let cancelled = false;
      syncEngine.on('job:progress', () => {
        if (!cancelled) {
          cancelled = true;
          syncEngine.cancelJob(job.id);
        }
      });
      const runId = syncEngine.runJob(job.id);
      await done;

      // cancelJob closes the row and emits at once; the executor records its
      // totals when it reaches the next file boundary.
      await vi.waitFor(() => expect(repos.runs.findById(runId)?.throughputBytes).not.toBeNull());

      const { readdirSync, statSync } = await import('node:fs');
      const copied = readdirSync(dst).reduce((n, f) => n + statSync(join(dst, f)).size, 0);
      const row = repos.runs.findById(runId);
      expect(row?.status).toBe(RunStatus.Cancelled);
      expect(row?.throughputBytes).toBe(copied);
    });

    // Review 2026-11-12 #7: the copies in flight at the cancel finish after
    // job:finished went out, and their progress frame (sent directly or by
    // the post-execute flush) brought the run back as "running" in the UI.
    it('sends no job:progress for a cancelled run after its job:finished (#7)', async () => {
      const total = 500;
      for (let i = 0; i < total; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      const job = localJob(src, dst);
      const done = settle(job.id);
      const order: Array<{ type: 'progress' | 'finished'; runId: string }> = [];
      let cancelled = false;
      syncEngine.on('job:progress', (p: { runId: string }) => {
        order.push({ type: 'progress', runId: p.runId });
        if (!cancelled) {
          cancelled = true;
          syncEngine.cancelJob(job.id);
        }
      });
      syncEngine.on('job:finished', (e: { runId: string }) => {
        order.push({ type: 'finished', runId: e.runId });
      });
      const runId = syncEngine.runJob(job.id);
      await done;
      // The executor has returned (and flushed) once the stats are recorded.
      await vi.waitFor(() => expect(repos.runs.findById(runId)?.throughputBytes).not.toBeNull());

      const finishedAt = order.findIndex((e) => e.type === 'finished' && e.runId === runId);
      expect(finishedAt).toBeGreaterThan(-1);
      const late = order.slice(finishedAt + 1).filter((e) => e.type === 'progress');
      expect(late).toEqual([]);
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
    });

    // SVC-11: a paused run used to be a dead end — cancel said "not running".
    it('cancels a PAUSED run (SVC-11)', () => {
      const job = localJob(src, dst);
      const paused = repos.runs.create({ jobId: job.id });
      repos.runs.markAsPaused(
        paused.id,
        JSON.stringify({ toCopy: [], toDelete: [], toSkip: [], conflicts: [] }),
      );
      const events: string[] = [];
      syncEngine.on('job:finished', (e) => events.push(e.status));

      syncEngine.cancelJob(job.id);

      const row = repos.runs.findById(paused.id);
      expect(row?.status).toBe(RunStatus.Cancelled);
      expect(row?.remainingPlan).toBeNull();
      expect(events).toEqual([RunStatus.Cancelled]);
    });

    it('a new run supersedes (cancels) a paused one instead of leaving two (SVC-11)', async () => {
      const job = localJob(src, dst);
      const paused = repos.runs.create({ jobId: job.id });
      repos.runs.markAsPaused(
        paused.id,
        JSON.stringify({ toCopy: [], toDelete: [], toSkip: [], conflicts: [] }),
      );

      const done = settle(job.id);
      syncEngine.runJob(job.id);
      await done;

      expect(repos.runs.findById(paused.id)?.status).toBe(RunStatus.Cancelled);
      expect(() => syncEngine.resumeJob(job.id)).toThrow('No paused run found');
    });

    // SVC-11: resuming replayed the plan computed at pause time — possibly
    // days old. A delete planned then must not run against a file that has
    // since reappeared in the source, and a copy of a file that is gone now
    // must not turn the run into a Warning.
    it('resume re-plans against the current trees instead of replaying a stale plan (SVC-11)', async () => {
      writeFileSync(join(src, 'keep.txt'), 'source now has it');
      writeFileSync(join(dst, 'keep.txt'), 'dest copy');
      const job = localJob(src, dst, { type: 'sync-one', deleteOrphans: true });
      const paused = repos.runs.create({ jobId: job.id });
      repos.runs.markAsPaused(
        paused.id,
        JSON.stringify({
          __v: 2,
          sourceRoot: src,
          destRoot: dst,
          plan: {
            toCopy: [{ type: 'copy', fileInfo: { relativePath: 'gone.txt', size: 3, mtime: 0 } }],
            toDelete: [
              { type: 'delete', fileInfo: { relativePath: 'keep.txt', size: 9, mtime: 0 } },
            ],
            toSkip: [],
            conflicts: [],
          },
        }),
      );

      const done = settle(job.id);
      syncEngine.resumeJob(job.id);
      const outcome = await done;

      expect(existsSync(join(dst, 'keep.txt'))).toBe(true);
      expect(readFileSync(join(dst, 'keep.txt'), 'utf-8')).toBe('source now has it');
      expect(outcome).toEqual({ type: 'finished', status: RunStatus.Success });
    });

    // SVC-16: after stop() the engine is shut down; a runJob then created a
    // `running` row nothing would ever finish.
    it('refuses runJob after stop() without leaving a ghost row, and runs again after start() (SVC-16)', async () => {
      const job = localJob(src, dst);
      syncEngine.stop();

      expect(() => syncEngine.runJob(job.id)).toThrow(/stopped/i);
      expect(repos.runs.findByJobId(job.id)).toHaveLength(0);
      await expect(syncEngine.runWorkflow('anything')).rejects.toThrow();

      syncEngine.start();
      const done = settle(job.id);
      syncEngine.runJob(job.id);
      expect((await done).status).toBe(RunStatus.Success);
      syncEngine.stop();
    });

    // SVC-7: watcher debounce timers outlived the workflow they belonged to.
    it('drops pending watcher triggers when a workflow is unscheduled, and on stop (SVC-7)', async () => {
      const spy = vi.spyOn(syncEngine, 'runWorkflow');
      syncEngine.triggerWorkflowDebounced('wf-a', 30);
      syncEngine.triggerWorkflowDebounced('wf-b', 30);
      expect(syncEngine.pendingWorkflowTriggers('wf-a')).toBe(1);

      syncEngine.removeWorkflowFromScheduler('wf-a');
      expect(syncEngine.pendingWorkflowTriggers('wf-a')).toBe(0);
      syncEngine.stop();
      expect(syncEngine.pendingWorkflowTriggers('wf-b')).toBe(0);

      await new Promise((r) => setTimeout(r, 80));
      expect(spy).not.toHaveBeenCalled();
    });

    it('debounce timers never hold the process open (SVC-7)', () => {
      const timer = syncEngine.triggerWorkflowDebounced('wf-c', 10_000);
      expect(timer.hasRef()).toBe(false);
      syncEngine.removeWorkflowFromScheduler('wf-c');
    });

    // CORE-1 consumer: a folder the scan could not read must not be reported
    // as a clean run.
    it('finishes as Warning and logs the path when part of the source could not be scanned', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return; // chmod denies nothing there
      const { mkdirSync, chmodSync } = await import('node:fs');
      writeFileSync(join(src, 'ok.txt'), 'ok');
      mkdirSync(join(src, 'locked'));
      writeFileSync(join(src, 'locked', 'secret.txt'), 'x');
      chmodSync(join(src, 'locked'), 0o000);
      try {
        const job = localJob(src, dst);
        const done = settle(job.id);
        const runId = syncEngine.runJob(job.id);
        expect((await done).status).toBe(RunStatus.Warning);
        const logs = repos.logs.findByRunId(runId, { limit: 200, offset: 0 });
        expect(logs.some((l) => l.level === LogLevel.Warn && l.message.includes('locked'))).toBe(
          true,
        );
        expect(repos.runs.findById(runId)?.errorMessage).toMatch(/could not be scanned/);
      } finally {
        chmodSync(join(src, 'locked'), 0o700);
      }
    });

    // TST-9 consumer: a two-way conflict under the manual strategy is left
    // for the user — that run is not a clean Success.
    it('finishes as Warning and names the conflict when both sides changed (TST-9)', async () => {
      writeFileSync(join(src, 'both.txt'), 'source edit');
      writeFileSync(join(dst, 'both.txt'), 'dest edit, longer');
      const job = repos.jobs.create({
        name: 'Two-way manual',
        description: '',
        type: 'sync-two' as never,
        source: { type: 'local', path: src },
        destination: { type: 'local', path: dst },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'manual' as never,
          deleteOrphans: false,
        },
        enabled: true,
      });
      const done = settle(job.id);
      const runId = syncEngine.runJob(job.id);
      expect((await done).status).toBe(RunStatus.Warning);
      expect(repos.runs.findById(runId)?.errorMessage).toMatch(/conflict/);
      const logs = repos.logs.findByRunId(runId, { limit: 50, offset: 0 });
      expect(logs.some((l) => l.message.includes('both.txt') && l.level === LogLevel.Warn)).toBe(
        true,
      );
      expect(readFileSync(join(dst, 'both.txt'), 'utf-8')).toBe('dest edit, longer');
    });

    // CORE-19 consumer: a workflow whose source could not read everything is
    // a Warning, never a clean run.
    it('reports a successful-but-partial workflow as Warning (CORE-19)', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      const { mkdirSync, chmodSync } = await import('node:fs');
      writeFileSync(join(src, 'ok.txt'), 'ok');
      mkdirSync(join(src, 'locked'));
      chmodSync(join(src, 'locked'), 0o000);
      try {
        const workflow = repos.workflows.create({
          name: 'Partial',
          description: '',
          steps: [
            {
              id: 'source-1',
              type: 'source',
              config: { path: src },
              retryCount: 0,
              retryDelayMs: 0,
            },
          ],
          edges: [],
          triggers: [],
          enabled: true,
        });
        const finished = new Promise<RunStatus>((resolve) => {
          syncEngine.once('workflow:finished', (e) => resolve(e.status));
        });
        await syncEngine.runWorkflow(workflow.id);
        expect(await finished).toBe(RunStatus.Warning);
      } finally {
        chmodSync(join(src, 'locked'), 0o700);
      }
    });

    // ENG-7: only the executor's exact `<name>.svtmp-<uuid>` shape is debris.
    const DEAD_RUN = '00000000-0000-4000-8000-00000000dead';
    const LIVE_RUN = '00000000-0000-4000-8000-00000000a1b2';

    // CORE-22 consumer: staging debris from a crashed run is swept at start.
    it('sweeps stale executor staging files from job roots at start (CORE-22)', async () => {
      const { utimesSync } = await import('node:fs');
      writeFileSync(join(dst, `photo.jpg.svtmp-${DEAD_RUN}`), 'half-written');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(join(dst, `photo.jpg.svtmp-${DEAD_RUN}`), twoHoursAgo, twoHoursAgo);
      writeFileSync(join(dst, 'keep.txt'), 'user data');
      localJob(src, dst);
      syncEngine.start();
      await vi.waitFor(() =>
        expect(existsSync(join(dst, `photo.jpg.svtmp-${DEAD_RUN}`))).toBe(false),
      );
      expect(existsSync(join(dst, 'keep.txt'))).toBe(true);
      syncEngine.stop();
    });

    // The sweep runs while the scheduler is already live, and a run it does
    // not know about cannot be matched by id: a FRESH staging file may be a
    // write in flight and is never the sweep's to delete.
    // Field report 0.10.4 (embedded mode, job folders on a mapped NAS drive):
    // start() runs in the Electron main process. resolveSafePath is
    // synchronous (realpathSync.native) — on a NAS that is still waking up it
    // can freeze every IPC call of the UI. start() must not touch job roots
    // synchronously; the sweep first waits for the folder off the main thread.
    it('does not resolve job roots synchronously in start() (startup freeze)', async () => {
      const fs = (await import('node:fs')).default;
      localJob(src, dst);
      const spy = vi.spyOn(fs.realpathSync, 'native');
      try {
        syncEngine.start();
        const touched = spy.mock.calls.map((c) => String(c[0]));
        expect(touched.filter((p) => p.startsWith(src) || p.startsWith(dst))).toEqual([]);
      } finally {
        spy.mockRestore();
        syncEngine.stop();
      }
    });

    it('leaves a fresh staging file alone at start (CORE-22)', async () => {
      writeFileSync(join(dst, `old.jpg.svtmp-${DEAD_RUN}`), 'stale');
      const { utimesSync } = await import('node:fs');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(join(dst, `old.jpg.svtmp-${DEAD_RUN}`), twoHoursAgo, twoHoursAgo);
      writeFileSync(join(dst, `live.jpg.svtmp-${LIVE_RUN}`), 'being written right now');
      localJob(src, dst);
      syncEngine.start();
      await vi.waitFor(() =>
        expect(existsSync(join(dst, `old.jpg.svtmp-${DEAD_RUN}`))).toBe(false),
      );
      expect(existsSync(join(dst, `live.jpg.svtmp-${LIVE_RUN}`))).toBe(true);
      syncEngine.stop();
    });

    // SVC-15: a DB failure while flushing the per-file log must be logged,
    // not thrown into the executor's emit (which aborted the copy loop).
    it('a failing log flush does not break the run (SVC-15)', async () => {
      for (let i = 0; i < 150; i++) writeFileSync(join(src, `f${i}.txt`), `${i}`);
      const job = localJob(src, dst);
      const createMany = vi.spyOn(repos.logs, 'createMany').mockImplementation(() => {
        throw new Error('SQLITE_BUSY');
      });
      try {
        const done = settle(job.id);
        syncEngine.runJob(job.id);
        const outcome = await done;
        // Not even a Warning: every file WAS copied; only the log write failed.
        expect(outcome).toEqual({ type: 'finished', status: RunStatus.Success });
        const { readdirSync } = await import('node:fs');
        expect(readdirSync(dst)).toHaveLength(150);
      } finally {
        createMany.mockRestore();
      }
    });
  });

  // SVC-10: deleting a job mid-run left the executor writing rows for a job
  // that no longer existed and orphaned its undo-trash files.
  describe('deleteJob (SVC-10)', () => {
    it('cancels the running run, waits for it, removes its undo files, then deletes', async () => {
      const src = mkdtempSync(join(tmpdir(), 'sv-del-src-'));
      const dst = mkdtempSync(join(tmpdir(), 'sv-del-dst-'));
      const undoDir = mkdtempSync(join(tmpdir(), 'sv-del-undo-'));
      await app.close();
      app = await createTestServer({ undoDir });
      syncEngine = app.syncEngine;
      repos = app.repos;
      try {
        for (let i = 0; i < 300; i++) writeFileSync(join(src, `f${i}.txt`), `${i}`);
        const job = localJob(src, dst);
        const oldRun = repos.runs.create({ jobId: job.id });
        repos.runs.markAsFinished(oldRun.id, RunStatus.Success);
        const { mkdirSync } = await import('node:fs');
        mkdirSync(join(undoDir, oldRun.id));
        const backup = join(undoDir, oldRun.id, 'old.txt');
        writeFileSync(backup, 'old');
        repos.undo.create({
          runId: oldRun.id,
          originalPath: join(dst, 'old.txt'),
          backupPath: backup,
          action: 'delete',
          size: 3,
          expiresAt: Date.now() + 60_000,
        });

        syncEngine.runJob(job.id);
        const result = await syncEngine.deleteJob(job.id);

        expect(result).toBe('deleted');
        expect(syncEngine.getRunningJobs()).not.toContain(job.id);
        expect(repos.jobs.findById(job.id)).toBeNull();
        expect(existsSync(backup)).toBe(false);
        expect(existsSync(join(undoDir, oldRun.id))).toBe(false);
      } finally {
        rmSync(src, { recursive: true, force: true });
        rmSync(dst, { recursive: true, force: true });
        rmSync(undoDir, { recursive: true, force: true });
      }
    });

    // Review 2026-11-12 #35: the delete unschedules the job first. When the
    // run did not let go in time, nothing was deleted — and the job stayed
    // enabled, with its schedule on the card, but never fired again until the
    // next restart.
    describe('when the run does not let go before the deadline', () => {
      let src: string;
      let dst: string;

      beforeEach(() => {
        src = mkdtempSync(join(tmpdir(), 'sv-del-src-'));
        dst = mkdtempSync(join(tmpdir(), 'sv-del-dst-'));
        for (let i = 0; i < 50; i++) writeFileSync(join(src, `f${i}.txt`), `${i}`);
      });

      afterEach(() => {
        rmSync(src, { recursive: true, force: true });
        rmSync(dst, { recursive: true, force: true });
      });

      it('keeps the job and puts its triggers back', async () => {
        const job = repos.jobs.update(localJob(src, dst).id, {
          triggers: [{ type: 'schedule', cron: '0 3 * * *' }] as never,
        });
        if (!job) throw new Error('job not updated');
        syncEngine.addJobToScheduler(job);
        const removed = vi.spyOn(syncEngine, 'removeJobFromScheduler');
        const added = vi.spyOn(syncEngine, 'addJobToScheduler');
        syncEngine.runJob(job.id);

        // A deadline that has already passed.
        expect(await syncEngine.deleteJob(job.id, -1)).toBe('still-running');

        expect(repos.jobs.findById(job.id)).not.toBeNull();
        expect(added).toHaveBeenCalledTimes(1);
        expect(added.mock.calls[0]?.[0]).toMatchObject({ id: job.id, triggers: job.triggers });
        // Put back AFTER it was taken out — not the other way round.
        expect(removed.mock.invocationCallOrder[0]).toBeLessThan(
          added.mock.invocationCallOrder[0] ?? 0,
        );
        await vi.waitFor(() => expect(syncEngine.getRunningJobs()).not.toContain(job.id));
        syncEngine.removeJobFromScheduler(job.id);
      });

      it('does not schedule anything once the job really is deleted', async () => {
        const job = localJob(src, dst);
        const added = vi.spyOn(syncEngine, 'addJobToScheduler');
        syncEngine.runJob(job.id);

        expect(await syncEngine.deleteJob(job.id)).toBe('deleted');

        expect(added).not.toHaveBeenCalled();
      });
    });
  });
  // 0.10.4: deleting a running Sicherung used to delete its rows under a
  // live run — the archive kept being written for a workflow that was gone.
  describe('deleteWorkflow (0.10.4)', () => {
    function slow(name: string) {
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

    it('cancels the run, waits for it, then deletes runs and logs but not the ledger', async () => {
      const workflow = slow('Weg damit');
      repos.backupArtifacts.insert({
        id: 'ba-1',
        workflowId: workflow.id,
        runId: 'old',
        path: join(tmpdir(), 'sv-nowhere.7z'),
        kind: 'archive',
        namePrefix: 'sv-',
        destDir: tmpdir(),
        size: 1,
        createdAt: 1,
      });
      const runId = await syncEngine.runWorkflow(workflow.id);

      expect(await syncEngine.deleteWorkflow(workflow.id)).toBe('deleted');

      expect(syncEngine.getRunningWorkflows()).not.toContain(workflow.id);
      expect(repos.workflows.findById(workflow.id)).toBeNull();
      expect(repos.runs.findById(runId)).toBeNull();
      expect(repos.logs.countByRunId(runId)).toBe(0);
      expect(repos.backupArtifacts.listByWorkflow(workflow.id)).toHaveLength(1);
    });

    it('answers not-found for an unknown workflow', async () => {
      expect(await syncEngine.deleteWorkflow('nope')).toBe('not-found');
    });

    it('deletes nothing when the run does not let go before the deadline', async () => {
      const workflow = slow('Zäh');
      const runId = await syncEngine.runWorkflow(workflow.id);
      const added = vi.spyOn(syncEngine, 'addWorkflowToScheduler');

      // A deadline that has already passed.
      expect(await syncEngine.deleteWorkflow(workflow.id, -1)).toBe('still-running');

      expect(repos.workflows.findById(workflow.id)).not.toBeNull();
      expect(repos.runs.findById(runId)).not.toBeNull();
      // Nothing is deleted, so nothing may stay unscheduled either.
      expect(added).toHaveBeenCalledTimes(1);
      expect(added.mock.calls[0]?.[0]).toMatchObject({ id: workflow.id });
      await vi.waitFor(() => expect(syncEngine.getRunningWorkflows()).not.toContain(workflow.id));
    });
  });

  // Engine review 2026-10-04. Each case was a run that destroyed or skipped
  // user data and still reported success; each asserts on the disk.
  describe('engine review 2026-10-04', () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'sv-eng-svc-'));
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    // ENG-1: a legacy job saved before the route check existed. Reproduced:
    // source <x>/Docs, destination <x>, mirror + deleteOrphans → the source
    // file was deleted as a destination orphan and the run was green.
    it('refuses to run a job whose destination contains the source (ENG-1)', async () => {
      const docs = join(root, 'Docs');
      mkdirSync(docs);
      writeFileSync(join(docs, 'thesis.docx'), 'four years of work');
      const job = localJob(docs, root, { type: 'sync-one', deleteOrphans: true });

      const done = settle(job.id);
      const runId = syncEngine.runJob(job.id);
      expect(await done).toEqual({ type: 'error' });

      expect(readFileSync(join(docs, 'thesis.docx'), 'utf-8')).toBe('four years of work');
      const run = repos.runs.findById(runId);
      expect(run?.status).toBe(RunStatus.Error);
      expect(run?.errorMessage).toContain('nested-sync-roots');
    });

    it('refuses to run a job whose destination lies inside the source (ENG-1)', async () => {
      const docs = join(root, 'Docs');
      mkdirSync(join(docs, 'Mirror'), { recursive: true });
      writeFileSync(join(docs, 'a.txt'), 'a');
      const job = localJob(docs, join(docs, 'Mirror'), { type: 'sync-one', deleteOrphans: true });

      const done = settle(job.id);
      const runId = syncEngine.runJob(job.id);
      expect(await done).toEqual({ type: 'error' });

      expect(readdirSync(join(docs, 'Mirror'))).toEqual([]);
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Error);
    });

    // ENG-4: an empty source (unplugged drive, cloud folder before sign-in)
    // used to make a mirror delete the whole backup — status Success.
    it('an empty source withholds every deletion and ends as a Warning (ENG-4)', async () => {
      const src = join(root, 'src');
      const dst = join(root, 'dst');
      mkdirSync(src);
      mkdirSync(join(dst, 'deep'), { recursive: true });
      writeFileSync(join(dst, 'a.txt'), 'a');
      writeFileSync(join(dst, 'deep', 'b.txt'), 'b');
      const job = localJob(src, dst, { type: 'sync-one', deleteOrphans: true });

      const done = settle(job.id);
      const runId = syncEngine.runJob(job.id);
      expect(await done).toEqual({ type: 'finished', status: RunStatus.Warning });

      expect(readFileSync(join(dst, 'a.txt'), 'utf-8')).toBe('a');
      expect(readFileSync(join(dst, 'deep', 'b.txt'), 'utf-8')).toBe('b');
      expect(repos.runs.findById(runId)?.errorMessage).toMatch(/source folder is empty/i);
    });

    // ENG-6: undo rows were buffered and flushed every 100 events, so a crash
    // left the files already moved into the trash with no row to restore
    // them from. The row now exists the moment the file is in the trash.
    it('persists the undo row as soon as a file is in the trash (ENG-6)', async () => {
      const undoDir = join(root, 'undo');
      await app.close();
      app = await createTestServer({ undoDir });
      syncEngine = app.syncEngine;
      repos = app.repos;
      const src = join(root, 'src');
      const dst = join(root, 'dst');
      mkdirSync(src);
      mkdirSync(dst);
      writeFileSync(join(src, 'keep.txt'), 'k');
      writeFileSync(join(dst, 'keep.txt'), 'k');
      const { utimesSync } = await import('node:fs');
      const t = new Date(Date.now() - 60_000);
      utimesSync(join(src, 'keep.txt'), t, t);
      utimesSync(join(dst, 'keep.txt'), t, t);
      for (let i = 0; i < 5; i++) writeFileSync(join(dst, `orphan${i}.txt`), `${i}`);
      const job = localJob(src, dst, { type: 'sync-one', deleteOrphans: true });

      // The first progress frame goes out synchronously after the first
      // delete — long before any batch flush would have run.
      const rowsAtFirstProgress = new Promise<number>((resolve) => {
        syncEngine.once('job:progress', (p: { runId: string }) => {
          resolve(repos.undo.findByRunId(p.runId).length);
        });
      });
      const done = settle(job.id);
      const runId = syncEngine.runJob(job.id);

      expect(await rowsAtFirstProgress).toBeGreaterThanOrEqual(1);
      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      const rows = repos.undo.findByRunId(runId);
      expect(rows).toHaveLength(5);
      for (const row of rows) expect(existsSync(row.backupPath)).toBe(true);
    });

    // ENG-10: the pause branch returned without logging the per-file errors
    // and scan errors of the pass it had just run.
    const canDenyByChmod =
      process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      process.getuid() !== 0;
    (canDenyByChmod ? it : it.skip)(
      'logs scan errors of a pass that ends paused (ENG-10)',
      async () => {
        const src = join(root, 'src');
        const dst = join(root, 'dst');
        mkdirSync(join(src, 'locked'), { recursive: true });
        writeFileSync(join(src, 'locked', 'x.txt'), 'x');
        for (let i = 0; i < 300; i++) writeFileSync(join(src, `f${i}.txt`), `${i}`);
        chmodSync(join(src, 'locked'), 0o000);
        try {
          const job = localJob(src, dst);
          const paused = new Promise<void>((resolve) => {
            syncEngine.once('job:paused', () => resolve());
          });
          syncEngine.once('job:progress', () => syncEngine.pauseJob(job.id));
          const runId = syncEngine.runJob(job.id);
          await paused;

          const logs = repos.logs.findByRunId(runId, { limit: 1000 });
          expect(logs.some((l) => l.level === LogLevel.Warn && l.message.includes('locked'))).toBe(
            true,
          );
        } finally {
          chmodSync(join(src, 'locked'), 0o755);
        }
      },
    );
  });
});
