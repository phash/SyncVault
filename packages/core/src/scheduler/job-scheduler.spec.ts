import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import cron, { type ScheduledTask, type TaskFn } from 'node-cron';
import type { Job, Trigger, ScheduleTrigger, FileWatcherTrigger } from '../models/types.js';
import { JobType, ConflictStrategy, TriggerType } from '../models/types.js';
import { JobScheduler } from './job-scheduler.js';
import { MISSED_RUN_TOLERANCE_MS } from './cron-options.js';
// Event types available from './job-scheduler.js' if needed

// ── Mock chokidar ───────────────────────────────────────────────────────────

// Create a mock watcher factory that returns controllable EventEmitter-like objects
const mockWatcherInstances: MockWatcher[] = [];

interface MockWatcher {
  on: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  handlers: Map<string, Array<(...args: unknown[]) => void>>;
  emit(event: string, ...args: unknown[]): void;
}

function createMockWatcher(): MockWatcher {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  const watcher: MockWatcher = {
    handlers,
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const existing = handlers.get(event);
      if (existing) {
        existing.push(handler);
      } else {
        handlers.set(event, [handler]);
      }
      return watcher;
    }),
    close: vi.fn(() => Promise.resolve()),
    emit(event: string, ...args: unknown[]) {
      const eventHandlers = handlers.get(event);
      if (eventHandlers) {
        for (const h of eventHandlers) {
          h(...args);
        }
      }
    },
  };

  mockWatcherInstances.push(watcher);
  return watcher;
}

vi.mock('chokidar', () => ({
  watch: vi.fn(() => createMockWatcher()),
  FSWatcher: vi.fn(),
}));

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    name: 'Test Job',
    description: 'A test job',
    type: JobType.Backup,
    source: { type: 'local' as const, path: '/source/dir' },
    destination: { type: 'local' as const, path: '/dest/dir' },
    triggers: [],
    filters: {},
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function cronTrigger(cronExpr: string = '*/5 * * * *'): ScheduleTrigger {
  return { type: TriggerType.Schedule, cron: cronExpr };
}

function fileWatcherTrigger(debounceMs?: number): FileWatcherTrigger {
  return { type: TriggerType.FileWatcher, debounceMs };
}

function fileAddedTrigger(debounceMs?: number): Trigger {
  return { type: TriggerType.FileAdded, debounceMs };
}

function fileDeletedTrigger(debounceMs?: number): Trigger {
  return { type: TriggerType.FileDeleted, debounceMs };
}

function systemStartTrigger(): Trigger {
  return { type: TriggerType.SystemStart };
}

function manualTrigger(): Trigger {
  return { type: TriggerType.Manual };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('JobScheduler', () => {
  let scheduler: JobScheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    mockWatcherInstances.length = 0;
    scheduler = new JobScheduler();
  });

  afterEach(() => {
    if (scheduler.isRunning()) {
      scheduler.stop();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // ── Start / Stop ────────────────────────────────────────────────────────

  it('should emit scheduler:started when started with empty jobs', async () => {
    const handler = vi.fn();
    scheduler.on('scheduler:started', handler);

    scheduler.start([]);
    await scheduler.watchersSettled();

    expect(handler).toHaveBeenCalledOnce();
    expect(scheduler.isRunning()).toBe(true);
  });

  it('should emit scheduler:stopped and clean up all tasks on stop', async () => {
    const stoppedHandler = vi.fn();
    scheduler.on('scheduler:stopped', stoppedHandler);

    const job = makeJob({ triggers: [cronTrigger()] });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    scheduler.stop();

    expect(stoppedHandler).toHaveBeenCalledOnce();
    expect(scheduler.isRunning()).toBe(false);
  });

  it('isRunning() reflects state correctly', async () => {
    expect(scheduler.isRunning()).toBe(false);

    scheduler.start([]);
    await scheduler.watchersSettled();
    expect(scheduler.isRunning()).toBe(true);

    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
  });

  // ── Cron triggers ────────────────────────────────────────────────────────

  it('should create cron task when adding job with cron trigger', async () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');

    const job = makeJob({ triggers: [cronTrigger('*/10 * * * *')] });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(scheduleSpy).toHaveBeenCalledWith(
      '*/10 * * * *',
      expect.any(Function),
      // Review 2026-11-12 #8: without this a timer that fires late drops the run.
      expect.objectContaining({ missedExecutionTolerance: MISSED_RUN_TOLERANCE_MS }),
    );
    expect(MISSED_RUN_TOLERANCE_MS).toBeGreaterThan(60 * 60 * 1000);
  });

  it('should emit job:trigger when cron fires', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    // Capture the callback passed to cron.schedule
    let cronCallback: TaskFn | undefined;
    vi.spyOn(cron, 'schedule').mockImplementation((_expr: string, callback: TaskFn | string) => {
      if (typeof callback === 'function') cronCallback = callback;
      return {
        start: vi.fn(),
        stop: vi.fn(),
        destroy: vi.fn(),
        now: vi.fn(),
        // Provide minimal EventEmitter stubs
        addListener: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        off: vi.fn(),
        removeAllListeners: vi.fn(),
        setMaxListeners: vi.fn(),
        getMaxListeners: vi.fn(),
        listeners: vi.fn(),
        rawListeners: vi.fn(),
        emit: vi.fn(),
        listenerCount: vi.fn(),
        prependListener: vi.fn(),
        prependOnceListener: vi.fn(),
        eventNames: vi.fn(),
      } as unknown as ScheduledTask;
    });

    const job = makeJob({ id: 'cron-job', triggers: [cronTrigger()] });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(cronCallback).toBeDefined();
    const now = new Date();
    cronCallback?.({ date: now, dateLocalIso: now.toISOString(), triggeredAt: now });

    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'cron-job',
      triggerType: 'schedule',
    });
  });

  it('should emit job:error for invalid cron expression', async () => {
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const job = makeJob({
      id: 'bad-cron',
      triggers: [cronTrigger('not-a-cron')],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'bad-cron',
        error: expect.stringContaining('Invalid cron expression'),
      }),
    );
  });

  it('should emit job:error when cron trigger has an invalid cron expression', async () => {
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const trigger: Trigger = { type: TriggerType.Schedule, cron: 'not-valid-cron' };
    const job = makeJob({ id: 'bad-cron', triggers: [trigger] });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'bad-cron',
        error: expect.stringContaining('Invalid cron expression'),
      }),
    );
  });

  it('should cancel cron task when removing job', async () => {
    const mockDestroy = vi.fn();
    vi.spyOn(cron, 'schedule').mockReturnValue({
      start: vi.fn(),
      stop: vi.fn(),
      destroy: mockDestroy,
      now: vi.fn(),
      addListener: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
      off: vi.fn(),
      removeAllListeners: vi.fn(),
      setMaxListeners: vi.fn(),
      getMaxListeners: vi.fn(),
      listeners: vi.fn(),
      rawListeners: vi.fn(),
      emit: vi.fn(),
      listenerCount: vi.fn(),
      prependListener: vi.fn(),
      prependOnceListener: vi.fn(),
      eventNames: vi.fn(),
    } as unknown as ScheduledTask);

    const job = makeJob({ id: 'remove-me', triggers: [cronTrigger()] });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    scheduler.removeJob('remove-me');

    expect(mockDestroy).toHaveBeenCalledOnce();
  });

  // ── File watcher triggers ────────────────────────────────────────────────

  it('should set up file watcher on source path', async () => {
    const { watch: mockWatch } = await import('chokidar');

    const job = makeJob({
      id: 'watch-job',
      source: { type: 'local', path: '/watch/path' },
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(mockWatch).toHaveBeenCalledWith('/watch/path', {
      ignoreInitial: true,
      persistent: true,
      // STABILITY-M6 (v0.2.3): explicit atomic flag to coalesce
      // editor tmp-rename bursts into one event.
      atomic: true,
      // WATCHER-B1: this options-object assertion is necessarily weak on its
      // own (it would pass even with a wrong or inert `ignored` value) — the
      // behavioural proof that it actually filters real events, without
      // over-filtering, is `job-scheduler.real-watch.spec.ts`. Since review
      // 2026-11-12 #33 it ignores everything the scanner skips
      // (`watch-ignore.spec.ts`); #23: links are not followed.
      followSymlinks: false,
      ignored: expect.any(Function),
    });
  });

  it('should debounce file watcher events (default 30s)', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'debounce-job',
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    const watcher = mockWatcherInstances[0]!;

    // Simulate rapid file changes
    watcher.emit('add', '/watch/path/file1.txt');
    watcher.emit('change', '/watch/path/file2.txt');
    watcher.emit('add', '/watch/path/file3.txt');

    // Not yet triggered (debounce not elapsed)
    expect(triggerHandler).not.toHaveBeenCalled();

    // Advance past debounce (default 30s)
    vi.advanceTimersByTime(30_000);

    // Now should have triggered once
    expect(triggerHandler).toHaveBeenCalledOnce();
    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'debounce-job',
      triggerType: 'file-watcher',
    });
  });

  // Review of fix run 4: an edit re-registers the triggers; the service must
  // know a change was waiting out its debounce, or it is lost with the timer.
  it('hasPendingTrigger tells whether a watcher debounce is armed', async () => {
    const job = makeJob({ id: 'pending-job', triggers: [fileWatcherTrigger()] });
    scheduler.start([job]);
    await scheduler.watchersSettled();
    expect(scheduler.hasPendingTrigger('pending-job')).toBe(false);
    mockWatcherInstances[0]!.emit('change', '/watch/path/file.txt');
    expect(scheduler.hasPendingTrigger('pending-job')).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(scheduler.hasPendingTrigger('pending-job')).toBe(false);
    expect(scheduler.hasPendingTrigger('unknown')).toBe(false);
  });

  it('should use custom debounce value from trigger', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'custom-debounce',
      triggers: [fileWatcherTrigger(5000)],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    const watcher = mockWatcherInstances[0]!;
    watcher.emit('change', '/watch/path/file.txt');

    // Not triggered before custom debounce
    vi.advanceTimersByTime(4999);
    expect(triggerHandler).not.toHaveBeenCalled();

    // Triggered after custom debounce
    vi.advanceTimersByTime(1);
    expect(triggerHandler).toHaveBeenCalledOnce();
  });

  it('should only fire one trigger after rapid changes within debounce window', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'rapid-changes',
      triggers: [fileWatcherTrigger(1000)],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    const watcher = mockWatcherInstances[0]!;

    // Rapid changes at different intervals, all within debounce window
    watcher.emit('add', 'file1.txt');
    vi.advanceTimersByTime(200);
    watcher.emit('change', 'file2.txt');
    vi.advanceTimersByTime(200);
    watcher.emit('unlink', 'file3.txt');
    vi.advanceTimersByTime(200);
    watcher.emit('add', 'file4.txt');

    // Not yet triggered
    expect(triggerHandler).not.toHaveBeenCalled();

    // Advance past debounce from last event
    vi.advanceTimersByTime(1000);

    // Only one trigger
    expect(triggerHandler).toHaveBeenCalledOnce();
  });

  it('should close file watcher when removing job', async () => {
    const job = makeJob({
      id: 'close-watcher',
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    const watcher = mockWatcherInstances[0]!;

    scheduler.removeJob('close-watcher');

    expect(watcher.close).toHaveBeenCalledOnce();
  });

  it('should emit job:error if file watcher source is not local', async () => {
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const job = makeJob({
      id: 'remote-watch',
      source: { type: 'unsupported', adapter: 'ftp' },
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'remote-watch',
        error: expect.stringContaining('local source path'),
      }),
    );
  });

  // WP10 10c: a watcher holds the folder open for good — on a network share
  // that is an SMB session nobody connected with credentials, i.e. the
  // computer account's NTLM logon at the server. Refused, loudly.
  it('never watches a network share; says so as a job error', async () => {
    const { watch } = await import('chokidar');
    vi.mocked(watch).mockClear();
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const job = makeJob({
      id: 'unc-watch',
      source: { type: 'local', path: '\\\\nas\\daten\\praxis' },
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(watch).not.toHaveBeenCalled();
    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'unc-watch',
        error: expect.stringContaining('network share'),
        code: 'WATCH_ON_NETWORK_SHARE',
      }),
    );
  });

  // ── System start triggers ────────────────────────────────────────────────

  it('should emit job:trigger immediately for system-start trigger on start', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'startup-job',
      triggers: [systemStartTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'startup-job',
      triggerType: 'system-start',
    });
  });

  // CORE-17: addJob runs on every job save (create AND edit). Firing the
  // system-start trigger there ran the job each time the user pressed Save.
  it('does NOT fire a system-start trigger when a job is added or re-saved', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    scheduler.start([]);
    await scheduler.watchersSettled();

    const job = makeJob({
      id: 'added-startup',
      triggers: [systemStartTrigger()],
    });
    scheduler.addJob(job);
    await scheduler.watchersSettled();
    scheduler.removeJob(job.id);
    scheduler.addJob(job);
    await scheduler.watchersSettled();

    expect(triggerHandler).not.toHaveBeenCalled();
  });

  it('fires system-start once per start(), not once per scheduleJob', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    scheduler.start([makeJob({ id: 'boot', triggers: [systemStartTrigger()] })]);
    await scheduler.watchersSettled();

    expect(triggerHandler).toHaveBeenCalledTimes(1);
  });

  // Review 2026-11-12 #73: a restart after a config restore must not run
  // every system-start job again.
  it('fires no system-start with fireSystemStart: false, but still schedules', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);
    const job = makeJob({ id: 'boot', triggers: [systemStartTrigger(), cronTrigger()] });
    scheduler.start([job]);
    await scheduler.watchersSettled();
    expect(triggerHandler).toHaveBeenCalledTimes(1);
    scheduler.stop();
    const schedule = vi.spyOn(cron, 'schedule');

    scheduler.start([job], { fireSystemStart: false });
    await scheduler.watchersSettled();

    expect(triggerHandler).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalled();
    schedule.mockRestore();
  });

  // CORE-18: drive-connect was accepted by the schema but never wired to
  // anything. A stored trigger from an older version must not throw.
  it('ignores a legacy drive-connect trigger loaded from an old database', async () => {
    const triggerHandler = vi.fn();
    const errorHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);
    scheduler.on('job:error', errorHandler);
    const legacy: unknown = { type: 'drive-connect' };
    const job = makeJob({ id: 'legacy' });
    Object.assign(job, { triggers: [legacy] });

    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(triggerHandler).not.toHaveBeenCalled();
    expect(errorHandler).not.toHaveBeenCalled();
  });

  // ── Disabled jobs ────────────────────────────────────────────────────────

  it('should not schedule disabled jobs on start', async () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'disabled-job',
      enabled: false,
      triggers: [cronTrigger(), systemStartTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(scheduleSpy).not.toHaveBeenCalled();
    // Should not trigger system-start for disabled job either
    expect(triggerHandler).not.toHaveBeenCalled();
  });

  it('should not schedule disabled jobs via addJob', async () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');

    scheduler.start([]);
    await scheduler.watchersSettled();

    const job = makeJob({
      id: 'disabled-add',
      enabled: false,
      triggers: [cronTrigger()],
    });
    scheduler.addJob(job);
    await scheduler.watchersSettled();

    expect(scheduleSpy).not.toHaveBeenCalled();
  });

  // ── Multiple triggers per job ─────────────────────────────────────────────

  it('should set up all triggers for a job with multiple triggers', async () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'multi-trigger',
      triggers: [cronTrigger(), systemStartTrigger(), fileWatcherTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    // Cron task should be created
    expect(scheduleSpy).toHaveBeenCalledOnce();
    // System start should fire immediately
    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'multi-trigger',
      triggerType: 'system-start',
    });
    // File watcher should be set up
    expect(mockWatcherInstances).toHaveLength(1);
  });

  // ── Robustness: errors in one job don't prevent others ────────────────────

  it('should continue scheduling other jobs if one job trigger fails', async () => {
    const triggerHandler = vi.fn();
    const errorHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);
    scheduler.on('job:error', errorHandler);

    const badJob = makeJob({
      id: 'bad-job',
      triggers: [cronTrigger('invalid-cron')],
    });

    const goodJob = makeJob({
      id: 'good-job',
      triggers: [systemStartTrigger()],
    });

    scheduler.start([badJob, goodJob]);
    await scheduler.watchersSettled();

    // Bad job should emit error
    expect(errorHandler).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'bad-job' }));

    // Good job should still trigger
    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'good-job',
      triggerType: 'system-start',
    });
  });

  // ── Manual triggers ───────────────────────────────────────────────────────

  it('should not set up anything for manual triggers', async () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'manual-job',
      triggers: [manualTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    expect(scheduleSpy).not.toHaveBeenCalled();
    expect(triggerHandler).not.toHaveBeenCalled();
    expect(mockWatcherInstances).toHaveLength(0);
  });

  // ── Stop cleans up everything ─────────────────────────────────────────────

  it('should stop all cron tasks and close all watchers on stop', async () => {
    const mockDestroy = vi.fn();
    vi.spyOn(cron, 'schedule').mockReturnValue({
      start: vi.fn(),
      stop: vi.fn(),
      destroy: mockDestroy,
      now: vi.fn(),
      addListener: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
      off: vi.fn(),
      removeAllListeners: vi.fn(),
      setMaxListeners: vi.fn(),
      getMaxListeners: vi.fn(),
      listeners: vi.fn(),
      rawListeners: vi.fn(),
      emit: vi.fn(),
      listenerCount: vi.fn(),
      prependListener: vi.fn(),
      prependOnceListener: vi.fn(),
      eventNames: vi.fn(),
    } as unknown as ScheduledTask);

    const cronJob = makeJob({
      id: 'cron-cleanup',
      triggers: [cronTrigger()],
    });
    const watchJob = makeJob({
      id: 'watch-cleanup',
      triggers: [fileWatcherTrigger()],
    });

    scheduler.start([cronJob, watchJob]);
    await scheduler.watchersSettled();

    const watcher = mockWatcherInstances[0]!;

    scheduler.stop();

    expect(mockDestroy).toHaveBeenCalledOnce();
    expect(watcher.close).toHaveBeenCalledOnce();
  });

  it('should clear debounce timers on stop', async () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'debounce-cleanup',
      triggers: [fileWatcherTrigger(5000)],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    const watcher = mockWatcherInstances[0]!;

    // Trigger a change to start the debounce timer
    watcher.emit('change', 'file.txt');

    // Stop before debounce fires
    scheduler.stop();

    // Advance past the debounce
    vi.advanceTimersByTime(10_000);

    // The trigger should NOT have fired since scheduler was stopped
    expect(triggerHandler).not.toHaveBeenCalled();
  });

  // ── addJob / removeJob ────────────────────────────────────────────────────

  it('should add a job dynamically after scheduler started', async () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');

    scheduler.start([]);
    await scheduler.watchersSettled();
    expect(scheduleSpy).not.toHaveBeenCalled();

    const job = makeJob({ id: 'dynamic', triggers: [cronTrigger()] });
    scheduler.addJob(job);
    await scheduler.watchersSettled();

    expect(scheduleSpy).toHaveBeenCalledOnce();
  });

  it('should handle removeJob for a job that was never added', async () => {
    scheduler.start([]);
    await scheduler.watchersSettled();

    // Should not throw
    expect(() => scheduler.removeJob('nonexistent')).not.toThrow();
  });

  // ── File watcher error propagation ────────────────────────────────────────

  it('should emit job:error when file watcher emits an error', async () => {
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const job = makeJob({
      id: 'watcher-error',
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);
    await scheduler.watchersSettled();

    const watcher = mockWatcherInstances[0]!;
    watcher.emit('error', new Error('Permission denied'));

    expect(errorHandler).toHaveBeenCalledWith({
      jobId: 'watcher-error',
      error: 'File watcher error: Permission denied',
    });
  });

  // ── Review 2026-11-12 #20: one watcher per job ────────────────────────────
  // The builder's default "automatic" job is stored as [file-watcher,
  // file-added]. Each trigger used to open its own recursive watcher on the
  // same folder, each with its own debounce timer: the tree was walked twice
  // at every start, and one added file started the job twice — the second
  // start hit "already running" and wrote a bogus "skipped" run.
  describe('several file-event triggers on one job (review 2026-11-12 #20)', () => {
    it('opens one watcher, not one per trigger', async () => {
      const job = makeJob({
        triggers: [fileWatcherTrigger(), fileAddedTrigger(), fileDeletedTrigger()],
      });
      scheduler.start([job]);
      await scheduler.watchersSettled();

      expect(mockWatcherInstances).toHaveLength(1);
    });

    it('fires once per burst of changes', async () => {
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      const job = makeJob({ id: 'auto', triggers: [fileWatcherTrigger(), fileAddedTrigger()] });
      scheduler.start([job]);
      await scheduler.watchersSettled();

      mockWatcherInstances[0]!.emit('add', '/source/dir/new.txt');
      vi.advanceTimersByTime(30_000);

      expect(triggerHandler).toHaveBeenCalledTimes(1);
      expect(triggerHandler).toHaveBeenCalledWith({ jobId: 'auto', triggerType: 'file-watcher' });
    });

    it('listens for exactly the events the triggers ask for', async () => {
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      const job = makeJob({ triggers: [fileAddedTrigger(100), fileDeletedTrigger(100)] });
      scheduler.start([job]);
      await scheduler.watchersSettled();
      const watcher = mockWatcherInstances[0]!;

      watcher.emit('change', '/source/dir/a.txt');
      vi.advanceTimersByTime(100);
      expect(triggerHandler).not.toHaveBeenCalled();

      watcher.emit('add', '/source/dir/b.txt');
      vi.advanceTimersByTime(100);
      expect(triggerHandler).toHaveBeenCalledTimes(1);

      watcher.emit('unlink', '/source/dir/b.txt');
      vi.advanceTimersByTime(100);
      expect(triggerHandler).toHaveBeenCalledTimes(2);
    });

    it('waits the shortest of the configured debounce times', async () => {
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      const job = makeJob({ triggers: [fileWatcherTrigger(60_000), fileAddedTrigger(5_000)] });
      scheduler.start([job]);
      await scheduler.watchersSettled();

      mockWatcherInstances[0]!.emit('add', '/source/dir/new.txt');
      vi.advanceTimersByTime(4_999);
      expect(triggerHandler).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(triggerHandler).toHaveBeenCalledTimes(1);
    });

    it('reports a non-local source once, not once per trigger', async () => {
      const errorHandler = vi.fn();
      scheduler.on('job:error', errorHandler);
      const job = makeJob({
        source: { type: 'unsupported', adapter: 'ftp' },
        triggers: [fileWatcherTrigger(), fileAddedTrigger()],
      });
      scheduler.start([job]);
      await scheduler.watchersSettled();

      expect(errorHandler).toHaveBeenCalledTimes(1);
      expect(mockWatcherInstances).toHaveLength(0);
    });

    it('closes the watcher and its pending trigger when the job is removed', async () => {
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      const job = makeJob({ triggers: [fileWatcherTrigger(), fileAddedTrigger()] });
      scheduler.start([job]);
      await scheduler.watchersSettled();
      const watcher = mockWatcherInstances[0]!;
      watcher.emit('add', '/source/dir/new.txt');

      scheduler.removeJob(job.id);
      vi.advanceTimersByTime(60_000);

      expect(watcher.close).toHaveBeenCalledOnce();
      expect(triggerHandler).not.toHaveBeenCalled();
    });
  });

  // ── Review 2026-11-12 #8: a timer that fires late ─────────────────────────
  // REAL node-cron (the tests above replace `cron.schedule`). With its default
  // tolerance of one second, a heartbeat that fires late — the PC was asleep,
  // or the process was busy for two seconds — marks the slot "missed" and
  // waits for the next one: a nightly backup on a PC that sleeps at night
  // never ran, and nothing said so.
  describe('a cron timer that fires late (review 2026-11-12 #8)', () => {
    it('runs a daily job once after the computer slept through its time', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 2, 59, 50));
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      scheduler.start([makeJob({ id: 'nightly', triggers: [cronTrigger('0 3 * * *')] })]);
      await scheduler.watchersSettled();

      // Asleep from before 03:00 until 08:00: the timer fires five hours late.
      vi.setSystemTime(new Date(2026, 0, 1, 8, 0, 0));
      await vi.runOnlyPendingTimersAsync();

      expect(triggerHandler).toHaveBeenCalledTimes(1);
      expect(triggerHandler).toHaveBeenCalledWith({ jobId: 'nightly', triggerType: 'schedule' });
    });

    it('still runs at the next regular time afterwards', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 2, 59, 50));
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      scheduler.start([makeJob({ id: 'nightly', triggers: [cronTrigger('0 3 * * *')] })]);
      await scheduler.watchersSettled();
      vi.setSystemTime(new Date(2026, 0, 1, 8, 0, 0));
      await vi.runOnlyPendingTimersAsync();

      vi.setSystemTime(new Date(2026, 0, 2, 3, 0, 0));
      await vi.runOnlyPendingTimersAsync();

      expect(triggerHandler).toHaveBeenCalledTimes(2);
    });

    it('runs a job that is a few seconds late because the process was busy', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 2, 59, 50));
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      scheduler.start([makeJob({ triggers: [cronTrigger('0 3 * * *')] })]);
      await scheduler.watchersSettled();

      vi.setSystemTime(new Date(2026, 0, 1, 3, 0, 5));
      await vi.runOnlyPendingTimersAsync();

      expect(triggerHandler).toHaveBeenCalledTimes(1);
    });

    it('does not replay every slot of a frequent job, and says what was missed', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 12, 0, 30));
      const triggerHandler = vi.fn();
      const missedHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      scheduler.on('job:missed', missedHandler);
      scheduler.start([makeJob({ id: 'minutely', triggers: [cronTrigger('* * * * *')] })]);
      await scheduler.watchersSettled();

      vi.setSystemTime(new Date(2026, 0, 1, 12, 10, 30));
      await vi.runOnlyPendingTimersAsync();

      expect(triggerHandler).toHaveBeenCalledTimes(1);
      expect(missedHandler.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(missedHandler.mock.calls[0]?.[0]).toMatchObject({ jobId: 'minutely' });
    });

    it('does not run a slot that is more than a day old, and reports it as missed', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 2, 59, 50));
      const triggerHandler = vi.fn();
      const missedHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      scheduler.on('job:missed', missedHandler);
      scheduler.start([makeJob({ id: 'weekly', triggers: [cronTrigger('0 3 * * 4')] })]);
      await scheduler.watchersSettled();

      // Thursday 03:00 was the slot; the PC wakes on Saturday.
      vi.setSystemTime(new Date(2026, 0, 3, 9, 0, 0));
      await vi.runOnlyPendingTimersAsync();

      expect(triggerHandler).not.toHaveBeenCalled();
      expect(missedHandler).toHaveBeenCalledTimes(1);
      expect(missedHandler.mock.calls[0]?.[0]).toMatchObject({ jobId: 'weekly' });
    });
  });

  // ── Review 2026-11-12 #104: removed cron tasks leave node-cron's registry ──
  // `stop()` leaves a task (and its closure over the job and the scheduler)
  // in node-cron's module-level registry; only `destroy()` removes it. Every
  // job save, pause and resume re-schedules, so the service grew until it
  // restarted.
  describe('cron tasks of a removed job (review 2026-11-12 #104)', () => {
    it("leave node-cron's registry when the job is removed", async () => {
      const before = cron.getTasks().size;
      for (let i = 0; i < 20; i++) {
        scheduler.addJob(makeJob({ id: `j${i}`, triggers: [cronTrigger('0 3 * * *')] }));
        await scheduler.watchersSettled();
        scheduler.removeJob(`j${i}`);
      }
      expect(cron.getTasks().size).toBe(before);
    });

    it("leave node-cron's registry when the scheduler stops", async () => {
      const before = cron.getTasks().size;
      scheduler.start([
        makeJob({ id: 'a', triggers: [cronTrigger('0 3 * * *')] }),
        makeJob({ id: 'b', triggers: [cronTrigger('0 4 * * *')] }),
      ]);
      expect(cron.getTasks().size).toBe(before + 2);
      scheduler.stop();
      expect(cron.getTasks().size).toBe(before);
    });

    it('a removed job never fires again', async () => {
      vi.setSystemTime(new Date(2026, 0, 1, 2, 59, 50));
      const triggerHandler = vi.fn();
      scheduler.on('job:trigger', triggerHandler);
      scheduler.addJob(makeJob({ id: 'gone', triggers: [cronTrigger('0 3 * * *')] }));
      await scheduler.watchersSettled();
      scheduler.removeJob('gone');
      vi.setSystemTime(new Date(2026, 0, 1, 3, 0, 5));
      await vi.runOnlyPendingTimersAsync();
      expect(triggerHandler).not.toHaveBeenCalled();
    });
  });
});

// Review N1: the A2 fix resolved the watch root with the synchronous policy —
// in embedded mode on the Electron main process. A sleeping NAS behind a
// mapped drive (the field install's M:) froze the app until it woke up. The
// root is now resolved asynchronously; scheduling returns at once.
describe('JobScheduler — watch roots resolved without blocking (review N1)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const slowResolver =
    (answer: string | null, ms = 5000) =>
    (root: string): Promise<string> =>
      new Promise((resolve, reject) => {
        setTimeout(() => {
          if (answer === null) reject(new Error(`refused: ${root}`));
          else resolve(answer);
        }, ms);
      });

  it('scheduling returns at once while the drive takes 5 s; the watcher follows', async () => {
    vi.useFakeTimers();
    mockWatcherInstances.length = 0;
    const scheduler = new JobScheduler({ resolveWatchRoot: slowResolver('/real/src') });
    const job = makeJob({
      id: 'slow',
      source: { type: 'local', path: 'M:\\daten' },
      triggers: [fileWatcherTrigger(), cronTrigger()],
    });
    scheduler.start([job]);
    // Returned synchronously; the cron trigger is armed, no watcher yet.
    expect(mockWatcherInstances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5000);
    await scheduler.watchersSettled();
    expect(mockWatcherInstances).toHaveLength(1);
    scheduler.stop();
  });

  it('a refused root is reported once the answer is in', async () => {
    vi.useFakeTimers();
    const scheduler = new JobScheduler({ resolveWatchRoot: slowResolver(null) });
    const errors = vi.fn();
    scheduler.on('job:error', errors);
    scheduler.start([
      makeJob({
        id: 'r',
        source: { type: 'local', path: 'M:\\x' },
        triggers: [fileWatcherTrigger()],
      }),
    ]);
    expect(errors).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    await scheduler.watchersSettled();
    expect(errors).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'r', code: 'WATCH_ON_NETWORK_SHARE' }),
    );
    scheduler.stop();
  });

  it('a job removed (or the scheduler stopped) before the answer gets no watcher', async () => {
    vi.useFakeTimers();
    mockWatcherInstances.length = 0;
    const scheduler = new JobScheduler({ resolveWatchRoot: slowResolver('/real/src') });
    scheduler.start([
      makeJob({
        id: 'a',
        source: { type: 'local', path: 'M:\\a' },
        triggers: [fileWatcherTrigger()],
      }),
      makeJob({
        id: 'b',
        source: { type: 'local', path: 'M:\\b' },
        triggers: [fileWatcherTrigger()],
      }),
    ]);
    scheduler.removeJob('a');
    await vi.advanceTimersByTimeAsync(5000);
    await scheduler.watchersSettled();
    expect(mockWatcherInstances).toHaveLength(1);
    scheduler.stop();
    // Re-added and stopped before the answer: nothing either.
    scheduler.start([
      makeJob({
        id: 'c',
        source: { type: 'local', path: 'M:\\c' },
        triggers: [fileWatcherTrigger()],
      }),
    ]);
    scheduler.stop();
    await vi.advanceTimersByTimeAsync(5000);
    await scheduler.watchersSettled();
    expect(mockWatcherInstances).toHaveLength(1);
  });
});
