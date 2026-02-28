// ---------------------------------------------------------------------------
// SyncVault — Sync Engine Service
// Orchestrates sync operations: scheduler, scanner, diff, executor
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import type { FastifyInstance } from 'fastify';
import cron from 'node-cron';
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
import type { Job, Run, SyncProgress, SyncResult, JobTriggerEvent } from '@syncvault/core';
import type { Repositories } from '../server.js';

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export interface SyncEngineEvents {
  'job:started': [{ jobId: string; runId: string }];
  'job:progress': [SyncProgress];
  'job:finished': [{ jobId: string; runId: string; status: RunStatus; result?: SyncResult }];
  'job:error': [{ jobId: string; runId: string; error: string }];
  'service:status': [{ running: boolean; activeJobs: string[] }];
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

    // Prevent duplicate runs of the same job
    if (this.runningJobs.has(jobId)) {
      throw new Error(`Job "${jobId}" is already running`);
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

    entry.abortController.abort();
    this.runningJobs.delete(jobId);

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

    // Schedule enabled workflows with cron triggers
    const allWorkflows = this.repos.workflows.findAll();
    let workflowsScheduled = 0;
    for (const workflow of allWorkflows) {
      if (!workflow.enabled) continue;
      const tasks: cron.ScheduledTask[] = [];
      for (const trigger of workflow.triggers) {
        if (trigger.type === TriggerType.Schedule && trigger.cron) {
          if (!cron.validate(trigger.cron)) continue;
          const task = cron.schedule(trigger.cron, () => {
            void this.runWorkflow(workflow.id).catch((err: unknown) => {
              this.app.log.error({ workflowId: workflow.id, err }, 'Workflow cron trigger error');
            });
          });
          tasks.push(task);
          workflowsScheduled++;
        }
      }
      if (tasks.length > 0) {
        this.workflowCronTasks.set(workflow.id, tasks);
      }
    }
    this.app.log.info(`Workflow scheduler started with ${workflowsScheduled} cron trigger(s)`);

    this.emit('service:status', {
      running: true,
      activeJobs: this.getRunningJobs(),
    });
  }

  /**
   * Run a workflow by ID using WorkflowExecutor. Returns a run ID string.
   */
  runWorkflow(workflowId: string): Promise<string> {
    const workflow = this.repos.workflows.findById(workflowId);
    if (!workflow) {
      return Promise.reject(new Error(`Workflow not found: ${workflowId}`));
    }

    const runId = `wf-run-${Date.now()}`;
    this.app.log.info({ workflowId, runId }, 'Starting workflow run');

    const executor = new WorkflowExecutor();
    executor.onProgress((event) => {
      this.app.log.debug({ event }, 'workflow progress');
    });
    executor.onFinished((event) => {
      this.app.log.info({ event }, 'workflow finished');
    });

    void executor.execute(workflow).catch((err: unknown) => {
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
   * Add a workflow's cron triggers to the scheduler.
   */
  addWorkflowToScheduler(workflow: {
    id: string;
    enabled: boolean;
    triggers: Array<{ type: string; cron?: string }>;
  }): void {
    if (!workflow.enabled) return;
    const tasks: cron.ScheduledTask[] = [];
    for (const trigger of workflow.triggers) {
      if ((trigger.type as TriggerType) === TriggerType.Schedule && trigger.cron) {
        if (!cron.validate(trigger.cron)) continue;
        const task = cron.schedule(trigger.cron, () => {
          void this.runWorkflow(workflow.id).catch((err: unknown) => {
            this.app.log.error({ workflowId: workflow.id, err }, 'Workflow cron trigger error');
          });
        });
        tasks.push(task);
      }
    }
    if (tasks.length > 0) {
      this.workflowCronTasks.set(workflow.id, tasks);
    }
  }

  /**
   * Remove a workflow's cron triggers from the scheduler.
   */
  removeWorkflowFromScheduler(workflowId: string): void {
    const tasks = this.workflowCronTasks.get(workflowId);
    if (tasks) {
      for (const task of tasks) void task.stop();
      this.workflowCronTasks.delete(workflowId);
    }
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private async executeSync(job: Job, run: Run, signal: AbortSignal): Promise<void> {
    try {
      if (signal.aborted || this.stopped) return;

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
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Warn,
          message: 'Only local-to-local sync is currently supported in the service layer',
          filePath: null,
          timestamp: Date.now(),
        });
      }

      if (signal.aborted) return;

      // Scan source
      const scanOptions = {
        includePatterns: job.filters.include,
        excludePatterns: job.filters.exclude,
        minSize: job.filters.minSize,
        maxSize: job.filters.maxSize,
        includeHidden: job.filters.includeHidden,
      };

      const sourceTree = await this.scanner.scan(sourceRoot, scanOptions);

      if (signal.aborted) return;

      // Scan destination
      const destTree = await this.scanner.scan(destRoot, scanOptions);

      if (signal.aborted) return;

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

      if (signal.aborted) return;

      // Execute the plan
      const executor = new SyncExecutor({ dryRun: false });

      executor.on('progress', (progress: SyncProgress) => {
        this.emit('job:progress', progress);
      });

      const result = await executor.execute(plan, sourceRoot, destRoot, run.id);

      if (signal.aborted) return;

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
