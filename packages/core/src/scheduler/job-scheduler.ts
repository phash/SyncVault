// ---------------------------------------------------------------------------
// SyncVault — Job Scheduler
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import cron, { type ScheduledTask } from 'node-cron';
import type { FSWatcher } from 'chokidar';
import { TriggerType } from '../models/types.js';
import { createJobWatchIgnore } from './watch-ignore.js';
import {
  isNetworkPath,
  watchSourceRoots,
  watchableRoot,
  WATCH_ON_NETWORK_SHARE_CODE,
  type WatchRootResolver,
} from './watch-roots.js';
import { lateRunCronOptions } from './cron-options.js';
import { startDstGapGuard, type DstGapGuard } from './dst-gap.js';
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
  /**
   * Review C1/D1: a stable code for refusals the service records as a run
   * (`WATCH_ON_NETWORK_SHARE`: a file-change trigger on a share folder).
   */
  code?: string;
}

/**
 * A planned run that did not start: its timer fired so late that the slot
 * was given up (review 2026-11-12 #8). Emitted once per missed slot.
 */
export interface JobMissedEvent {
  jobId: string;
  scheduledFor: Date;
}

export interface SchedulerEvents {
  'job:trigger': [JobTriggerEvent];
  'job:missed': [JobMissedEvent];
  'job:started': [JobStartedEvent];
  'job:finished': [JobFinishedEvent];
  'job:error': [JobErrorEvent];
  'scheduler:started': [];
  'scheduler:stopped': [];
}

// ── Constants ───────────────────────────────────────────────────────────────

const DEFAULT_DEBOUNCE_MS = 30_000;

type FileEventTrigger = FileWatcherTrigger | FileAddedTrigger | FileDeletedTrigger;
type WatchEvent = 'add' | 'change' | 'unlink';

/** The file events a trigger type stands for. */
const WATCH_EVENTS: Readonly<Record<FileEventTrigger['type'], readonly WatchEvent[]>> = {
  [TriggerType.FileWatcher]: ['add', 'change', 'unlink'],
  [TriggerType.FileAdded]: ['add'],
  [TriggerType.FileDeleted]: ['unlink'],
};

// ── Watcher info (tracks debounce timer + watcher) ──────────────────────────

interface WatcherInfo {
  watcher: FSWatcher;
  debounceTimer: ReturnType<typeof setTimeout> | null;
}

// ── JobScheduler ────────────────────────────────────────────────────────────

export class JobScheduler extends EventEmitter<SchedulerEvents> {
  private cronTasks: Map<string, ScheduledTask[]> = new Map();
  /** #71: one spring-forward guard per schedule trigger, kept beside its task. */
  private dstGuards: Map<string, DstGapGuard[]> = new Map();
  private watchers: Map<string, WatcherInfo[]> = new Map();
  private running: boolean = false;
  /**
   * Review N1: a watch root is resolved asynchronously; the watcher is put
   * on only if the job's generation is still the one that asked (a removal
   * or a stop in between bumps it).
   */
  private watchGeneration: Map<string, number> = new Map();
  private generationCounter = 0;
  private pendingWatchSetups: Set<Promise<void>> = new Set();
  private readonly resolveWatchRoot: WatchRootResolver | undefined;

  constructor(options: { resolveWatchRoot?: WatchRootResolver } = {}) {
    super();
    this.resolveWatchRoot = options.resolveWatchRoot;
  }

  /** Resolves once every watch root asked for so far is resolved and set up (tests). */
  async watchersSettled(): Promise<void> {
    while (this.pendingWatchSetups.size > 0) {
      await Promise.all([...this.pendingWatchSetups]);
    }
  }

  /**
   * Start the scheduler — sets up triggers for all enabled jobs.
   *
   * `fireSystemStart: false` (review 2026-11-12 #73) schedules everything but
   * fires no system-start trigger: the app restarts its engine after a config
   * restore, and system start happens once per process.
   */
  start(jobs: Job[], { fireSystemStart = true }: { fireSystemStart?: boolean } = {}): void {
    this.running = true;
    this.emit('scheduler:started');

    for (const job of jobs) {
      if (!job.enabled) continue;
      this.scheduleJob(job);
    }

    // CORE-17: system-start fires from here and nowhere else. It used to fire
    // inside scheduleJob, which addJob also calls on every job save — so
    // pressing Save on a job with this trigger ran it. #73: and once per
    // process — not again when the app restarts its engine.
    if (!fireSystemStart) return;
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
    // Stop all cron tasks. Review 2026-11-12 #104: `destroy`, not `stop` —
    // only that removes the task from node-cron's module-level registry.
    for (const tasks of this.cronTasks.values()) {
      for (const task of tasks) {
        void task.destroy();
      }
    }
    this.cronTasks.clear();
    for (const guards of this.dstGuards.values()) {
      for (const guard of guards) guard.stop();
    }
    this.dstGuards.clear();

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
    this.watchGeneration.clear();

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
        void task.destroy(); // #104: leaves node-cron's registry too
      }
      this.cronTasks.delete(jobId);
    }
    for (const guard of this.dstGuards.get(jobId) ?? []) guard.stop();
    this.dstGuards.delete(jobId);

    this.watchGeneration.delete(jobId); // N1: a pending resolution is dropped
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
   * Whether a file-watcher trigger of this job is waiting out its debounce —
   * a change that `removeJob` would drop with the timer.
   */
  hasPendingTrigger(jobId: string): boolean {
    return (this.watchers.get(jobId) ?? []).some((info) => info.debounceTimer !== null);
  }

  /**
   * Check if scheduler is running.
   */
  isRunning(): boolean {
    return this.running;
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  private scheduleJob(job: Job): void {
    // Review 2026-11-12 #20: the file-event triggers of a job share ONE
    // watcher. One per trigger meant the builder's default job (changed +
    // added) walked its source tree twice at every start and started twice
    // per added file — the second start was recorded as a "skipped" run.
    const fileTriggers: FileEventTrigger[] = [];
    for (const trigger of job.triggers) {
      try {
        switch (trigger.type) {
          case TriggerType.Schedule:
            this.setupCronTrigger(job, trigger);
            break;
          case TriggerType.FileWatcher:
          case TriggerType.FileAdded:
          case TriggerType.FileDeleted:
            fileTriggers.push(trigger);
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

    if (fileTriggers.length === 0) return;
    try {
      this.setupFileWatcher(job, fileTriggers);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.emit('job:error', { jobId: job.id, error: message });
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

    // Review 2026-11-12 #71: the spring-forward guard (created below, once
    // the task exists), looked at again on every run of the task.
    // Filled in once the task exists; the task's callbacks re-arm it.
    const dst: { guard?: DstGapGuard } = {};

    // Review 2026-11-12 #8: a timer that fires late (sleep, a busy process)
    // still runs its most recent slot — see `cron-options.ts`.
    const task = cron.schedule(
      trigger.cron,
      () => {
        dst.guard?.rearm();
        this.emit('job:trigger', { jobId: job.id, triggerType: trigger.type });
      },
      lateRunCronOptions(),
    );
    // A slot that was given up all the same is reported, never dropped
    // silently (node-cron only prints a console warning nobody sees).
    task.on('execution:missed', (context) => {
      dst.guard?.rearm();
      this.emit('job:missed', { jobId: job.id, scheduledFor: context.date });
    });

    // #71: a slot in the spring-forward gap (02:00 on the last Sunday of
    // March in Germany) is dropped by node-cron without a word. The guard
    // runs it once at the moment of the jump.
    const guard = startDstGapGuard(trigger.cron, {
      onSlot: () => this.emit('job:trigger', { jobId: job.id, triggerType: trigger.type }),
      onMissed: (slot) => this.emit('job:missed', { jobId: job.id, scheduledFor: slot }),
      nextRegularRun: () => task.getNextRuns(1)[0],
    });
    dst.guard = guard;

    const existing = this.cronTasks.get(job.id);
    if (existing) {
      existing.push(task);
    } else {
      this.cronTasks.set(job.id, [task]);
    }
    const guards = this.dstGuards.get(job.id);
    if (guards) guards.push(guard);
    else this.dstGuards.set(job.id, [guard]);
  }

  /** One watcher for all file-event triggers of `job` (at least one). */
  private setupFileWatcher(job: Job, triggers: FileEventTrigger[]): void {
    // Determine the path to watch from the job source
    if (job.source.type !== 'local') {
      this.emit('job:error', {
        jobId: job.id,
        error: 'File watcher trigger requires a local source path',
      });
      return;
    }

    const watchPath = job.source.path;
    // WP10 10c: a watcher keeps an SMB session open for good, and nobody
    // connected it with the share's credentials — Windows would log on as
    // the computer account. Network shares run on a schedule instead.
    if (isNetworkPath(watchPath)) {
      this.emit('job:error', {
        jobId: job.id,
        error:
          'File watcher triggers are not supported on a network share — use a schedule for this job',
        code: WATCH_ON_NETWORK_SHARE_CODE,
      });
      return;
    }
    // Review A2: a local folder that is a link onto a share (or one the path
    // policy refuses) is not watched either — chokidar would follow it.
    // Review N1: resolved asynchronously — a sleeping NAS must not block the
    // event loop (the Electron main process in embedded mode).
    const generation = ++this.generationCounter;
    this.watchGeneration.set(job.id, generation);
    const setup = watchableRoot(watchPath, this.resolveWatchRoot)
      .then((real) => {
        if (this.watchGeneration.get(job.id) !== generation) return;
        if (real === null) {
          this.emit('job:error', {
            jobId: job.id,
            error:
              'File watcher trigger: the source folder leads onto a network share or cannot be checked — it is not watched; use a schedule for this job',
            code: WATCH_ON_NETWORK_SHARE_CODE,
          });
          return;
        }
        this.startFileWatcher(job, triggers, watchPath, real);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.emit('job:error', { jobId: job.id, error: message });
      })
      .finally(() => {
        this.pendingWatchSetups.delete(setup);
      });
    this.pendingWatchSetups.add(setup);
  }

  /** The watcher itself, once `watchPath` is known to resolve to `real`. */
  private startFileWatcher(
    job: Job,
    triggers: FileEventTrigger[],
    watchPath: string,
    real: string,
  ): void {
    // The union of what the triggers ask for, and the shortest of their
    // waiting times. The trigger type is only logged; the first one stands
    // for the group.
    const events = new Set<WatchEvent>(triggers.flatMap((t) => WATCH_EVENTS[t.type]));
    const debounceMs = Math.min(...triggers.map((t) => t.debounceMs ?? DEFAULT_DEBOUNCE_MS));
    const triggerType = triggers[0]?.type ?? TriggerType.FileWatcher;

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
    //
    // Review 2026-11-12 #33: and everything else the scanner skips — hidden
    // entries, excluded files, the executor's temp files. Each of those
    // started a full scan of both trees that copied nothing.
    // #23: links are not followed — the scanner does not follow them either,
    // and chokidar walked and watched every file behind a junction. A source
    // folder that is ITSELF a link is watched under its real path
    // (`watchSourceRoots`) — the sync follows it, so the watcher must too.
    const watcher = watchSourceRoots(
      watchPath,
      {
        ignoreInitial: true,
        persistent: true,
        atomic: true,
        followSymlinks: false,
      },
      (root) => createJobWatchIgnore(root, job.filters),
      new Map([[watchPath, real]]),
    );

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
        this.emit('job:trigger', { jobId: job.id, triggerType });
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
