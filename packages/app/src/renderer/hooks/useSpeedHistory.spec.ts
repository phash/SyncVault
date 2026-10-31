import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { SPEED_HISTORY_SAMPLES, useSpeedHistory } from './useSpeedHistory.js';

afterEach(() => {
  vi.useRealTimers();
});

function tick(times: number): void {
  for (let i = 0; i < times; i++) {
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  }
}

describe('useSpeedHistory', () => {
  it('takes one sample per second', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSpeedHistory('k-five', 42));
    tick(5);
    expect(result.current).toHaveLength(5);
    expect(result.current.every((v) => v === 42)).toBe(true);
  });

  it('stores null as 0', () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useSpeedHistory('k-null', null));
    tick(2);
    expect(result.current).toEqual([0, 0]);
  });

  it('samples the latest value', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ v }) => useSpeedHistory('k-latest', v), {
      initialProps: { v: 1 },
    });
    tick(1);
    rerender({ v: 7 });
    tick(1);
    expect(result.current).toEqual([1, 7]);
  });

  it('keeps at most 180 samples (3 min)', () => {
    vi.useFakeTimers();
    expect(SPEED_HISTORY_SAMPLES).toBe(180);
    const { result } = renderHook(() => useSpeedHistory('k-cap', 1));
    tick(200);
    expect(result.current).toHaveLength(180);
  });

  it('drops the buffer when the key changes', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ k }) => useSpeedHistory(k, 5), {
      initialProps: { k: 'k-a' },
    });
    tick(3);
    expect(result.current).toHaveLength(3);
    rerender({ k: 'k-b' });
    expect(result.current).toHaveLength(0);
    // Back to the old key: it starts empty, its buffer was dropped.
    rerender({ k: 'k-a' });
    expect(result.current).toHaveLength(0);
  });

  it('keeps the curve across a remount with the same key', () => {
    vi.useFakeTimers();
    const first = renderHook(() => useSpeedHistory('k-remount', 3));
    tick(4);
    first.unmount();
    const second = renderHook(() => useSpeedHistory('k-remount', 3));
    expect(second.result.current).toHaveLength(4);
  });

  it('two users of one key do not sample twice per second', () => {
    vi.useFakeTimers();
    const a = renderHook(() => useSpeedHistory('k-shared', 2));
    const b = renderHook(() => useSpeedHistory('k-shared', 2));
    tick(3);
    expect(a.result.current).toHaveLength(3);
    expect(b.result.current).toHaveLength(3);
  });
});
