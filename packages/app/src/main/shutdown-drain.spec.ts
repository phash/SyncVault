// ---------------------------------------------------------------------------
// SyncVault — shutdown drain tests (APP-4, APP-22)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  JobsRunningError,
  attachSessionEndHandlers,
  createShutdownDrain,
  waitForIdle,
} from './shutdown-drain.js';

function fakeServer() {
  const calls: string[] = [];
  return {
    calls,
    server: {
      syncEngine: {
        runShutdownJobsWithDeadline: vi.fn(async (ms: number) => {
          calls.push(`shutdownJobs:${ms}`);
        }),
        stop: vi.fn(() => {
          calls.push('stop');
        }),
        drain: vi.fn(async (ms: number) => {
          calls.push(`drain:${ms}`);
          return true;
        }),
      },
      close: vi.fn(async () => {
        calls.push('close');
      }),
    },
  };
}

describe('createShutdownDrain', () => {
  it('tears down, runs shutdown jobs, stops the engine, then closes — in that order', async () => {
    const { server, calls } = fakeServer();
    const teardown = vi.fn(() => calls.push('teardown'));
    const drain = createShutdownDrain({ teardown, getServer: () => server, deadlineMs: 15_000 });
    await drain();
    // Review 2026-11-12 #18: the aborted runs let go BEFORE the database
    // closes, inside the same overall deadline (15 s - 2 s close - 2 s drain).
    expect(calls).toEqual(['teardown', 'shutdownJobs:11000', 'stop', 'drain:2000', 'close']);
  });

  it('still closes when the drain does not finish in time (#18)', async () => {
    const { server, calls } = fakeServer();
    server.syncEngine.drain.mockImplementation(() => new Promise<boolean>(() => undefined));
    const drain = createShutdownDrain({
      teardown: vi.fn(),
      getServer: () => server,
      deadlineMs: 15_000,
      drainTimeoutMs: 20,
    });
    await drain();
    expect(calls.at(-1)).toBe('close');
  });

  it('is idempotent — before-quit and session-end share ONE drain', async () => {
    const { server } = fakeServer();
    const drain = createShutdownDrain({ teardown: vi.fn(), getServer: () => server });
    const a = drain();
    const b = drain();
    expect(a).toBe(b);
    await a;
    await drain();
    expect(server.syncEngine.runShutdownJobsWithDeadline).toHaveBeenCalledTimes(1);
    expect(server.syncEngine.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps going when a step throws (shutdown jobs fail, close still runs)', async () => {
    const { server } = fakeServer();
    server.syncEngine.runShutdownJobsWithDeadline.mockRejectedValueOnce(new Error('boom'));
    const teardown = vi.fn(() => {
      throw new Error('tray gone');
    });
    const drain = createShutdownDrain({ teardown, getServer: () => server });
    await expect(drain()).resolves.toBeUndefined();
    expect(server.syncEngine.stop).toHaveBeenCalled();
    expect(server.close).toHaveBeenCalled();
  });

  // Review 2026-11-12 #192: a quit right after an update download closed the
  // DB under the still-running pre-update snapshot.
  it('awaits beforeClose after the engine stopped and before close()', async () => {
    const { server, calls } = fakeServer();
    const beforeClose = vi.fn(async () => {
      calls.push('beforeClose');
    });
    const drain = createShutdownDrain({ teardown: vi.fn(), getServer: () => server, beforeClose });
    await drain();
    // #18: the aborted runs let go first; both need the open database.
    expect(calls.slice(-4)).toEqual(['stop', 'drain:2000', 'beforeClose', 'close']);
  });

  it('closes anyway when beforeClose fails or takes too long', async () => {
    vi.useFakeTimers();
    try {
      const { server, calls } = fakeServer();
      const drain = createShutdownDrain({
        teardown: vi.fn(),
        getServer: () => server,
        beforeClose: () => new Promise<void>(() => undefined),
        beforeCloseTimeoutMs: 4_000,
      });
      const done = drain();
      await vi.advanceTimersByTimeAsync(4_000);
      await done;
      expect(calls.at(-1)).toBe('close');

      const failing = fakeServer();
      await createShutdownDrain({
        teardown: vi.fn(),
        getServer: () => failing.server,
        beforeClose: () => Promise.reject(new Error('disk full')),
      })();
      expect(failing.calls.at(-1)).toBe('close');
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves without a server (dev / e2e)', async () => {
    const teardown = vi.fn();
    const drain = createShutdownDrain({ teardown, getServer: () => null });
    await drain();
    expect(teardown).toHaveBeenCalled();
  });
});

describe('waitForIdle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves true immediately when nothing runs', async () => {
    await expect(waitForIdle(() => [], 1_000)).resolves.toBe(true);
  });

  it('resolves true once the running jobs finish before the deadline', async () => {
    let running = ['j1'];
    const p = waitForIdle(() => running, 5_000, 100);
    await vi.advanceTimersByTimeAsync(300);
    running = [];
    await vi.advanceTimersByTimeAsync(200);
    await expect(p).resolves.toBe(true);
  });

  it('resolves false when still busy at the deadline', async () => {
    const p = waitForIdle(() => ['j1'], 1_000, 100);
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(p).resolves.toBe(false);
  });
});

describe('JobsRunningError', () => {
  it('carries a stable code for the renderer', () => {
    const err = new JobsRunningError(2);
    expect(err.code).toBe('jobs-running');
    expect(err.count).toBe(2);
    expect(err).toBeInstanceOf(Error);
  });
});

describe('attachSessionEndHandlers (Windows shutdown / logoff)', () => {
  type Listener = (e: { preventDefault: () => void }) => void;
  function fakeWindow() {
    const listeners: Record<string, Listener> = {};
    return {
      listeners,
      on: vi.fn((name: string, fn: Listener) => {
        listeners[name] = fn;
      }),
    };
  }

  it('query-session-end blocks the session end while the drain runs, then calls onDrained', async () => {
    const win = fakeWindow();
    let release: () => void = () => undefined;
    const drain = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const onStart = vi.fn();
    const onDrained = vi.fn();
    attachSessionEndHandlers(win as never, { drain, onStart, onDrained });

    const preventDefault = vi.fn();
    win.listeners['query-session-end']!({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(onStart).toHaveBeenCalled();
    expect(drain).toHaveBeenCalledTimes(1);
    expect(onDrained).not.toHaveBeenCalled();

    release();
    await Promise.resolve();
    await Promise.resolve();
    expect(onDrained).toHaveBeenCalledTimes(1);
  });

  it('does not block a second query once the drain has finished', async () => {
    const win = fakeWindow();
    const drain = vi.fn(async () => undefined);
    attachSessionEndHandlers(win as never, { drain, onStart: vi.fn(), onDrained: vi.fn() });
    win.listeners['query-session-end']!({ preventDefault: vi.fn() });
    await Promise.resolve();
    await Promise.resolve();
    const preventDefault = vi.fn();
    win.listeners['query-session-end']!({ preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('session-end starts the drain too (the OS no longer waits for us)', () => {
    const win = fakeWindow();
    const drain = vi.fn(async () => undefined);
    attachSessionEndHandlers(win as never, { drain, onStart: vi.fn(), onDrained: vi.fn() });
    win.listeners['session-end']!({ preventDefault: vi.fn() });
    expect(drain).toHaveBeenCalled();
  });
});
