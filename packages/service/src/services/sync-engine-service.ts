// ---------------------------------------------------------------------------
// SyncVault — Sync Engine Service
// Orchestrates sync operations: scheduler, scanner, diff, executor
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import cron from 'node-cron';
import { watch, type FSWatcher } from 'chokidar';
import {
  JobScheduler,
  FileScanner,
  DiffCalculator,
  SyncExecutor,
  WorkflowExecutor,
  RunStatus,
  LogLevel,
  TriggerType,
} from '@syncvault/core';
import type {
  Job,
  Run,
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

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export interface SyncEngineEvents {
  'job:started': [{ jobId: string; runId: string }];
  'job:progress': [SyncProgress];
  'job:finished': [{ jobId: string; runId: string; status: RunStatus; result?: SyncResult }];
  'job:error': [{ jobId: string; runId: string; error: string }];
  'job:skipped': [{ jobId: string; reason: string }];
  'service:status': [{ running: boolean; activeJobs: string[] }];
  'step:started': [StepStartedEvent];
  'step:progress': [StepProgressEvent];
  'step:completed': [StepCompletedEvent];
  'step:log': [StepLogEvent];
  'run:summary': [RunSummaryEvent];
}

// ---------------------------------------------------------------------------
// SyncEngineService
// ---------------------------------------------------------------------------

export class SyncEngineService extends EventEmitter<SyncEngineEvents> {
  private scheduler: JobScheduler;
  private scanner: FileScanner;
  private diffCalc: DiffCalculator;
  private runningJobs: Map<string, { runId: string; abortController: AbortController }>;
  private workflowCronTasks: Map<string, cron.ScheduledTask[]>;
  private workflowWatchers: Map<string, FSWatcher[]>;
  private repos: Repositories;
  private stopped: boolean = false;

  constructor(
    repos: Repositories,
    private app: FastifyInstance,
  ) {
    super();
    this.repos = repos;
    this.scheduler = new JobScheduler();
    this.scanner = new FileScanner();
    this.diffCalc = new DiffCalculator();
    this.runningJobs = new Map();
    this.workflowCronTasks = new Map();
    this.workflowWatchers = new Map();

    // Listen for scheduler trigger events
    this.scheduler.on('job:trigger', (event: JobTriggerEvent) => {
      void this.runJob(event.jobId);
    });

    this.scheduler.on('job:error', (event) => {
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
      this.emit('job:skipped', { jobId, reason: 'already-running' });
      return '';
    }

    // Create a new run record
    const run = this.repos.runs.create({ jobId });
    const abortController = new AbortController();
    this.runningJobs.set(jobId, { runId: run.id, abortController });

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
      throw new Error(`Job "${jobId}" is not running`);
    }

    // Signal abort but do NOT delete from runningJobs here — let executeSync
    // handle cleanup when it detects the aborted signal.  This avoids a race
    // where executeSync might still be between abort-checks and would later
    // overwrite the cancelled status or fail to clean up.
    entry.abortController.abort();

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
   * Get list of currently running job IDs.
   */
  getRunningJobs(): string[] {
    return Array.from(this.runningJobs.keys());
  }

  /**
   * Start the scheduler with all enabled jobs and workflows.
   */
  start(): void {
    const enabledJobs = this.repos.jobs.findEnabled();
    this.scheduler.start(enabledJobs);
    this.app.log.info(`Scheduler started with ${enabledJobs.length} enabled jobs`);

    // Schedule enabled workflows with all trigger types
    const allWorkflows = this.repos.workflows.findAll();
    let workflowsScheduled = 0;
    for (const workflow of allWorkflows) {
      if (!workflow.enabled) continue;
      this.addWorkflowToScheduler(workflow);
      workflowsScheduled++;
    }
    this.app.log.info(`Workflow scheduler started with ${workflowsScheduled} workflow(s)`);

    this.emit('service:status', {
      running: true,
      activeJobs: this.getRunningJobs(),
    });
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
      this.emit('job:skipped', { jobId: workflowId, reason: 'already-running' });
      return Promise.resolve('');
    }

    const runId = `wf-run-${Date.now()}`;
    this.app.log.info({ workflowId, runId }, 'Starting workflow run');

    const executor = new WorkflowExecutor();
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
    });
    executor.on('run:summary', (event: RunSummaryEvent) => {
      this.emit('run:summary', event);
    });

    void executor.execute(workflow, runId).catch((err: unknown) => {
      this.app.log.error({ workflowId, runId, err }, 'Workflow execution error');
    });

    return Promise.resolve(runId);
  }

  /**
   * Gracefully stop the scheduler and wait for running jobs to finish.
   */
  stop(): void {
    this.stopped = true;
    this.scheduler.stop();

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

    // Cancel all running jobs
    for (const [jobId, entry] of this.runningJobs) {
      entry.abortController.abort();
      try {
        this.repos.runs.markAsFinished(entry.runId, RunStatus.Cancelled, 'Service stopped');
      } catch {
        // DB may already be closed during shutdown
      }
      this.app.log.info({ jobId, runId: entry.runId }, 'Cancelled running job during shutdown');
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
    triggers: Array<{ type: string; cron?: string; debounceMs?: number }>;
    steps: Array<{ type: string; config: Record<string, unknown> }>;
  }): void {
    if (!workflow.enabled) return;
    const tasks: cron.ScheduledTask[] = [];
    const watchers: FSWatcher[] = [];

    for (const trigger of workflow.triggers) {
      const triggerType = trigger.type as TriggerType;

      if (triggerType === TriggerType.Schedule && trigger.cron) {
        if (!cron.validate(trigger.cron)) continue;
        const task = cron.schedule(trigger.cron, () => {
          void this.runWorkflow(workflow.id).catch((err: unknown) => {
            this.app.log.error({ workflowId: workflow.id, err }, 'Workflow cron trigger error');
          });
        });
        tasks.push(task);
      }

      if (
        triggerType === TriggerType.FileWatcher ||
        triggerType === TriggerType.FileAdded ||
        triggerType === TriggerType.FileDeleted
      ) {
        // Find a local source step to determine the watch path
        const sourceStep = workflow.steps.find(
          (s) => s.type === 'source' && typeof s.config['path'] === 'string',
        );
        const watchPath = sourceStep ? String(sourceStep.config['path']) : '';
        if (!watchPath) continue;

        const debounceMs = trigger.debounceMs ?? 30_000;
        const watcher = watch(watchPath, { ignoreInitial: true, persistent: true });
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

        if (triggerType === TriggerType.FileWatcher) {
          watcher.on('add', debouncedRun);
          watcher.on('change', debouncedRun);
          watcher.on('unlink', debouncedRun);
        } else if (triggerType === TriggerType.FileAdded) {
          watcher.on('add', debouncedRun);
        } else if (triggerType === TriggerType.FileDeleted) {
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

  private async executeSync(job: Job, run: Run, signal: AbortSignal): Promise<void> {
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
      };

      const sourceTree = await this.scanner.scan(sourceRoot, scanOptions);

      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      // Scan destination
      const destTree = await this.scanner.scan(destRoot, scanOptions);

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
      );

      const totalFiles =
        plan.toCopy.length + plan.toDelete.length + plan.toSkip.length + plan.conflicts.length;
      this.repos.runs.updateStats(run.id, { filesScanned: totalFiles });

      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      // Execute the plan
      const executor = new SyncExecutor({ dryRun: false });

      executor.on('progress', (progress: SyncProgress) => {
        this.emit('job:progress', progress);
      });

      // Buffer per-file logs for batch insert
      const fileLogBuffer: Array<{
        runId: string;
        level: LogLevel;
        message: string;
        filePath: string | null;
        timestamp: number;
      }> = [];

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
          message: `${event.path} [gelöscht]`,
          filePath: event.path,
          timestamp: Date.now(),
        });
        if (fileLogBuffer.length >= 100) {
          this.repos.logs.createMany(fileLogBuffer.splice(0));
        }
      });

      const result = await executor.execute(plan, sourceRoot, destRoot, run.id);

      // If cancelled while executing, clean up and return without overwriting status
      if (signal.aborted) {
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

      // Determine final status
      const finalStatus = result.errors.length > 0 ? RunStatus.Warning : RunStatus.Success;
      const errorMsg =
        result.errors.length > 0 ? `${result.errors.length} file(s) had errors` : undefined;

      this.repos.runs.markAsFinished(run.id, finalStatus, errorMsg);

      // Flush remaining buffered file logs
      if (fileLogBuffer.length > 0) {
        this.repos.logs.createMany(fileLogBuffer.splice(0));
      }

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
        return;
      }

      // If the job was cancelled, don't overwrite the cancelled status
      if (signal.aborted) {
        this.runningJobs.delete(job.id);
        return;
      }

      const message = err instanceof Error ? err.message : String(err);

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
}
