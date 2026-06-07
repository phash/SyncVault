import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ProgressThrottle } from './progress-throttle.js';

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
