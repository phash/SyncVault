import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import cron, { type ScheduledTask } from 'node-cron';
import type { Job, Trigger, ScheduleTrigger, FileWatcherTrigger } from '../models/types.js';
import { JobType, ConflictStrategy, TriggerType } from '../models/types.js';
import { JobScheduler } from './job-scheduler.js';
import { isStagingWatchPath } from '../workflow/operations/backup.js';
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
      retryCount: 3,
      retryDelayMs: 1000,
      versionBackup: false,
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

  it('should emit scheduler:started when started with empty jobs', () => {
    const handler = vi.fn();
    scheduler.on('scheduler:started', handler);

    scheduler.start([]);

    expect(handler).toHaveBeenCalledOnce();
    expect(scheduler.isRunning()).toBe(true);
  });

  it('should emit scheduler:stopped and clean up all tasks on stop', () => {
    const stoppedHandler = vi.fn();
    scheduler.on('scheduler:stopped', stoppedHandler);

    const job = makeJob({ triggers: [cronTrigger()] });
    scheduler.start([job]);

    scheduler.stop();

    expect(stoppedHandler).toHaveBeenCalledOnce();
    expect(scheduler.isRunning()).toBe(false);
  });

  it('isRunning() reflects state correctly', () => {
    expect(scheduler.isRunning()).toBe(false);

    scheduler.start([]);
    expect(scheduler.isRunning()).toBe(true);

    scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
  });

  // ── Cron triggers ────────────────────────────────────────────────────────

  it('should create cron task when adding job with cron trigger', () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');

    const job = makeJob({ triggers: [cronTrigger('*/10 * * * *')] });
    scheduler.start([job]);

    expect(scheduleSpy).toHaveBeenCalledWith('*/10 * * * *', expect.any(Function));
  });

  it('should emit job:trigger when cron fires', () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    // Capture the callback passed to cron.schedule
    let cronCallback: (() => void) | undefined;
    vi.spyOn(cron, 'schedule').mockImplementation(
      (_expr: string, callback: (now: Date | 'manual' | 'init') => void) => {
        cronCallback = callback as () => void;
        return {
          start: vi.fn(),
          stop: vi.fn(),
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
      },
    );

    const job = makeJob({ id: 'cron-job', triggers: [cronTrigger()] });
    scheduler.start([job]);

    expect(cronCallback).toBeDefined();
    cronCallback!();

    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'cron-job',
      triggerType: 'schedule',
    });
  });

  it('should emit job:error for invalid cron expression', () => {
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const job = makeJob({
      id: 'bad-cron',
      triggers: [cronTrigger('not-a-cron')],
    });
    scheduler.start([job]);

    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'bad-cron',
        error: expect.stringContaining('Invalid cron expression'),
      }),
    );
  });

  it('should emit job:error when cron trigger has an invalid cron expression', () => {
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const trigger: Trigger = { type: TriggerType.Schedule, cron: 'not-valid-cron' };
    const job = makeJob({ id: 'bad-cron', triggers: [trigger] });
    scheduler.start([job]);

    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'bad-cron',
        error: expect.stringContaining('Invalid cron expression'),
      }),
    );
  });

  it('should cancel cron task when removing job', () => {
    const mockStop = vi.fn();
    vi.spyOn(cron, 'schedule').mockReturnValue({
      start: vi.fn(),
      stop: mockStop,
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

    scheduler.removeJob('remove-me');

    expect(mockStop).toHaveBeenCalledOnce();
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

    expect(mockWatch).toHaveBeenCalledWith('/watch/path', {
      ignoreInitial: true,
      persistent: true,
      // STABILITY-M6 (v0.2.3): explicit atomic flag to coalesce
      // editor tmp-rename bursts into one event.
      atomic: true,
      // WATCHER-B1: this options-object assertion is necessarily weak on its
      // own (it would pass even with a wrong or inert `ignored` value) — the
      // behavioural proof that it actually filters real events, without
      // over-filtering, is `job-scheduler.real-watch.spec.ts`.
      ignored: isStagingWatchPath,
    });
  });

  it('should debounce file watcher events (default 30s)', () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'debounce-job',
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);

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

  it('should use custom debounce value from trigger', () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'custom-debounce',
      triggers: [fileWatcherTrigger(5000)],
    });
    scheduler.start([job]);

    const watcher = mockWatcherInstances[0]!;
    watcher.emit('change', '/watch/path/file.txt');

    // Not triggered before custom debounce
    vi.advanceTimersByTime(4999);
    expect(triggerHandler).not.toHaveBeenCalled();

    // Triggered after custom debounce
    vi.advanceTimersByTime(1);
    expect(triggerHandler).toHaveBeenCalledOnce();
  });

  it('should only fire one trigger after rapid changes within debounce window', () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'rapid-changes',
      triggers: [fileWatcherTrigger(1000)],
    });
    scheduler.start([job]);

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

  it('should close file watcher when removing job', () => {
    const job = makeJob({
      id: 'close-watcher',
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);

    const watcher = mockWatcherInstances[0]!;

    scheduler.removeJob('close-watcher');

    expect(watcher.close).toHaveBeenCalledOnce();
  });

  it('should emit job:error if file watcher source is not local', () => {
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const job = makeJob({
      id: 'remote-watch',
      source: {
        type: 'ftp',
        host: 'example.com',
        port: 21,
        username: 'user',
        password: 'pass',
        path: '/remote/path',
        secure: false,
      },
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);

    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'remote-watch',
        error: expect.stringContaining('local source path'),
      }),
    );
  });

  // ── System start triggers ────────────────────────────────────────────────

  it('should emit job:trigger immediately for system-start trigger on start', () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'startup-job',
      triggers: [systemStartTrigger()],
    });
    scheduler.start([job]);

    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'startup-job',
      triggerType: 'system-start',
    });
  });

  // CORE-17: addJob runs on every job save (create AND edit). Firing the
  // system-start trigger there ran the job each time the user pressed Save.
  it('does NOT fire a system-start trigger when a job is added or re-saved', () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    scheduler.start([]);

    const job = makeJob({
      id: 'added-startup',
      triggers: [systemStartTrigger()],
    });
    scheduler.addJob(job);
    scheduler.removeJob(job.id);
    scheduler.addJob(job);

    expect(triggerHandler).not.toHaveBeenCalled();
  });

  it('fires system-start once per start(), not once per scheduleJob', () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    scheduler.start([makeJob({ id: 'boot', triggers: [systemStartTrigger()] })]);

    expect(triggerHandler).toHaveBeenCalledTimes(1);
  });

  // CORE-18: drive-connect was accepted by the schema but never wired to
  // anything. A stored trigger from an older version must not throw.
  it('ignores a legacy drive-connect trigger loaded from an old database', () => {
    const triggerHandler = vi.fn();
    const errorHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);
    scheduler.on('job:error', errorHandler);
    const legacy: unknown = { type: 'drive-connect' };
    const job = makeJob({ id: 'legacy' });
    Object.assign(job, { triggers: [legacy] });

    scheduler.start([job]);

    expect(triggerHandler).not.toHaveBeenCalled();
    expect(errorHandler).not.toHaveBeenCalled();
  });

  // ── Disabled jobs ────────────────────────────────────────────────────────

  it('should not schedule disabled jobs on start', () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'disabled-job',
      enabled: false,
      triggers: [cronTrigger(), systemStartTrigger()],
    });
    scheduler.start([job]);

    expect(scheduleSpy).not.toHaveBeenCalled();
    // Should not trigger system-start for disabled job either
    expect(triggerHandler).not.toHaveBeenCalled();
  });

  it('should not schedule disabled jobs via addJob', () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');

    scheduler.start([]);

    const job = makeJob({
      id: 'disabled-add',
      enabled: false,
      triggers: [cronTrigger()],
    });
    scheduler.addJob(job);

    expect(scheduleSpy).not.toHaveBeenCalled();
  });

  // ── Multiple triggers per job ─────────────────────────────────────────────

  it('should set up all triggers for a job with multiple triggers', () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'multi-trigger',
      triggers: [cronTrigger(), systemStartTrigger(), fileWatcherTrigger()],
    });
    scheduler.start([job]);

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

  it('should continue scheduling other jobs if one job trigger fails', () => {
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

    // Bad job should emit error
    expect(errorHandler).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'bad-job' }));

    // Good job should still trigger
    expect(triggerHandler).toHaveBeenCalledWith({
      jobId: 'good-job',
      triggerType: 'system-start',
    });
  });

  // ── Manual triggers ───────────────────────────────────────────────────────

  it('should not set up anything for manual triggers', () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'manual-job',
      triggers: [manualTrigger()],
    });
    scheduler.start([job]);

    expect(scheduleSpy).not.toHaveBeenCalled();
    expect(triggerHandler).not.toHaveBeenCalled();
    expect(mockWatcherInstances).toHaveLength(0);
  });

  // ── Stop cleans up everything ─────────────────────────────────────────────

  it('should stop all cron tasks and close all watchers on stop', () => {
    const mockStop = vi.fn();
    vi.spyOn(cron, 'schedule').mockReturnValue({
      start: vi.fn(),
      stop: mockStop,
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

    const watcher = mockWatcherInstances[0]!;

    scheduler.stop();

    expect(mockStop).toHaveBeenCalledOnce();
    expect(watcher.close).toHaveBeenCalledOnce();
  });

  it('should clear debounce timers on stop', () => {
    const triggerHandler = vi.fn();
    scheduler.on('job:trigger', triggerHandler);

    const job = makeJob({
      id: 'debounce-cleanup',
      triggers: [fileWatcherTrigger(5000)],
    });
    scheduler.start([job]);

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

  it('should add a job dynamically after scheduler started', () => {
    const scheduleSpy = vi.spyOn(cron, 'schedule');

    scheduler.start([]);
    expect(scheduleSpy).not.toHaveBeenCalled();

    const job = makeJob({ id: 'dynamic', triggers: [cronTrigger()] });
    scheduler.addJob(job);

    expect(scheduleSpy).toHaveBeenCalledOnce();
  });

  it('should handle removeJob for a job that was never added', () => {
    scheduler.start([]);

    // Should not throw
    expect(() => scheduler.removeJob('nonexistent')).not.toThrow();
  });

  // ── File watcher error propagation ────────────────────────────────────────

  it('should emit job:error when file watcher emits an error', () => {
    const errorHandler = vi.fn();
    scheduler.on('job:error', errorHandler);

    const job = makeJob({
      id: 'watcher-error',
      triggers: [fileWatcherTrigger()],
    });
    scheduler.start([job]);

    const watcher = mockWatcherInstances[0]!;
    watcher.emit('error', new Error('Permission denied'));

    expect(errorHandler).toHaveBeenCalledWith({
      jobId: 'watcher-error',
      error: 'File watcher error: Permission denied',
    });
  });
});
