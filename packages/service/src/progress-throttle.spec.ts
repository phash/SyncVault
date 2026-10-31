import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProgressThrottle, bigFileUrgency } from './progress-throttle.js';

describe('ProgressThrottle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits the first value immediately (leading edge)', () => {
    const sink = vi.fn();
    const t = new ProgressThrottle<number>(100, sink);

    t.push(1);

    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenLastCalledWith(1);
  });

  it('coalesces a burst within the window down to a single trailing emit of the latest value', () => {
    const sink = vi.fn();
    const t = new ProgressThrottle<number>(100, sink);

    t.push(1); // leading -> emits 1
    t.push(2); // within window -> pending
    t.push(3); // within window -> pending (overwrites 2)

    expect(sink).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(100); // window closes -> trailing emit of latest

    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenLastCalledWith(3);
  });

  it('does not emit a trailing value when nothing arrived during the window', () => {
    const sink = vi.fn();
    const t = new ProgressThrottle<number>(100, sink);

    t.push(1); // leading
    vi.advanceTimersByTime(100); // no pending -> no trailing emit

    expect(sink).toHaveBeenCalledTimes(1);
  });

  it('flush() emits the pending value immediately and cancels the timer', () => {
    const sink = vi.fn();
    const t = new ProgressThrottle<number>(100, sink);

    t.push(1); // leading
    t.push(2); // pending

    t.flush();

    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenLastCalledWith(2);

    // The cancelled timer must not produce a duplicate trailing emit.
    vi.advanceTimersByTime(1000);
    expect(sink).toHaveBeenCalledTimes(2);
  });

  it('flush() with no pending value is a no-op', () => {
    const sink = vi.fn();
    const t = new ProgressThrottle<number>(100, sink);

    t.push(1); // leading, no pending
    sink.mockClear();

    t.flush();
    expect(sink).not.toHaveBeenCalled();
  });

  it('reopens the leading edge after the window closes', () => {
    const sink = vi.fn();
    const t = new ProgressThrottle<number>(100, sink);

    t.push(1); // leading
    vi.advanceTimersByTime(100); // window closes empty

    t.push(2); // should be a fresh leading emit, not buffered
    expect(sink).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenLastCalledWith(2);
  });

  it('dispose() drops the pending value without emitting and cancels the timer', () => {
    const sink = vi.fn();
    const t = new ProgressThrottle<number>(100, sink);

    t.push(1); // leading
    t.push(2); // pending
    sink.mockClear();

    t.dispose();
    vi.advanceTimersByTime(1000);

    expect(sink).not.toHaveBeenCalled();
  });
});

describe('big-file samples bypass the throttle (R7)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  interface S {
    currentFile: string;
    currentFileBytes?: number;
    n: number;
  }

  it('the announce sample and the big file clearing sample both reach the sink', () => {
    const sink = vi.fn<(s: S) => void>();
    const t = new ProgressThrottle<S>(100, sink, bigFileUrgency<S>());
    t.push({ currentFile: 'a.txt', n: 1 }); // leading
    t.push({ currentFile: 'b.txt', n: 2 }); // pending
    t.push({ currentFile: 'big.iso', currentFileBytes: 4e9, n: 3 }); // announce: now
    t.push({ currentFile: 'c.txt', n: 4 }); // pending
    t.push({ currentFile: 'big.iso', n: 5 }); // clearing: now
    t.push({ currentFile: 'd.txt', n: 6 }); // pending
    const seen = sink.mock.calls.map(([s]) => s.n);
    expect(seen).toContain(3);
    expect(seen).toContain(5);
    // Order is kept: the announce before the clearing sample.
    expect(seen.indexOf(3)).toBeLessThan(seen.indexOf(5));
    vi.advanceTimersByTime(100);
    expect(sink).toHaveBeenLastCalledWith(expect.objectContaining({ n: 6 }));
  });

  it('an ordinary sample of another file stays throttled while the big file runs', () => {
    const sink = vi.fn<(s: S) => void>();
    const t = new ProgressThrottle<S>(100, sink, bigFileUrgency<S>());
    t.push({ currentFile: 'big.iso', currentFileBytes: 4e9, n: 1 });
    t.push({ currentFile: 'x.txt', n: 2 });
    t.push({ currentFile: 'y.txt', n: 3 });
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it('only the first sample naming the big file afterwards is urgent', () => {
    const urgent = bigFileUrgency<S>();
    expect(urgent({ currentFile: 'big.iso', currentFileBytes: 1, n: 1 })).toBe(true);
    expect(urgent({ currentFile: 'big.iso', n: 2 })).toBe(true);
    expect(urgent({ currentFile: 'big.iso', n: 3 })).toBe(false);
  });
});
