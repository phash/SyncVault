// ---------------------------------------------------------------------------
// SyncVault — Sync Engine Service
// Orchestrates sync operations: scheduler, scanner, diff, executor
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import { stat, rm, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import cron, { type ScheduledTask } from 'node-cron';
import { watch, type FSWatcher } from 'chokidar';
import {
  JobScheduler,
  FileScanner,
  DiffCalculator,
  SyncExecutor,
  PauseController,
  WorkflowExecutor,
  RunStatus,
  LogLevel,
  TriggerType,
  resolveAllowedRootsForSync,
  resolveSafePath,
  isStagingWatchPath,
} from '@syncvault/core';
import type { SyncPlan } from '@syncvault/core';
import type {
  Job,
  Run,
  Workflow,
  SyncProgress,
  SyncResult,
  JobTriggerEvent,
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from '@syncvault/core';
import type { Repositories } from '../server.js';
import { getFileLogger } from '../logger.js';
import { ProgressThrottle } from '../progress-throttle.js';
import { JobStateError, JobStateErrorCode } from './job-state-error.js';

// Perf audit (2026-05) C1: coalesce the per-file `job:progress` stream to at
// most one emit per this interval before it fans out to WebSocket clients.
// ~10 fps is already beyond what the UI can paint; the executor's per-file
// `progress` events (which also drive the log buffer) are untouched.
const PROGRESS_THROTTLE_MS = 100;

// PERF-01 (v0.5.x): number of file copies/deletes the SyncExecutor processes
// concurrently. Overlaps per-file syscall latency so a many-small-file backup
// is bounded by the disk, not by serial syscall round-trips, while staying low
// enough not to thrash the disk queue or exhaust file descriptors.
const SYNC_FILE_CONCURRENCY = 4;

// UNDO-RETENTION-1: how often the expired-undo sweep runs. The undo backups
// carry a 30-day expiry; a 6h cadence keeps both the undo_items table and the
// on-disk undo-trash bounded without adding meaningful load.
const UNDO_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

// REL-07: persisted paused-run state. The remaining plan holds RELATIVE paths,
// so it is only safe to resume against the SAME roots that produced it. We
// snapshot the resolved source/dest roots alongside the plan (versioned wrapper
// for back-compat: a pre-REL-07 paused run stored the bare SyncPlan and has no
// snapshot, so its check is skipped).
interface PausedState {
  __v: 2;
  sourceRoot: string;
  destRoot: string;
  plan: SyncPlan;
}

function serializePausedState(plan: SyncPlan, sourceRoot: string, destRoot: string): string {
  const state: PausedState = { __v: 2, sourceRoot, destRoot, plan };
  return JSON.stringify(state);
}

function parsePausedState(raw: string): {
  plan: SyncPlan;
  sourceRoot?: string;
  destRoot?: string;
} {
  const parsed = JSON.parse(raw) as unknown;
  if (
    parsed !== null &&
    typeof parsed === 'object' &&
    (parsed as { __v?: number }).__v === 2 &&
    'plan' in parsed
  ) {
    const state = parsed as PausedState;
    return { plan: state.plan, sourceRoot: state.sourceRoot, destRoot: state.destRoot };
  }
  // Legacy bare-SyncPlan format — no snapshot to compare against.
  return { plan: parsed as SyncPlan };
}

/**
 * True if a filesystem node (file, directory, or the target of a symlink)
 * exists at `p`. Used by `executeSync` to treat a missing destination root
 * as an empty tree rather than a hard scan error.
 */
async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export interface SyncEngineEvents {
  'job:started': [{ jobId: string; runId: string }];
  'job:progress': [SyncProgress];
  'job:finished': [{ jobId: string; runId: string; status: RunStatus; result?: SyncResult }];
  'job:error': [{ jobId: string; runId: string; error: string }];
  'job:skipped': [{ jobId: string; reason: string }];
  'job:paused': [{ jobId: string; runId: string }];
  'job:resumed': [{ jobId: string; runId: string }];
  'service:status': [{ running: boolean; activeJobs: string[] }];
  'step:started': [StepStartedEvent];
  'step:progress': [StepProgressEvent];
  'step:completed': [StepCompletedEvent];
  'step:log': [StepLogEvent];
  'run:summary': [RunSummaryEvent];
}

/** One entry in `runningJobs` — a legacy Job run or a workflow run. */
interface RunningEntry {
  kind: 'job' | 'workflow';
  runId: string;
  abortController: AbortController;
  pauseController: PauseController;
}

// ---------------------------------------------------------------------------
// SyncEngineService
// ---------------------------------------------------------------------------

export class SyncEngineService extends EventEmitter<SyncEngineEvents> {
  private scheduler: JobScheduler;
  private scanner: FileScanner;
  private diffCalc: DiffCalculator;
  /**
   * Everything currently executing, keyed by job id OR workflow id.
   *
   * `kind` is load-bearing, not decoration. Workflow runs have NO row in the
   * `runs` table (their `runId` is a synthetic `wf-run-<ts>`), so every branch
   * that writes to `runs` / `logs` has to skip them — and `pauseController` is
   * only meaningful for the legacy Job path, whose executor polls it per file.
   *
   * Before v0.9 workflows were never registered here at all: the dedup guard
   * in `runWorkflow` was dead code, `cancelJob` threw "is not running" for
   * every Sicherung, `stop()` left a running backup alive on shutdown, and the
   * whole AbortSignal path in `backup.ts` was unreachable in production.
   */
  private runningJobs: Map<string, RunningEntry>;
  private workflowCronTasks: Map<string, ScheduledTask[]>;
  private workflowWatchers: Map<string, FSWatcher[]>;
  private repos: Repositories;
  private stopped: boolean = false;
  private undoDir: string | undefined;
  private undoCleanupTimer: NodeJS.Timeout | undefined;

  constructor(
    repos: Repositories,
    private app: FastifyInstance,
    options: { undoDir?: string } = {},
  ) {
    super();
    this.repos = repos;
    this.undoDir = options.undoDir;
    this.scheduler = new JobScheduler();
    this.scanner = new FileScanner();
    this.diffCalc = new DiffCalculator();
    this.runningJobs = new Map();
    this.workflowCronTasks = new Map();
    this.workflowWatchers = new Map();

    // Listen for scheduler trigger events
    this.scheduler.on('job:trigger', (event: JobTriggerEvent) => {
      getFileLogger().info(`Scheduler triggered job "${event.jobId}"`, { jobId: event.jobId });
      void this.runJob(event.jobId);
    });

    this.scheduler.on('job:error', (event) => {
      getFileLogger().error(`Scheduler error for job "${event.jobId}": ${event.error}`, {
        jobId: event.jobId,
      });
      this.app.log.error({ jobId: event.jobId, error: event.error }, 'Scheduler error');
    });
  }

  /**
   * Run a job by ID. Creates a run record, scans, diffs, executes, and
   * updates the DB. Returns the run ID.
   */
  runJob(jobId: string): string {
    const job = this.repos.jobs.findById(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    // Prevent duplicate runs of the same job — silent skip instead of exception
    if (this.runningJobs.has(jobId)) {
      getFileLogger().info(`Job "${job.name}" (${jobId}) skipped: already running`);
      this.repos.runs.createSkipped({ jobId, reason: 'Job läuft bereits' });
      this.emit('job:skipped', { jobId, reason: 'already-running' });
      return '';
    }

    // Create a new run record
    const run = this.repos.runs.create({ jobId });
    const abortController = new AbortController();
    const pauseController = new PauseController();
    this.runningJobs.set(jobId, {
      kind: 'job',
      runId: run.id,
      abortController,
      pauseController,
    });

    getFileLogger().info(`Job "${job.name}" started (run: ${run.id})`, { jobId, runId: run.id });
    this.emit('job:started', { jobId, runId: run.id });

    // Execute the sync asynchronously
    void this.executeSync(job, run, abortController.signal);

    return run.id;
  }

  /**
   * Cancel a running job.
   */
  cancelJob(jobId: string): void {
    const entry = this.runningJobs.get(jobId);
    if (!entry) {
      throw new JobStateError(`Job "${jobId}" is not running`, JobStateErrorCode.NotRunning);
    }

    // Signal abort but do NOT delete from runningJobs here — let executeSync
    // (or, for a workflow, `runWorkflow`'s own `finally`) handle cleanup when
    // it detects the aborted signal.  This avoids a race where executeSync
    // might still be between abort-checks and would later overwrite the
    // cancelled status or fail to clean up.
    entry.abortController.abort();

    // A workflow run has no `runs` row and no `logs` rows to close out — the
    // two calls below would silently update nothing. The abort above is the
    // whole cancellation: the executor stops at the next step boundary, and
    // inside a Sicherung at the next file boundary.
    if (entry.kind === 'workflow') {
      getFileLogger().info(`Workflow "${jobId}" cancelled by user (run: ${entry.runId})`, {
        jobId,
        runId: entry.runId,
      });
      this.emit('job:finished', {
        jobId,
        runId: entry.runId,
        status: RunStatus.Cancelled,
      });
      return;
    }

    getFileLogger().info(`Job "${jobId}" cancelled by user (run: ${entry.runId})`, {
      jobId,
      runId: entry.runId,
    });
    this.repos.runs.markAsFinished(entry.runId, RunStatus.Cancelled, 'Cancelled by user');
    this.repos.logs.create({
      runId: entry.runId,
      level: LogLevel.Info,
      message: 'Job cancelled by user',
      filePath: null,
      timestamp: Date.now(),
    });

    this.emit('job:finished', {
      jobId,
      runId: entry.runId,
      status: RunStatus.Cancelled,
    });
  }

  /**
   * Pause a running job. The executor finishes the current file, then stops.
   * The remaining plan is persisted so the job can be resumed later.
   */
  pauseJob(jobId: string): void {
    const entry = this.runningJobs.get(jobId);
    if (!entry) {
      throw new JobStateError(`Job "${jobId}" is not running`, JobStateErrorCode.NotRunning);
    }

    if (entry.kind === 'workflow') {
      // The workflow executor's granularity is a whole step, and there is no
      // persisted remaining-plan to resume from. Refusing loudly beats a
      // pause button that reports success and pauses nothing.
      throw new JobStateError(
        `Workflow "${jobId}" cannot be paused — stop it instead`,
        JobStateErrorCode.NotPausable,
      );
    }

    getFileLogger().info(`Job "${jobId}" pause requested (run: ${entry.runId})`, {
      jobId,
      runId: entry.runId,
    });
    entry.pauseController.pause();
    // The actual pause handling happens in executeSync when the executor returns
  }

  /**
   * Resume a paused job. Loads the remaining plan from the DB and continues.
   */
  resumeJob(jobId: string): string {
    const job = this.repos.jobs.findById(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    // Prevent resuming if already running
    if (this.runningJobs.has(jobId)) {
      throw new JobStateError(
        `Job "${jobId}" is already running`,
        JobStateErrorCode.AlreadyRunning,
      );
    }

    // Find the paused run — use a status-filtered query so a later skipped run
    // (inserted by the silent-skip logic from issue #55) cannot mask it.
    const pausedRun = this.repos.runs.findLatestByJobIdAndStatus(jobId, RunStatus.Paused);
    if (!pausedRun?.remainingPlan) {
      throw new JobStateError(
        `No paused run found for job "${jobId}"`,
        JobStateErrorCode.NoPausedRun,
      );
    }

    const paused = parsePausedState(pausedRun.remainingPlan);
    const remainingPlan: SyncPlan = paused.plan;

    // REL-07: refuse to resume against a changed configuration. The remaining
    // plan stores relative paths; if the job's source/destination was edited
    // since the pause, replaying it would silently read/write the WRONG roots.
    // Force a fresh run instead (409 via JobStateError).
    if (paused.sourceRoot !== undefined && paused.destRoot !== undefined) {
      const currentSourceRoot = job.source.type === 'local' ? job.source.path : '';
      const currentDestRoot = job.destination.type === 'local' ? job.destination.path : '';
      if (paused.sourceRoot !== currentSourceRoot || paused.destRoot !== currentDestRoot) {
        throw new JobStateError(
          `Job "${jobId}" configuration changed since it was paused — start a fresh run`,
          JobStateErrorCode.ConfigChanged,
        );
      }
    }

    // Mark run as running again
    this.repos.runs.updateStatus(pausedRun.id, RunStatus.Running);
    this.repos.runs.clearRemainingPlan(pausedRun.id);

    const abortController = new AbortController();
    const pauseController = new PauseController();
    this.runningJobs.set(jobId, {
      kind: 'job',
      runId: pausedRun.id,
      abortController,
      pauseController,
    });

    getFileLogger().info(`Job "${job.name}" resumed (run: ${pausedRun.id})`, {
      jobId,
      runId: pausedRun.id,
    });
    this.emit('job:resumed', { jobId, runId: pausedRun.id });

    // Continue execution with the remaining plan
    void this.executeSyncResume(
      job,
      pausedRun,
      remainingPlan,
      abortController.signal,
      pauseController,
    );

    return pausedRun.id;
  }

  /**
   * Currently running legacy Job ids — the ones that have a row in `jobs` and
   * a row in `runs`.
   *
   * Job-shaped, on purpose. `runningJobs` is keyed by job id OR workflow id
   * since workflow runs were registered in it, and handing the mixed set to a
   * caller that counts it against `jobs` made `/mobile/status` report more
   * active jobs than it has jobs at all. Callers that want everything
   * currently executing ask for {@link getRunningIds}.
   */
  getRunningJobs(): string[] {
    return this.runningIdsOfKind('job');
  }

  /** Currently running workflow ids (a Sicherung is one of these). */
  getRunningWorkflows(): string[] {
    return this.runningIdsOfKind('workflow');
  }

  /** Everything currently executing, jobs and workflows together. */
  getRunningIds(): string[] {
    return Array.from(this.runningJobs.keys());
  }

  private runningIdsOfKind(kind: 'job' | 'workflow'): string[] {
    const ids: string[] = [];
    for (const [id, entry] of this.runningJobs) {
      if (entry.kind === kind) ids.push(id);
    }
    return ids;
  }

  /**
   * Start the scheduler with all enabled jobs and workflows.
   */
  start(): void {
    // S4 (audit v0.4.2 re-review): sweep orphan `status='running'` rows
    // left over by a previous crash / taskkill / power loss. Without this
    // the Dashboard and `GET /api/runs` show a ghost active job forever.
    const swept = this.repos.runs.sweepOrphanRunningRuns();
    if (swept > 0) {
      getFileLogger().info(`Startup: marked ${swept} orphan running run(s) as error`);
      this.app.log.info(`Startup: marked ${swept} orphan running run(s) as error`);
    }

    const enabledJobs = this.repos.jobs.findEnabled();
    this.scheduler.start(enabledJobs);
    getFileLogger().info(`Scheduler started with ${enabledJobs.length} enabled job(s)`);
    this.app.log.info(`Scheduler started with ${enabledJobs.length} enabled jobs`);

    // Schedule enabled workflows with all trigger types
    const allWorkflows = this.repos.workflows.findAll();
    let workflowsScheduled = 0;
    for (const workflow of allWorkflows) {
      if (!workflow.enabled) continue;
      this.addWorkflowToScheduler(workflow);
      workflowsScheduled++;
    }
    getFileLogger().info(`Workflow scheduler started with ${workflowsScheduled} workflow(s)`);
    this.app.log.info(`Workflow scheduler started with ${workflowsScheduled} workflow(s)`);

    // UNDO-RETENTION-1: enforce the 30-day undo retention. Run once at startup,
    // then periodically. `unref()` so this timer never keeps the event loop (or
    // the e2e harness / before-quit path) alive on its own.
    void this.sweepExpiredUndo();
    this.undoCleanupTimer = setInterval(() => {
      void this.sweepExpiredUndo();
    }, UNDO_CLEANUP_INTERVAL_MS);
    this.undoCleanupTimer.unref?.();

    this.emit('service:status', {
      running: true,
      // Everything executing, jobs and workflows — this is a status
      // broadcast, not a count measured against the `jobs` table.
      activeJobs: this.getRunningIds(),
    });
  }

  /**
   * UNDO-RETENTION-1: delete expired undo rows AND their backup files. The
   * 30-day expiry was previously written but never enforced — `deleteExpired`
   * had no caller and nothing removed the on-disk undo-trash. Runs on a timer
   * (see {@link start}). Best-effort and self-contained: a failure to unlink a
   * single backup is logged and skipped, never throwing into the timer.
   */
  private async sweepExpiredUndo(): Promise<void> {
    let backupPaths: string[];
    try {
      backupPaths = this.repos.undo.purgeExpired();
    } catch (err) {
      getFileLogger().warn('Undo retention sweep: DB purge failed', { err });
      return;
    }
    if (backupPaths.length === 0) return;

    const dirsToTry = new Set<string>();
    let removed = 0;
    for (const backupPath of backupPaths) {
      try {
        await rm(backupPath, { force: true });
        dirsToTry.add(dirname(backupPath));
        removed++;
      } catch (err) {
        getFileLogger().warn('Undo retention sweep: could not remove backup file', {
          backupPath,
          err,
        });
      }
    }

    // Best-effort: prune now-empty run directories under the undo-trash.
    for (const dir of dirsToTry) {
      await rmdir(dir).catch(() => undefined);
    }

    getFileLogger().info(
      `Undo retention sweep: removed ${removed}/${backupPaths.length} expired backup file(s)`,
    );
  }

  /**
   * Run a workflow by ID using WorkflowExecutor. Returns a run ID string.
   * Note: Workflow runs are tracked via logs only (no FK to jobs table).
   */
  runWorkflow(workflowId: string): Promise<string> {
    const workflow = this.repos.workflows.findById(workflowId);
    if (!workflow) {
      return Promise.reject(new Error(`Workflow not found: ${workflowId}`));
    }

    // Prevent duplicate concurrent runs of the same workflow — silent skip
    if (this.runningJobs.has(workflowId)) {
      getFileLogger().info(`Workflow "${workflow.name}" (${workflowId}) skipped: already running`);
      // No run record for workflows (no FK to jobs table)
      this.emit('job:skipped', { jobId: workflowId, reason: 'already-running' });
      return Promise.resolve('');
    }

    const runId = `wf-run-${Date.now()}`;
    // Register BEFORE anything async can interleave: the dedup guard above is
    // only real if a second caller (cron, file watcher, POST /run) finds the
    // entry already there. Two concurrent runs of one Sicherung resolve the
    // same target name, compute the same `<target>.tmp`, and
    // `writePackedArtifact` unconditionally removes that directory at start —
    // wiping the sibling run's half-written archive.
    const abortController = new AbortController();
    const entry = {
      kind: 'workflow' as const,
      runId,
      abortController,
      pauseController: new PauseController(),
    };
    this.runningJobs.set(workflowId, entry);

    // Everything from here to `executor.execute(...)` is synchronous, and all
    // of it can throw: `settings.get` is a better-sqlite3 read that raises on
    // SQLITE_BUSY / a closed or corrupt DB, `resolveAllowedRootsForSync`
    // rejects a malformed allowlist, and the constructor plus the listener
    // wiring are ordinary code. Without this guard the id stayed in the map
    // FOREVER on any of them — every later cron tick hit the dedup check
    // above, logged `job:skipped`, and that Sicherung never ran again until
    // the service was restarted. A permanently disabled backup is a worse
    // outage than the race the registration exists to prevent, so the
    // registration is undone on the way out. Rejected rather than thrown so
    // the cron / watcher callers' `.catch(...)` sees it — a synchronous throw
    // out of this method would escape them entirely.
    try {
      return this.startWorkflowRun(workflow, entry);
    } catch (err) {
      this.runningJobs.delete(workflowId);
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * The registered half of {@link runWorkflow}: builds the executor and hands
   * the run off. Split out so every failure between the registration and the
   * executor taking ownership lands in one `catch` that frees the id again.
   */
  private startWorkflowRun(workflow: Workflow, entry: RunningEntry): Promise<string> {
    const workflowId = workflow.id;
    const { runId, abortController } = entry;
    this.app.log.info({ workflowId, runId }, 'Starting workflow run');

    // SEC-C2: load the user-configured path allowlist from settings.
    // FILE-POLICY-H1 (v0.2.2): use `resolveAllowedRootsForSync` which falls
    // back to `getDefaultAllowedRoots()` on an unset setting, so workflows
    // are also never run without an allowlist enforced.
    const allowedRoots = resolveAllowedRootsForSync(
      this.repos.settings.get('file_path_allowed_roots'),
    );

    // The ledger is injected here and nowhere else: without it the
    // `retention` step refuses every deletion (see WorkflowExecutor).
    const executor = new WorkflowExecutor(allowedRoots, this.repos.backupArtifacts);
    executor.onProgress((event) => {
      this.app.log.info(
        { workflowId, runId, event },
        `Workflow step ${event.stepId} (${event.stepType}): ${event.status}`,
      );
    });
    executor.onFinished((event) => {
      this.app.log.info(
        { workflowId, runId, event },
        `Workflow "${workflow.name}" ${event.success ? 'completed successfully' : 'finished with errors'}`,
      );
    });

    // Forward step-level events to WebSocket clients
    executor.on('step:started', (event: StepStartedEvent) => {
      this.emit('step:started', event);
    });
    executor.on('step:progress', (event: StepProgressEvent) => {
      this.emit('step:progress', event);
    });
    executor.on('step:completed', (event: StepCompletedEvent) => {
      this.emit('step:completed', event);
    });
    executor.on('step:log', (event: StepLogEvent) => {
      this.emit('step:log', event);
      // `step:log` is otherwise live-only: it reaches WebSocket clients and
      // nowhere else. A scheduled overnight workflow has no client attached,
      // so every warning it emitted would be gone by morning — including the
      // two the Sicherung step types lean on to justify NOT failing a run
      // ("no files were backed up", "could not remove an old backup"). A
      // decision that rests on "the user sees a warning" is only as good as
      // the warning surviving the night.
      //
      // Narrow on purpose: warn + error only, to the file logger that already
      // carries every other unattended event in this service. Full workflow
      // log persistence needs a `runs` row that workflows do not have, and is
      // tracked separately.
      if (event.level === 'warn' || event.level === 'error') {
        const context = { workflowId, runId, stepId: event.stepId };
        if (event.level === 'error') {
          getFileLogger().error(`Workflow step ${event.stepId}: ${event.message}`, context);
        } else {
          getFileLogger().warn(`Workflow step ${event.stepId}: ${event.message}`, context);
        }
      }
    });
    executor.on('run:summary', (event: RunSummaryEvent) => {
      this.emit('run:summary', event);
    });

    void executor
      .execute(workflow, runId, abortController.signal)
      .catch((err: unknown) => {
        this.app.log.error({ workflowId, runId, err }, 'Workflow execution error');
      })
      .finally(() => {
        // Frees the id for the next scheduled run — but ONLY if the map still
        // holds THIS run. `stop()` clears the whole map while this promise is
        // still settling, so a shutdown immediately followed by a restart (the
        // e2e harness does exactly that, and so does an Electron relaunch)
        // could otherwise have the stale `.finally` of the old run delete the
        // fresh entry of the new one — leaving a live Sicherung unregistered
        // again, with no dedup, no cancel and no shutdown abort. Identity, not
        // the id: `runId` is `wf-run-<Date.now()>` and two runs a millisecond
        // apart share it.
        if (this.runningJobs.get(workflowId) === entry) {
          this.runningJobs.delete(workflowId);
        }
      });

    return Promise.resolve(runId);
  }

  /**
   * v0.2.3 FEATURE (SystemShutdown trigger): run every enabled job whose
   * trigger list contains a `SystemShutdown` trigger, bounded by a hard
   * deadline. Intended to be called from the Electron main `before-quit`
   * handler BEFORE `stop()` — so the shutdown sync executes a real pass
   * while the scheduler + watchers are still alive.
   *
   * Behaviour:
   *   - Enumerate enabled jobs via `this.repos.jobs.findAll()` and filter
   *     for a SystemShutdown trigger
   *   - Kick each one off via `runJob(jobId)` which already wires up the
   *     abort controller + pause controller
   *   - Await ALL of them concurrently with a Promise.race against the
   *     deadline timeout
   *   - When the deadline hits, abort all still-running shutdown jobs so
   *     the STABILITY-H1 AbortSignal path stops the executor loops at
   *     the next file boundary — nothing is left hanging
   *
   * Returns when every shutdown job has finished (successfully or
   * cancelled-by-deadline). Does NOT throw — any per-job error is logged
   * and does not block the other jobs.
   */
  async runShutdownJobsWithDeadline(deadlineMs: number = 15_000): Promise<void> {
    if (this.stopped) return;

    const allJobs = this.repos.jobs.findAll();
    const shutdownJobs = allJobs.filter(
      (j) => j.enabled && j.triggers.some((t) => t.type === TriggerType.SystemShutdown),
    );

    if (shutdownJobs.length === 0) return;

    this.app.log.info(
      { count: shutdownJobs.length, deadlineMs },
      'Running SystemShutdown jobs before exit',
    );

    // Kick off each shutdown job. `runJob` is synchronous-ish — it creates
    // a Run row, starts the executor via `void this.executeSync(...)`, and
    // returns. The actual completion is tracked via `runningJobs`.
    const runIds: string[] = [];
    for (const job of shutdownJobs) {
      try {
        const runId = this.runJob(job.id);
        runIds.push(runId);
      } catch (err) {
        this.app.log.warn({ jobId: job.id, err }, 'Failed to start SystemShutdown job');
      }
    }

    // Wait for all of them to drain out of `runningJobs`, with the deadline.
    // When a job finishes (success, error, or cancelled), `executeSync`
    // calls `this.runningJobs.delete(job.id)`. Poll every 100 ms — cheap
    // and responsive.
    const startedAt = Date.now();
    const relevantJobIds = new Set(shutdownJobs.map((j) => j.id));
    while (Date.now() - startedAt < deadlineMs) {
      const stillRunning = Array.from(this.runningJobs.keys()).some((id) => relevantJobIds.has(id));
      if (!stillRunning) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // Deadline hit — abort any still-running shutdown jobs. Their
    // AbortSignal paths (STABILITY-H1) stop the executor loops at the
    // next file boundary, so they don't keep Node alive forever.
    this.app.log.warn(
      { runIds, deadlineMs },
      'SystemShutdown deadline exceeded — aborting remaining jobs',
    );
    for (const [jobId, entry] of this.runningJobs) {
      if (!relevantJobIds.has(jobId)) continue;
      entry.abortController.abort();
      try {
        this.repos.runs.markAsFinished(
          entry.runId,
          RunStatus.Cancelled,
          'SystemShutdown deadline exceeded',
        );
      } catch {
        // DB may already be closed in the tail end of shutdown.
      }
    }

    // Brief grace period so the aborted executors have time to exit their
    // current file cleanly before the caller proceeds to `stop()`.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  /**
   * Gracefully stop the scheduler and wait for running jobs to finish.
   */
  stop(): void {
    this.stopped = true;
    getFileLogger().info('Scheduler stopping');
    this.scheduler.stop();

    // UNDO-RETENTION-1: stop the retention sweep timer.
    if (this.undoCleanupTimer) {
      clearInterval(this.undoCleanupTimer);
      this.undoCleanupTimer = undefined;
    }

    // Stop workflow cron tasks
    for (const tasks of this.workflowCronTasks.values()) {
      for (const task of tasks) void task.stop();
    }
    this.workflowCronTasks.clear();

    // Close workflow file watchers
    for (const watchers of this.workflowWatchers.values()) {
      for (const w of watchers) void w.close();
    }
    this.workflowWatchers.clear();

    // Cancel all running jobs AND workflows. Without the workflow half, a
    // Sicherung kept writing its archive through `before-quit` and the run
    // outlived the process that was supposed to own it.
    for (const [jobId, entry] of this.runningJobs) {
      entry.abortController.abort();
      if (entry.kind === 'job') {
        try {
          this.repos.runs.markAsFinished(entry.runId, RunStatus.Cancelled, 'Service stopped');
        } catch {
          // DB may already be closed during shutdown
        }
      }
      this.app.log.info(
        { jobId, runId: entry.runId, kind: entry.kind },
        'Cancelled running job during shutdown',
      );
    }
    this.runningJobs.clear();

    this.emit('service:status', {
      running: false,
      activeJobs: [],
    });
  }

  /**
   * Add a job to the scheduler.
   */
  addJobToScheduler(job: Job): void {
    this.scheduler.addJob(job);
  }

  /**
   * Remove a job from the scheduler.
   */
  removeJobFromScheduler(jobId: string): void {
    this.scheduler.removeJob(jobId);
  }

  /**
   * Add a workflow's triggers (cron + file-watcher) to the scheduler.
   */
  addWorkflowToScheduler(workflow: {
    id: string;
    enabled: boolean;
    triggers: import('@syncvault/core').Trigger[];
    steps: Array<{ type: string; config: Record<string, unknown> }>;
  }): void {
    if (!workflow.enabled) return;
    const tasks: ScheduledTask[] = [];
    const watchers: FSWatcher[] = [];

    for (const trigger of workflow.triggers) {
      if (trigger.type === TriggerType.Schedule) {
        if (!cron.validate(trigger.cron)) continue;
        const task = cron.schedule(trigger.cron, () => {
          void this.runWorkflow(workflow.id).catch((err: unknown) => {
            this.app.log.error({ workflowId: workflow.id, err }, 'Workflow cron trigger error');
          });
        });
        tasks.push(task);
      }

      if (
        trigger.type === TriggerType.FileWatcher ||
        trigger.type === TriggerType.FileAdded ||
        trigger.type === TriggerType.FileDeleted
      ) {
        // Find a local source step to determine the watch path
        const sourceStep = workflow.steps.find(
          (s) => s.type === 'source' && typeof s.config['path'] === 'string',
        );
        const watchPath = sourceStep ? String(sourceStep.config['path']) : '';
        if (!watchPath) continue;

        const debounceMs = trigger.debounceMs ?? 30_000;
        // STABILITY-M6 (v0.2.3): explicit atomic for the workflow watcher too.
        //
        // WATCHER-B1: since S7, a `backup` step's 7z staging tree lives
        // INSIDE this same `source` step's directory, so without `ignored`
        // the Sicherung's own staging churn (marker `add`, hardlink `add`s,
        // a hardlink-bump `change`, the cleanup `unlink`s) fires this exact
        // trigger, and the 30 s debounce is re-armed by the run's own
        // output — the loop never terminates. `isStagingWatchPath` is
        // name-only by design; see its doc comment in `backup.ts`.
        const watcher = watch(watchPath, {
          ignoreInitial: true,
          persistent: true,
          atomic: true,
          ignored: isStagingWatchPath,
        });
        let debounceTimer: ReturnType<typeof setTimeout> | null = null;

        const debouncedRun = (): void => {
          if (debounceTimer !== null) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void this.runWorkflow(workflow.id).catch((err: unknown) => {
              this.app.log.error(
                { workflowId: workflow.id, err },
                'Workflow file-watcher trigger error',
              );
            });
          }, debounceMs);
        };

        if (trigger.type === TriggerType.FileWatcher) {
          watcher.on('add', debouncedRun);
          watcher.on('change', debouncedRun);
          watcher.on('unlink', debouncedRun);
        } else if (trigger.type === TriggerType.FileAdded) {
          watcher.on('add', debouncedRun);
        } else if (trigger.type === TriggerType.FileDeleted) {
          watcher.on('unlink', debouncedRun);
        }

        watcher.on('error', (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          this.app.log.error(
            { workflowId: workflow.id, error: message },
            'Workflow file watcher error',
          );
        });

        watchers.push(watcher);
      }
    }

    if (tasks.length > 0) {
      this.workflowCronTasks.set(workflow.id, tasks);
    }
    if (watchers.length > 0) {
      this.workflowWatchers.set(workflow.id, watchers);
    }
  }

  /**
   * Remove a workflow's triggers from the scheduler.
   */
  removeWorkflowFromScheduler(workflowId: string): void {
    const tasks = this.workflowCronTasks.get(workflowId);
    if (tasks) {
      for (const task of tasks) void task.stop();
      this.workflowCronTasks.delete(workflowId);
    }
    const watchers = this.workflowWatchers.get(workflowId);
    if (watchers) {
      for (const w of watchers) void w.close();
      this.workflowWatchers.delete(workflowId);
    }
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  /**
   * Perf audit (2026-05) C1: build a throttle that coalesces the executor's
   * per-file progress events into the outward `job:progress` stream. Shared
   * by executeSync + executeSyncResume so the two paths can't drift.
   */
  private createProgressThrottle(): ProgressThrottle<SyncProgress> {
    return new ProgressThrottle<SyncProgress>(PROGRESS_THROTTLE_MS, (progress) => {
      this.emit('job:progress', progress);
    });
  }

  private async executeSync(job: Job, run: Run, signal: AbortSignal): Promise<void> {
    // STABILITY-H4 (v0.2.3): file-log buffer lives at function scope so the
    // catch block can flush it too. Previously it was declared inside try
    // and up to 99 completed file-copy entries silently disappeared on any
    // exception path. Same pattern applies to executeSyncResume below.
    const fileLogBuffer: Array<{
      runId: string;
      level: LogLevel;
      message: string;
      filePath: string | null;
      timestamp: number;
    }> = [];
    const flushFileLogBuffer = (): void => {
      if (fileLogBuffer.length === 0) return;
      try {
        this.repos.logs.createMany(fileLogBuffer.splice(0));
      } catch {
        // DB may be closed (service stopped) — swallow.
      }
    };

    // Perf audit (2026-05) H2: buffer per-file undo-backup rows and flush them
    // in a single transaction (UndoRepository.createMany) instead of one
    // implicit WAL transaction per file. Same function-scope + flush-on-exit
    // pattern as fileLogBuffer.
    const undoBuffer: Array<{
      runId: string;
      originalPath: string;
      backupPath: string;
      action: 'overwrite' | 'delete';
      size: number;
      expiresAt: number;
    }> = [];
    const flushUndoBuffer = (): void => {
      if (undoBuffer.length === 0) return;
      try {
        this.repos.undo.createMany(undoBuffer.splice(0));
      } catch (err) {
        // A failed undo flush must NOT abort the run — the backup files are
        // already on disk (same guarantee as the old per-row create, now at
        // batch granularity).
        this.app.log.warn({ err, runId: run.id }, 'Failed to persist undo_items batch');
      }
    };

    // Perf audit (2026-05) C1: function-scoped so the catch block can flush
    // the final progress frame too (same pattern as fileLogBuffer above).
    const progressThrottle = this.createProgressThrottle();

    try {
      if (signal.aborted || this.stopped) {
        this.runningJobs.delete(job.id);
        return;
      }

      this.repos.logs.create({
        runId: run.id,
        level: LogLevel.Info,
        message: `Starting sync for job "${job.name}"`,
        filePath: null,
        timestamp: Date.now(),
      });

      // For local-to-local sync, scan both sides
      const sourceRoot = job.source.type === 'local' ? job.source.path : '';
      const destRoot = job.destination.type === 'local' ? job.destination.path : '';

      if (!sourceRoot || !destRoot) {
        // For FTP/SFTP we would need adapters; for now, only local-to-local is supported
        this.repos.runs.markAsFinished(
          run.id,
          RunStatus.Error,
          'Only local-to-local sync is currently supported',
        );
        this.runningJobs.delete(job.id);
        this.emit('job:error', {
          jobId: job.id,
          runId: run.id,
          error: 'Only local-to-local sync is currently supported',
        });
        return;
      }

      // SEC-C2 (review): enforce path allowlist at run time, not just create time.
      // The schema-level refine catches structural issues at job CREATE time but
      // an attacker who edits the DB directly (or whose config is loaded at run
      // time) bypasses that check.  Validate both roots here before touching FS.
      //
      // FILE-POLICY-H1 (v0.2.2): switched from `parseAllowedRootsFromSettings`
      // (which returned `undefined` = skip allowlist on unset settings) to
      // `resolveAllowedRootsForSync` which falls back to
      // `getDefaultAllowedRoots()` — guarantees an allowlist is always
      // enforced, even on a fresh install with no stored setting.
      const allowedRoots = resolveAllowedRootsForSync(
        this.repos.settings.get('file_path_allowed_roots'),
      );
      try {
        resolveSafePath(sourceRoot, { allowedRoots });
        resolveSafePath(destRoot, { allowedRoots });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Path not allowed by FilePathPolicy';
        this.repos.runs.markAsFinished(run.id, RunStatus.Error, msg);
        this.runningJobs.delete(job.id);
        this.emit('job:error', { jobId: job.id, runId: run.id, error: msg });
        return;
      }

      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      // Scan source
      const scanOptions = {
        includePatterns: job.filters.include,
        excludePatterns: job.filters.exclude,
        minSize: job.filters.minSize,
        maxSize: job.filters.maxSize,
        includeHidden: job.filters.includeHidden,
        // FIND-2: when the job opts into integrity verification, hash every
        // file during the scan so DiffCalculator can use the content hash as
        // authoritative (FUNC-H-01). This catches an in-place edit that keeps
        // the same byte size and mtime — the charter's worst case ("reports
        // success but didn't copy"). Off by default (size+mtime heuristic).
        computeHash: job.options.verifyIntegrity ?? false,
      };

      const sourceTree = await this.scanner.scan(sourceRoot, scanOptions);

      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      // Scan destination. A missing destination directory is the normal
      // state before the first run of a backup, so treat it as an empty
      // tree: the diff then copies everything, and the executor creates the
      // dest dirs per-file via `mkdir(..., { recursive: true })`. A missing
      // SOURCE still fails above (scan(sourceRoot)) — you cannot back up from
      // nothing. This source-strict / dest-lenient asymmetry is intentional
      // and regression-guarded in sync-engine-service.spec.ts. The guard
      // adds no fs write in this validated path, so it opens no new symlink
      // race (audit A-1).
      let destTree: typeof sourceTree;
      if (await pathExists(destRoot)) {
        destTree = await this.scanner.scan(destRoot, scanOptions);
      } else {
        // Empty tree — a direct typed assignment (not a ternary branch) so
        // `new Map()` picks up the FileTree contextual type and stays clear
        // of @typescript-eslint/no-unsafe-assignment.
        destTree = new Map();
      }

      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      // Calculate diff
      const plan = this.diffCalc.calculate(
        sourceTree,
        destTree,
        job.type,
        job.options.conflictStrategy,
        // FIND-1: honour the user's deleteOrphans toggle for one-way sync.
        job.options.deleteOrphans,
      );

      const totalFiles =
        plan.toCopy.length + plan.toDelete.length + plan.toSkip.length + plan.conflicts.length;
      this.repos.runs.updateStats(run.id, { filesScanned: totalFiles });

      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      // Execute the plan
      // STABILITY-H3 (v0.2.3): pass undoDir so the executor actually
      // writes undo backups before overwrites/deletes. Set to undefined
      // when no undoDir is configured — the executor skips the backup
      // step entirely (preserves the pre-v0.2.3 behaviour for callers
      // that haven't migrated yet).
      const executor = new SyncExecutor({
        dryRun: false,
        undoDir: this.undoDir,
        // REL-01: re-validate every per-file write target against the same
        // allowlist the roots were checked against above (defense-in-depth
        // vs a mid-run symlink/junction plant).
        allowedRoots,
        // REL-03: cheap post-write size readback so a silent bad write
        // downgrades the run to a loud Warning instead of a false Success.
        verifyAfterWrite: true,
        // PERF-01: overlap per-file syscall latency to saturate the disk.
        concurrency: SYNC_FILE_CONCURRENCY,
      });

      executor.on('progress', (progress: SyncProgress) => {
        progressThrottle.push(progress);
      });

      // STABILITY-H3 / ENGINE-B2 (v0.2.3): persist undo backups into the
      // undo_items table so the Undo page UI can list + restore them.
      // Before v0.2.3 the executor wrote the backup file to disk but
      // nothing ever inserted the row — the Undo page was a no-op.
      executor.on(
        'undo-backup-created',
        (event: {
          runId: string;
          originalPath: string;
          backupPath: string;
          action: 'overwrite' | 'delete';
          size: number;
        }) => {
          undoBuffer.push({
            runId: event.runId,
            originalPath: event.originalPath,
            backupPath: event.backupPath,
            action: event.action,
            size: event.size,
            // Default retention: 30 days. The UI will later allow users to
            // override via settings, but for v0.2.3 a fixed 30-day window
            // matches the original konzept.md spec (§2.5).
            expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
          });
          if (undoBuffer.length >= 100) {
            flushUndoBuffer();
          }
        },
      );

      // fileLogBuffer + flushFileLogBuffer are declared at function scope
      // above for STABILITY-H4 (catch-block access).

      executor.on('file-copied', (event: { source: string; dest: string; size: number }) => {
        fileLogBuffer.push({
          runId: run.id,
          level: LogLevel.Info,
          message: `${event.source} → ${event.dest}`,
          filePath: event.source,
          timestamp: Date.now(),
        });
        if (fileLogBuffer.length >= 100) {
          this.repos.logs.createMany(fileLogBuffer.splice(0));
        }
      });

      executor.on('file-deleted', (event: { path: string }) => {
        fileLogBuffer.push({
          runId: run.id,
          level: LogLevel.Info,
          // FU3 (audit v0.4.2): log messages stay language-neutral at the
          // service layer so all locales see the same content. Previously
          // "[gelöscht]" leaked German into EN/IT/FR/ES renderings.
          message: `${event.path} (deleted)`,
          filePath: event.path,
          timestamp: Date.now(),
        });
        if (fileLogBuffer.length >= 100) {
          this.repos.logs.createMany(fileLogBuffer.splice(0));
        }
      });

      const entry = this.runningJobs.get(job.id);
      const result = await executor.execute(
        plan,
        sourceRoot,
        destRoot,
        run.id,
        entry?.pauseController,
        signal, // STABILITY-H1 (v0.2.3): executor now honours AbortSignal
      );

      // STABILITY-H4 (v0.2.3): flush remaining file-log buffer BEFORE the
      // abort return. Previously the abort branch returned without flushing,
      // so up to 99 completed file-copy entries silently disappeared from
      // the logs table whenever a run was cancelled mid-way.
      flushFileLogBuffer();
      flushUndoBuffer(); // H2: persist the remaining undo rows in one transaction
      // C1: deliver the final (100 %-complete) progress frame synchronously
      // before job:finished, instead of leaving it to a dropped trailing edge.
      progressThrottle.flush();

      // If cancelled while executing, record the work ACTUALLY done before the
      // abort (REL-05: previously the run row kept its pre-cancel stats, so the
      // disk and the recorded counts disagreed for a backup tool) and return
      // without overwriting the Cancelled status that cancelJob already set —
      // markAsFinished is idempotent (REL-04), so even a race cannot clobber it.
      if (signal.aborted) {
        this.repos.runs.updateStats(run.id, {
          filesScanned: result.filesScanned,
          filesCopied: result.filesCopied,
          filesDeleted: result.filesDeleted,
          filesSkipped: result.filesSkipped,
          bytesTotal: result.bytesTotal,
        });
        this.runningJobs.delete(job.id);
        return;
      }

      // Update run stats
      this.repos.runs.updateStats(run.id, {
        filesScanned: result.filesScanned,
        filesCopied: result.filesCopied,
        filesDeleted: result.filesDeleted,
        filesSkipped: result.filesSkipped,
        bytesTotal: result.bytesTotal,
      });

      // Handle pause
      if (result.paused && result.remainingPlan) {
        // REL-07: snapshot the resolved roots alongside the plan.
        this.repos.runs.markAsPaused(
          run.id,
          serializePausedState(result.remainingPlan, sourceRoot, destRoot),
        );
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Info,
          message: `Job paused: ${result.filesCopied} copied so far, ${result.remainingPlan.toCopy.length + result.remainingPlan.toDelete.length} remaining`,
          filePath: null,
          timestamp: Date.now(),
        });

        getFileLogger().info(
          `Job "${job.name}" paused — ${result.filesCopied} copied, ${result.remainingPlan.toCopy.length} files remaining`,
          { jobId: job.id, runId: run.id },
        );

        this.runningJobs.delete(job.id);
        this.emit('job:paused', { jobId: job.id, runId: run.id });
        return;
      }

      // Determine final status
      const finalStatus = result.errors.length > 0 ? RunStatus.Warning : RunStatus.Success;
      const errorMsg =
        result.errors.length > 0 ? `${result.errors.length} file(s) had errors` : undefined;

      this.repos.runs.markAsFinished(run.id, finalStatus, errorMsg);

      getFileLogger().info(
        `Job "${job.name}" finished: ${finalStatus} — ${result.filesCopied} copied, ${result.filesDeleted} deleted, ${result.filesSkipped} skipped, ${result.errors.length} error(s)`,
        { jobId: job.id, runId: run.id, status: finalStatus },
      );

      // Log errors
      for (const err of result.errors) {
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Error,
          message: err.error,
          filePath: err.path,
          timestamp: Date.now(),
        });
      }

      this.repos.logs.create({
        runId: run.id,
        level: LogLevel.Info,
        message: `Sync completed: ${result.filesCopied} copied, ${result.filesDeleted} deleted, ${result.filesSkipped} skipped`,
        filePath: null,
        timestamp: Date.now(),
      });

      this.runningJobs.delete(job.id);

      this.emit('job:finished', {
        jobId: job.id,
        runId: run.id,
        status: finalStatus,
        result,
      });
    } catch (err: unknown) {
      // If the service has been stopped, the DB may be closed. Silently
      // discard errors that occur after shutdown.
      if (this.stopped) {
        this.runningJobs.delete(job.id);
        // C1: drop any pending progress + kill the throttle timer; the
        // service is going away and there are no clients left to notify.
        progressThrottle.dispose();
        return;
      }

      // STABILITY-H4 (v0.2.3): flush the file-log buffer before the early
      // returns in catch. The buffer is hoisted to function scope so it's
      // visible here.
      flushFileLogBuffer();
      flushUndoBuffer(); // H2
      progressThrottle.flush();

      // If the job was cancelled, don't overwrite the cancelled status
      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      const message = err instanceof Error ? err.message : String(err);

      getFileLogger().error(`Job "${job.name}" failed: ${message}`, {
        jobId: job.id,
        runId: run.id,
      });

      try {
        this.repos.runs.markAsFinished(run.id, RunStatus.Error, message);
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Error,
          message: `Sync failed: ${message}`,
          filePath: null,
          timestamp: Date.now(),
        });
      } catch {
        // DB may be closed; swallow secondary errors
      }

      this.runningJobs.delete(job.id);

      this.emit('job:error', {
        jobId: job.id,
        runId: run.id,
        error: message,
      });
    }
  }

  /**
   * Resume execution of a paused job with the remaining plan.
   * Skips scan/diff — goes straight to executor.
   */
  private async executeSyncResume(
    job: Job,
    run: Run,
    remainingPlan: SyncPlan,
    signal: AbortSignal,
    pauseController: PauseController,
  ): Promise<void> {
    // STABILITY-H4 (v0.2.3): function-scoped file-log buffer, same as
    // executeSync above. Flushed on every exit path including catch.
    const fileLogBuffer: Array<{
      runId: string;
      level: LogLevel;
      message: string;
      filePath: string | null;
      timestamp: number;
    }> = [];
    const flushFileLogBuffer = (): void => {
      if (fileLogBuffer.length === 0) return;
      try {
        this.repos.logs.createMany(fileLogBuffer.splice(0));
      } catch {
        // DB may be closed — swallow.
      }
    };

    // Perf audit (2026-05) H2: same batched undo buffer as executeSync.
    const undoBuffer: Array<{
      runId: string;
      originalPath: string;
      backupPath: string;
      action: 'overwrite' | 'delete';
      size: number;
      expiresAt: number;
    }> = [];
    const flushUndoBuffer = (): void => {
      if (undoBuffer.length === 0) return;
      try {
        this.repos.undo.createMany(undoBuffer.splice(0));
      } catch (err) {
        this.app.log.warn({ err, runId: run.id }, 'Failed to persist undo_items batch (resume)');
      }
    };

    // Perf audit (2026-05) C1: same coalescing as executeSync.
    const progressThrottle = this.createProgressThrottle();

    try {
      const sourceRoot = job.source.type === 'local' ? job.source.path : '';
      const destRoot = job.destination.type === 'local' ? job.destination.path : '';

      // SEC-C2 (review): same runtime allowlist check as executeSync.
      // FILE-POLICY-H1 (v0.2.2): use the safe-default fallback helper.
      const resumeAllowedRoots = resolveAllowedRootsForSync(
        this.repos.settings.get('file_path_allowed_roots'),
      );
      try {
        resolveSafePath(sourceRoot, { allowedRoots: resumeAllowedRoots });
        resolveSafePath(destRoot, { allowedRoots: resumeAllowedRoots });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Path not allowed by FilePathPolicy';
        this.repos.runs.markAsFinished(run.id, RunStatus.Error, msg);
        this.runningJobs.delete(job.id);
        this.emit('job:error', { jobId: job.id, runId: run.id, error: msg });
        return;
      }

      this.repos.logs.create({
        runId: run.id,
        level: LogLevel.Info,
        message: `Resuming sync for job "${job.name}" — ${remainingPlan.toCopy.length} files to copy, ${remainingPlan.toDelete.length} to delete`,
        filePath: null,
        timestamp: Date.now(),
      });

      // STABILITY-H3 (v0.2.3): same undoDir wiring + undo-backup listener
      // as executeSync. Resume keeps the same undo semantics.
      const executor = new SyncExecutor({
        dryRun: false,
        undoDir: this.undoDir,
        allowedRoots: resumeAllowedRoots, // REL-01
        verifyAfterWrite: true, // REL-03
        concurrency: SYNC_FILE_CONCURRENCY, // PERF-01
      });

      executor.on('progress', (progress: SyncProgress) => {
        progressThrottle.push(progress);
      });

      executor.on(
        'undo-backup-created',
        (event: {
          runId: string;
          originalPath: string;
          backupPath: string;
          action: 'overwrite' | 'delete';
          size: number;
        }) => {
          undoBuffer.push({
            runId: event.runId,
            originalPath: event.originalPath,
            backupPath: event.backupPath,
            action: event.action,
            size: event.size,
            expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
          });
          if (undoBuffer.length >= 100) {
            flushUndoBuffer();
          }
        },
      );

      // fileLogBuffer + flushFileLogBuffer are at function scope above
      // (STABILITY-H4).

      executor.on('file-copied', (event: { source: string; dest: string; size: number }) => {
        fileLogBuffer.push({
          runId: run.id,
          level: LogLevel.Info,
          message: `${event.source} → ${event.dest}`,
          filePath: event.source,
          timestamp: Date.now(),
        });
        if (fileLogBuffer.length >= 100) {
          this.repos.logs.createMany(fileLogBuffer.splice(0));
        }
      });

      executor.on('file-deleted', (event: { path: string }) => {
        fileLogBuffer.push({
          runId: run.id,
          level: LogLevel.Info,
          // FU3 (audit v0.4.2): log messages stay language-neutral at the
          // service layer so all locales see the same content. Previously
          // "[gelöscht]" leaked German into EN/IT/FR/ES renderings.
          message: `${event.path} (deleted)`,
          filePath: event.path,
          timestamp: Date.now(),
        });
        if (fileLogBuffer.length >= 100) {
          this.repos.logs.createMany(fileLogBuffer.splice(0));
        }
      });

      const result = await executor.execute(
        remainingPlan,
        sourceRoot,
        destRoot,
        run.id,
        pauseController,
        signal, // STABILITY-H1 (v0.2.3): executor honours AbortSignal here too
      );

      // STABILITY-H4 (v0.2.3): flush before any early return.
      flushFileLogBuffer();
      flushUndoBuffer(); // H2
      progressThrottle.flush(); // C1: final progress frame before job:finished

      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      // Accumulate stats from the resumed run
      const prevCopied = run.filesCopied;
      const prevDeleted = run.filesDeleted;
      const prevSkipped = run.filesSkipped;
      const prevBytes = run.bytesTotal;

      this.repos.runs.updateStats(run.id, {
        filesCopied: prevCopied + result.filesCopied,
        filesDeleted: prevDeleted + result.filesDeleted,
        filesSkipped: prevSkipped + result.filesSkipped,
        bytesTotal: prevBytes + result.bytesTotal,
      });

      // Handle re-pause
      if (result.paused && result.remainingPlan) {
        // REL-07: snapshot the resolved roots alongside the plan.
        this.repos.runs.markAsPaused(
          run.id,
          serializePausedState(result.remainingPlan, sourceRoot, destRoot),
        );
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Info,
          message: `Job paused again: ${prevCopied + result.filesCopied} copied total, ${result.remainingPlan.toCopy.length + result.remainingPlan.toDelete.length} remaining`,
          filePath: null,
          timestamp: Date.now(),
        });
        getFileLogger().info(`Job "${job.name}" paused again`, { jobId: job.id, runId: run.id });
        this.runningJobs.delete(job.id);
        this.emit('job:paused', { jobId: job.id, runId: run.id });
        return;
      }

      const finalStatus = result.errors.length > 0 ? RunStatus.Warning : RunStatus.Success;
      const errorMsg =
        result.errors.length > 0 ? `${result.errors.length} file(s) had errors` : undefined;

      this.repos.runs.markAsFinished(run.id, finalStatus, errorMsg);

      getFileLogger().info(`Job "${job.name}" resumed and finished: ${finalStatus}`, {
        jobId: job.id,
        runId: run.id,
        status: finalStatus,
      });

      for (const err of result.errors) {
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Error,
          message: err.error,
          filePath: err.path,
          timestamp: Date.now(),
        });
      }

      this.repos.logs.create({
        runId: run.id,
        level: LogLevel.Info,
        message: `Sync completed (resumed): ${prevCopied + result.filesCopied} copied total, ${prevDeleted + result.filesDeleted} deleted total`,
        filePath: null,
        timestamp: Date.now(),
      });

      this.runningJobs.delete(job.id);

      // Build a cumulative result so WS consumers see the full run statistics
      // (not just the resumed portion — CODE-H4 fix).
      // errors intentionally not merged — logs table holds the full history; WS payload is display-only
      const cumulativeResult: SyncResult = {
        ...result,
        filesCopied: prevCopied + result.filesCopied,
        filesDeleted: prevDeleted + result.filesDeleted,
        filesSkipped: prevSkipped + result.filesSkipped,
        bytesTotal: prevBytes + result.bytesTotal,
      };

      this.emit('job:finished', {
        jobId: job.id,
        runId: run.id,
        status: finalStatus,
        result: cumulativeResult,
      });
    } catch (err: unknown) {
      // STABILITY-H4 (v0.2.3): flush the file-log buffer before ALL early
      // returns in the catch, including the stopped/aborted branches.
      // Previously any exception lost up to 99 completed file-copy entries.
      if (!this.stopped) {
        flushFileLogBuffer();
        flushUndoBuffer(); // H2
        progressThrottle.flush();
      } else {
        // C1: service going away — drop pending progress + kill the timer.
        progressThrottle.dispose();
      }

      if (this.stopped || signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      getFileLogger().error(`Job "${job.name}" resume failed: ${message}`, {
        jobId: job.id,
        runId: run.id,
      });

      try {
        this.repos.runs.markAsFinished(run.id, RunStatus.Error, message);
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Error,
          message: `Resume failed: ${message}`,
          filePath: null,
          timestamp: Date.now(),
        });
      } catch {
        // DB may be closed
      }

      this.runningJobs.delete(job.id);
      this.emit('job:error', { jobId: job.id, runId: run.id, error: message });
    }
  }
}
