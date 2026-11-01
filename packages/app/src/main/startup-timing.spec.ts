// ---------------------------------------------------------------------------
// startup-timing — phase durations + main-thread stall detection
// ---------------------------------------------------------------------------
// Field report (0.10.4, DC with a NAS on M:): the window is up but nothing
// reacts until the embedded service has started. The embedded service runs
// IN the Electron main process, so anything synchronous during its start
// (module evaluation, realpath on a sleeping network drive, SQLite) freezes
// every IPC call. These helpers make that visible in app-*.log.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createStartupTimer, watchMainThreadStalls } from './startup-timing.js';

describe('createStartupTimer', () => {
  it('records the duration of each phase since the previous mark', () => {
    let t = 1000;
    const timer = createStartupTimer(() => t);
    t = 1250;
    timer.mark('serviceCheck');
    t = 4250;
    timer.mark('import');
    expect(timer.summary()).toEqual({ serviceCheck: 250, import: 3000, totalMs: 3250 });
  });

  it('rounds to whole milliseconds', () => {
    let t = 0;
    const timer = createStartupTimer(() => t);
    t = 12.7;
    timer.mark('a');
    expect(timer.summary()).toEqual({ a: 13, totalMs: 13 });
  });
});

describe('watchMainThreadStalls', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports a tick that arrives much later than scheduled', () => {
    vi.useFakeTimers();
    let t = 0;
    const stalls: Array<{ blockedMs: number; atMs: number }> = [];
    watchMainThreadStalls({
      now: () => t,
      intervalMs: 250,
      thresholdMs: 1000,
      watchForMs: 60_000,
      onStall: (s) => stalls.push(s),
    });
    t = 250;
    vi.advanceTimersByTime(250); // on time
    t = 250 + 250 + 4000; // next tick 4 s late — the loop was blocked
    vi.advanceTimersByTime(250);
    expect(stalls).toEqual([{ blockedMs: 4000, atMs: 4500 }]);
  });

  it('ignores small jitter below the threshold', () => {
    vi.useFakeTimers();
    let t = 0;
    const onStall = vi.fn();
    watchMainThreadStalls({
      now: () => t,
      intervalMs: 250,
      thresholdMs: 1000,
      watchForMs: 60_000,
      onStall,
    });
    t = 250 + 900;
    vi.advanceTimersByTime(250);
    expect(onStall).not.toHaveBeenCalled();
  });

  it('stops watching after watchForMs and reports the worst stall', () => {
    vi.useFakeTimers();
    let t = 0;
    const onDone = vi.fn();
    const onStall = vi.fn();
    watchMainThreadStalls({
      now: () => t,
      intervalMs: 250,
      thresholdMs: 1000,
      watchForMs: 1000,
      onStall,
      onDone,
    });
    t = 2250; // 2 s late
    vi.advanceTimersByTime(250);
    t = 2500;
    vi.advanceTimersByTime(250);
    expect(onDone).toHaveBeenCalledWith({ worstBlockedMs: 2000, stalls: 1 });
    t = 99_000;
    vi.advanceTimersByTime(250);
    expect(onStall).toHaveBeenCalledTimes(1);
  });
});
