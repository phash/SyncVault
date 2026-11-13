// ---------------------------------------------------------------------------
// LiveLogLimiter — the live step:log stream stays readable (review 2026-11-12 #137)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { LiveLogLimiter } from './live-log-limiter.js';

interface Line {
  runId: string;
  stepId: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  code?: string;
}

function info(i: number, stepId = 's1'): Line {
  return { runId: 'r1', stepId, level: 'info', message: `Skipped file ${i}` };
}

describe('LiveLogLimiter (review 2026-11-12 #137)', () => {
  let out: Line[];
  let limiter: LiveLogLimiter<Line>;

  beforeEach(() => {
    vi.useFakeTimers();
    out = [];
    limiter = new LiveLogLimiter<Line>((e) => out.push(e), {
      windowMs: 250,
      maxInfoPerWindow: 20,
    });
  });

  afterEach(() => {
    limiter.dispose();
    vi.useRealTimers();
  });

  it('forwards at most 20 info lines per window and one summary for the rest', () => {
    for (let i = 0; i < 5000; i++) limiter.push(info(i));
    expect(out).toHaveLength(20);

    vi.advanceTimersByTime(250);

    expect(out).toHaveLength(21);
    expect(out[20]?.message).toContain('4980');
    expect(out[20]?.message).toContain('run log');
    expect(out[20]?.level).toBe('info');
    expect(out[20]?.stepId).toBe('s1');
  });

  it('forwards warn and coded lines at once and in order', () => {
    for (let i = 0; i < 30; i++) limiter.push(info(i));
    limiter.push({ runId: 'r1', stepId: 's1', level: 'warn', message: 'a warning' });
    limiter.push({
      runId: 'r1',
      stepId: 's1',
      level: 'error',
      message: 'failed',
      code: 'COPY_FAILED',
    });

    const messages = out.map((l) => l.message);
    const warnAt = messages.indexOf('a warning');
    expect(warnAt).toBeGreaterThan(19);
    // The summary of the held-back lines comes BEFORE the warning.
    expect(messages[warnAt - 1]).toContain('10');
    expect(messages[warnAt + 1]).toBe('failed');
  });

  it('flush(stepId) emits the pending summary synchronously', () => {
    for (let i = 0; i < 25; i++) limiter.push(info(i));
    expect(out).toHaveLength(20);

    limiter.flush('s1');

    expect(out).toHaveLength(21);
    expect(out[20]?.message).toContain('5');
    vi.advanceTimersByTime(1000);
    expect(out).toHaveLength(21);
  });

  it('keeps steps apart', () => {
    for (let i = 0; i < 25; i++) limiter.push(info(i, 's1'));
    for (let i = 0; i < 5; i++) limiter.push(info(i, 's2'));
    expect(out.filter((l) => l.stepId === 's2')).toHaveLength(5);
  });

  it('a new window forwards lines again', () => {
    for (let i = 0; i < 25; i++) limiter.push(info(i));
    vi.advanceTimersByTime(300);
    limiter.push(info(99));
    expect(out[out.length - 1]?.message).toBe('Skipped file 99');
  });

  it('dispose leaves no timer behind', () => {
    for (let i = 0; i < 25; i++) limiter.push(info(i));
    limiter.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
