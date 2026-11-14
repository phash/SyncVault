// ---------------------------------------------------------------------------
// SyncVault — "the start takes longer than expected" (Review 2026-11-12 #22)
// ---------------------------------------------------------------------------
// A start that hangs showed a mounted UI with no data and no word about it:
// `waitReady` simply never answered. After a bound the app now says so, names
// the step it is in, and takes the notice away when the start does finish.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SLOW_START_MS, showSlowStartNotice, watchSlowStart } from './slow-start.js';
import { SERVICE_FAILURE_TEXT } from './service-failure-text.js';

describe('watchSlowStart', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('calls onSlow when the start is still pending after the bound', async () => {
    const onSlow = vi.fn();
    const onSettled = vi.fn();
    watchSlowStart(new Promise(() => undefined), onSlow, onSettled);
    await vi.advanceTimersByTimeAsync(SLOW_START_MS - 1);
    expect(onSlow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onSlow).toHaveBeenCalledTimes(1);
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('calls onSettled when a slow start finishes after all', async () => {
    const onSlow = vi.fn();
    const onSettled = vi.fn();
    let finish!: (v: { success: boolean }) => void;
    const ready = new Promise<{ success: boolean }>((resolve) => {
      finish = resolve;
    });
    watchSlowStart(ready, onSlow, onSettled);
    await vi.advanceTimersByTimeAsync(SLOW_START_MS);
    finish({ success: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('stays silent for a start that finishes in time', async () => {
    const onSlow = vi.fn();
    const onSettled = vi.fn();
    watchSlowStart(Promise.resolve({ success: true }), onSlow, onSettled);
    await vi.advanceTimersByTimeAsync(SLOW_START_MS * 2);
    expect(onSlow).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('a rejected readiness check also ends the notice', async () => {
    const onSettled = vi.fn();
    let fail!: (err: Error) => void;
    const ready = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    watchSlowStart(ready, vi.fn(), onSettled);
    await vi.advanceTimersByTimeAsync(SLOW_START_MS);
    fail(new Error('x'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });
});

describe('showSlowStartNotice', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('adds a polite status with the text and the running step, and removes it again', () => {
    const remove = showSlowStartNotice(SERVICE_FAILURE_TEXT.de, 'listen');
    const notice = document.querySelector('[role="status"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain(SERVICE_FAILURE_TEXT.de.slowStart);
    expect(notice?.textContent).toContain('listen');
    remove();
    expect(document.querySelector('[role="status"]')).toBeNull();
  });

  it('leaves the step out when none is known', () => {
    showSlowStartNotice(SERVICE_FAILURE_TEXT.en, null);
    const notice = document.querySelector('[role="status"]');
    expect(notice?.textContent).toBe(SERVICE_FAILURE_TEXT.en.slowStart);
  });

  it('has real text in all five languages', () => {
    const texts = Object.values(SERVICE_FAILURE_TEXT).map((t) => t.slowStart);
    expect(new Set(texts).size).toBe(5);
    for (const t of Object.values(SERVICE_FAILURE_TEXT)) {
      expect(t.slowStart.length).toBeGreaterThan(0);
      expect(t.slowStartStep).toContain('{step}');
    }
  });
});
