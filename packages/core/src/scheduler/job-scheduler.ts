// ---------------------------------------------------------------------------
// SyncVault — Job Scheduler
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import cron, { type ScheduledTask } from 'node-cron';
import { watch, type FSWatcher } from 'chokidar';
import { TriggerType } from '../models/types.js';
import { isStagingWatchPath } from '../workflow/operations/backup.js';
import type {
  Job,
  ScheduleTrigger,
  FileWatcherTrigger,
  FileAddedTrigger,
  FileDeletedTrigger,
  RunStatus,
} from '../models/types.js';

// ── Event payload types ─────────────────────────────────────────────────────

export interface JobTriggerEvent {
  jobId: string;
  triggerType: TriggerType;
}

export interface JobStartedEvent {
  jobId: string;
  runId: string;
}

export interface JobFinishedEvent {
  jobId: string;
  runId: string;
  status: RunStatus;
}

export interface JobErrorEvent {
  jobId: string;
  error: string;
}

export interface SchedulerEvents {
  'job:trigger': [JobTriggerEvent];
  'job:started': [JobStartedEvent];
  'job:finished': [JobFinishedEvent];
  'job:error': [JobErrorEvent];
  'scheduler:started': [];
  'scheduler:stopped': [];
}

// ── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_DEBOUNCE_MS = 30_000;

// ── Watcher info (tracks debounce timer + watcher) ──────────────────────────

interface WatcherInfo {
  watcher: FSWatcher;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

// ── JobScheduler ────────────────────────────────────────────────────────────

export class JobScheduler extends EventEmitter<SchedulerEvents> {
  private cronTasks: Map<string, ScheduledTask[]> = new Map();
  private watchers: Map<string, WatcherInfo[]> = new Map();
  private running: boolean = false;

  /**
   * Start the scheduler — sets up triggers for all enabled jobs.
   */
  start(jobs: Job[]): void {
    this.running = true;
    this.emit('scheduler:started');

    for (const job of jobs) {
      if (!job.enabled) continue;
      this.scheduleJob(job);
    }

    // CORE-17: system-start fires from here and nowhere else. It used to fire
    // inside scheduleJob, which addJob also calls on every job save — so
    // pressing Save on a job with this trigger ran it.
    for (const job of jobs) {
      if (!job.enabled) continue;
      if (job.triggers.some((t) => t.type === TriggerType.SystemStart)) {
        this.emit('job:trigger', { jobId: job.id, triggerType: TriggerType.SystemStart });
      }
    }
  }

  /**
   * Stop the scheduler — cancel all cron tasks, close all watchers.
   */
  stop(): void {
    // Stop all cron tasks
    for (const tasks of this.cronTasks.values()) {
      for (const task of tasks) {
        void task.stop();
      }
    }
    this.cronTasks.clear();

    // Close all file watchers and clear debounce timers
    for (const watcherInfos of this.watchers.values()) {
      for (const info of watcherInfos) {
        if (info.debounceTimer !== null) {
          clearTimeout(info.debounceTimer);
        }
        void info.watcher.close();
      }
    }
    this.watchers.clear();

    this.running = false;
    this.emit('scheduler:stopped');
  }

  /**
   * Add a single job to the scheduler (e.g., when a new job is created).
   */
  addJob(job: Job): void {
    if (!job.enabled) return;
    this.scheduleJob(job);
  }

  /**
   * Remove a single job from the scheduler.
   */
  removeJob(jobId: string): void {
    // Cancel cron tasks for this job
    const tasks = this.cronTasks.get(jobId);
    if (tasks) {
      for (const task of tasks) {
        void task.stop();
      }
      this.cronTasks.delete(jobId);
    }

    // Close file watchers for this job
    const watcherInfos = this.watchers.get(jobId);
    if (watcherInfos) {
      for (const info of watcherInfos) {
        if (info.debounceTimer !== null) {
          clearTimeout(info.debounceTimer);
        }
        void info.watcher.close();
      }
      this.watchers.delete(jobId);
    }
  }

  /**
   * Check if scheduler is running.
   */
  isRunning(): boolean {
    return this.running;
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  private scheduleJob(job: Job): void {
    for (const trigger of job.triggers) {
      try {
        switch (trigger.type) {
          case TriggerType.Schedule:
            this.setupCronTrigger(job, trigger);
            break;
          case TriggerType.FileWatcher:
            this.setupFileWatcher(job, trigger, ['add', 'change', 'unlink']);
            break;
          case TriggerType.FileAdded:
            this.setupFileWatcher(job, trigger, ['add']);
            break;
          case TriggerType.FileDeleted:
            this.setupFileWatcher(job, trigger, ['unlink']);
            break;
          case TriggerType.SystemStart:
            // Fired once by start() — see CORE-17 there.
            break;
          case TriggerType.SystemShutdown:
            // v0.2.3: shutdown triggers are handled by
            // `SyncEngineService.runShutdownJobsWithDeadline()` during the
            // Electron before-quit flow, NOT by the scheduler. Nothing to
            // set up here — discovering jobs with this trigger is a
            // synchronous DB query at shutdown time.
            break;
          case TriggerType.Manual:
            // Manual triggers are not handled by the scheduler.
            break;
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        this.emit('job:error', { jobId: job.id, error: message });
      }
    }
  }

  private setupCronTrigger(job: Job, trigger: ScheduleTrigger): void {
    if (!cron.validate(trigger.cron)) {
      this.emit('job:error', {
        jobId: job.id,
        error: `Invalid cron expression: ${trigger.cron}`,
      });
      return;
    }

    const task = cron.schedule(trigger.cron, () => {
      this.emit('job:trigger', { jobId: job.id, triggerType: trigger.type });
    });

    const existing = this.cronTasks.get(job.id);
    if (existing) {
      existing.push(task);
    } else {
      this.cronTasks.set(job.id, [task]);
    }
  }

  private setupFileWatcher(
    job: Job,
    trigger: FileWatcherTrigger | FileAddedTrigger | FileDeletedTrigger,
    events: Array<'add' | 'change' | 'unlink'>,
  ): void {
    // Determine the path to watch from the job source
    if (job.source.type !== 'local') {
      this.emit('job:error', {
        jobId: job.id,
        error: 'File watcher trigger requires a local source path',
      });
      return;
    }

    const watchPath = job.source.path;
    const debounceMs = trigger.debounceMs ?? DEFAULT_DEBOUNCE_MS;

    // STABILITY-M6 (v0.2.3): `atomic: true` coalesces an editor's
    // write-tmp-then-rename burst into a single add event. Chokidar's
    // default is true ONLY when `usePolling` is false — making it
    // explicit here is defensive against future default changes.
    //
    // WATCHER-B1: a Sicherung workflow may point a `backup` step at the same
    // folder this job's `source` watches (staging lives INSIDE the source
    // root since S7). Without `ignored`, this job's own watcher re-triggers
    // itself on that OTHER feature's staging churn too. `isStagingWatchPath`
    // is name-only by design — see its doc comment.
    const watcher = watch(watchPath, {
      ignoreInitial: true,
      persistent: true,
      atomic: true,
      ignored: isStagingWatchPath,
    });

    const info: WatcherInfo = {
      watcher,
      debounceTimer: null,
    };

    const debouncedTrigger = (): void => {
      if (info.debounceTimer !== null) {
        clearTimeout(info.debounceTimer);
      }
      info.debounceTimer = setTimeout(() => {
        info.debounceTimer = null;
        this.emit('job:trigger', { jobId: job.id, triggerType: trigger.type });
      }, debounceMs);
    };

    for (const event of events) {
      watcher.on(event, debouncedTrigger);
    }

    watcher.on('error', (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      this.emit('job:error', {
        jobId: job.id,
        error: `File watcher error: ${message}`,
      });
    });

    const existing = this.watchers.get(job.id);
    if (existing) {
      existing.push(info);
    } else {
      this.watchers.set(job.id, [info]);
    }
  }
}
