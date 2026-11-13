// ---------------------------------------------------------------------------
// startup-timing — phase durations + main-thread stall detection
// ---------------------------------------------------------------------------
// Field report (0.10.4, DC with a NAS on M:): the window is up but nothing
// reacts until the embedded service has started. The embedded service runs
// IN the Electron main process, so anything synchronous during its start
// (module evaluation, realpath on a sleeping network drive, SQLite) freezes
// every IPC call. These helpers make that visible in app-*.log.

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  createStartupBreadcrumbs,
  createStartupTimer,
  lastUnfinishedPhase,
  STARTUP_LOG_KEEP_LINES,
  watchMainThreadStalls,
} from './startup-timing.js';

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

// Review 2026-11-12 #22: the phase timings were written only AFTER a
// successful start, so a start that hung or was killed left nothing behind.
describe('startup breadcrumbs', () => {
  function harness(previous = '') {
    let text = previous;
    const append = vi.fn((_file: string, data: string) => {
      text += data;
    });
    const write = vi.fn((_file: string, data: string) => {
      text = data;
    });
    const read = vi.fn(() => text);
    const crumbs = createStartupBreadcrumbs({
      file: '/x/startup.log',
      append,
      write,
      read,
      now: () => '2026-11-12T08:00:00.000Z',
    });
    return { crumbs, append, write, text: () => text };
  }

  it('names the phase that was begun and never finished', () => {
    const h = harness();
    h.crumbs.begin('serviceCheck');
    h.crumbs.ok('serviceCheck');
    h.crumbs.begin('createServer');
    expect(lastUnfinishedPhase(h.text())).toBe('createServer');
    h.crumbs.ok('createServer');
    expect(lastUnfinishedPhase(h.text())).toBeNull();
  });

  it('a failed phase is finished too', () => {
    const h = harness();
    h.crumbs.begin('listen');
    h.crumbs.fail('listen', 'EADDRINUSE');
    expect(lastUnfinishedPhase(h.text())).toBeNull();
    expect(h.text()).toContain('fail listen EADDRINUSE');
  });

  it('looks only at the most recent start', () => {
    const first = harness();
    first.crumbs.begin('import');
    const second = harness(first.text());
    expect(second.crumbs.previousUnfinished).toBe('import');
    second.crumbs.begin('import');
    second.crumbs.ok('import');
    expect(lastUnfinishedPhase(second.text())).toBeNull();
  });

  it('reads an empty or garbage file as "nothing unfinished"', () => {
    expect(lastUnfinishedPhase('')).toBeNull();
    expect(lastUnfinishedPhase('\u0000\u0000 not a log\n\n???')).toBeNull();
    expect(harness('garbage').crumbs.previousUnfinished).toBeNull();
  });

  it('writes synchronously, before begin() returns', () => {
    const h = harness();
    const before = h.append.mock.calls.length;
    h.crumbs.begin('import');
    expect(h.append.mock.calls.length).toBe(before + 1);
    expect(h.crumbs.current()).toBe('import');
  });

  it('never throws out of a write that fails', () => {
    const crumbs = createStartupBreadcrumbs({
      file: '/x/startup.log',
      append: () => {
        throw new Error('EACCES');
      },
      write: () => {
        throw new Error('EACCES');
      },
      read: () => {
        throw new Error('ENOENT');
      },
    });
    expect(() => {
      crumbs.begin('import');
      crumbs.ok('import');
      crumbs.fail('listen', 'x');
    }).not.toThrow();
    expect(crumbs.previousUnfinished).toBeNull();
  });

  it('keeps only the last lines, so the file cannot grow', () => {
    const old = Array.from({ length: 500 }, (_, i) => `t ok phase${i}`).join('\n') + '\n';
    const h = harness(old);
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.text().split('\n').length).toBeLessThanOrEqual(STARTUP_LOG_KEEP_LINES + 3);
    expect(h.text()).toContain('phase499');
    expect(h.text()).not.toContain('phase0\n');
  });

  // Review 2026-11-12 #92: trimming to exactly KEEP lines meant every start
  // after the ~19th rewrote the whole file again.
  it('does not rewrite a file that is only slightly over the kept size', () => {
    const old = Array.from({ length: 210 }, (_, i) => `t ok phase${i}`).join('\n') + '\n';
    const h = harness(old);
    expect(h.write).not.toHaveBeenCalled();
  });

  it('trims a file over twice the kept size down to the last KEEP lines', () => {
    const count = 2 * STARTUP_LOG_KEEP_LINES + 1;
    const old = Array.from({ length: count }, (_, i) => `t ok phase${i}`).join('\n') + '\n';
    const h = harness(old);
    expect(h.write).toHaveBeenCalledTimes(1);
    const written = String(h.write.mock.calls[0]?.[1])
      .split('\n')
      .filter((l) => l !== '');
    expect(written).toHaveLength(STARTUP_LOG_KEEP_LINES);
    expect(written[0]).toBe(`t ok phase${count - STARTUP_LOG_KEEP_LINES}`);
    expect(written.at(-1)).toBe(`t ok phase${count - 1}`);
  });

  it('rewrites the file only on a small share of many starts', () => {
    let text = '';
    let writes = 0;
    for (let start = 0; start < 100; start++) {
      const crumbs = createStartupBreadcrumbs({
        file: '/x/startup.log',
        append: (_f, data) => {
          text += data;
        },
        write: (_f, data) => {
          writes++;
          text = data;
        },
        read: () => text,
        now: () => 't',
      });
      for (const phase of ['import', 'createServer', 'listen', 'ready', 'window']) {
        crumbs.begin(phase);
        crumbs.ok(phase);
      }
      expect(text.split('\n').filter((l) => l !== '').length).toBeLessThanOrEqual(
        2 * STARTUP_LOG_KEEP_LINES + 11,
      );
    }
    expect(writes).toBeGreaterThan(0);
    expect(writes).toBeLessThanOrEqual(10);
  });

  it('current() is null once every phase is closed', () => {
    const h = harness();
    h.crumbs.begin('listen');
    h.crumbs.ok('listen');
    expect(h.crumbs.current()).toBeNull();
  });

  // Review 2026-11-12 #125: every line opened, appended and closed the file
  // again (about 11 times per start, each close scanned by the virus scanner).
  describe('one handle per start', () => {
    function handleHarness(openFails = false) {
      let text = '';
      const open = vi.fn((_file: string): number => {
        if (openFails) throw new Error('EACCES');
        return 42;
      });
      const writeFd = vi.fn((_fd: number, data: string) => {
        text += data;
      });
      const closeFd = vi.fn();
      const append = vi.fn((_file: string, data: string) => {
        text += data;
      });
      const crumbs = createStartupBreadcrumbs({
        file: '/x/startup.log',
        open,
        writeFd,
        closeFd,
        append,
        read: () => '',
        now: () => 't',
      });
      return { crumbs, open, writeFd, closeFd, append, text: () => text };
    }

    it('opens the file once and writes every line to that handle', () => {
      const h = handleHarness();
      h.crumbs.begin('serviceCheck');
      h.crumbs.ok('serviceCheck');
      h.crumbs.begin('import');
      h.crumbs.fail('import', 'error');
      expect(h.open).toHaveBeenCalledTimes(1);
      expect(h.writeFd).toHaveBeenCalledTimes(5);
      expect(h.append).not.toHaveBeenCalled();
      expect(lastUnfinishedPhase(h.text())).toBeNull();
    });

    it('end() closes the handle once; later lines still reach the file', () => {
      const h = handleHarness();
      h.crumbs.end();
      h.crumbs.end();
      expect(h.closeFd).toHaveBeenCalledTimes(1);
      h.crumbs.begin('late');
      expect(h.append).toHaveBeenCalledTimes(1);
      expect(h.text()).toContain('begin late');
    });

    it('falls back to appending line by line when the file cannot be opened', () => {
      const h = handleHarness(true);
      h.crumbs.begin('listen');
      expect(h.append).toHaveBeenCalledTimes(2);
      expect(h.writeFd).not.toHaveBeenCalled();
    });
  });
});
