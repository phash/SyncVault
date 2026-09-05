// ---------------------------------------------------------------------------
// SyncVault — bounded-concurrency map tests (M4)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { createGate, mapWithConcurrency } from './concurrency.js';

/** Records the highest number of tasks that were ever in flight together. */
function tracker(): { peak: number; run: <R>(body: () => Promise<R>) => Promise<R> } {
  const state = { inFlight: 0, peak: 0 };
  return {
    get peak() {
      return state.peak;
    },
    run: async <R>(body: () => Promise<R>): Promise<R> => {
      state.inFlight += 1;
      state.peak = Math.max(state.peak, state.inFlight);
      try {
        return await body();
      } finally {
        state.inFlight -= 1;
      }
    },
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

describe('mapWithConcurrency', () => {
  it('never runs more than `limit` tasks at once', async () => {
    const t = tracker();
    const items = Array.from({ length: 50 }, (_, i) => i);
    await mapWithConcurrency(items, 4, (n) =>
      t.run(async () => {
        await tick();
        return n;
      }),
    );
    expect(t.peak).toBeLessThanOrEqual(4);
    // And it really did overlap — a sequential implementation would also
    // satisfy the bound above, and that is not what this is for.
    expect(t.peak).toBeGreaterThan(1);
  });

  it('preserves input order in the results', async () => {
    // Deliberately inverted delays: the last item finishes first.
    const items = [0, 1, 2, 3, 4, 5, 6, 7];
    const result = await mapWithConcurrency(items, 3, async (n) => {
      await new Promise((resolve) => setTimeout(resolve, (items.length - n) % 5));
      return `v${n}`;
    });
    expect(result).toEqual(items.map((n) => `v${n}`));
  });

  it('visits every item exactly once', async () => {
    const seen: number[] = [];
    await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8, 9], 3, async (n) => {
      await tick();
      seen.push(n);
      return n;
    });
    expect(seen.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('returns [] for an empty input without starting a worker', async () => {
    let called = 0;
    const result = await mapWithConcurrency([], 4, async () => {
      called += 1;
      return 1;
    });
    expect(result).toEqual([]);
    expect(called).toBe(0);
  });

  it('rejects like Promise.all and starts no further task after a failure', async () => {
    let started = 0;
    await expect(
      mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 2, async (n) => {
        started += 1;
        await tick();
        if (n === 2) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
    // Two workers, one of which died on its first item: the survivor may run
    // on for a moment, but the remaining six were never all started.
    expect(started).toBeLessThan(8);
  });

  it('clamps a nonsensical limit instead of stalling', async () => {
    expect(await mapWithConcurrency([1, 2, 3], 0, async (n) => n * 2)).toEqual([2, 4, 6]);
    expect(await mapWithConcurrency([1, 2, 3], -5, async (n) => n * 2)).toEqual([2, 4, 6]);
  });
});

describe('createGate (M4)', () => {
  it('never lets more than `width` tasks run at once, across callers', async () => {
    // The point a per-call bound cannot make: two SEPARATE callers still add
    // up to `width`, not to `2 × width`.
    const gate = createGate(2);
    let inFlight = 0;
    let peak = 0;
    const task = async (): Promise<void> => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
    };

    await Promise.all([
      ...Array.from({ length: 6 }, () => gate.run(task)),
      ...Array.from({ length: 6 }, () => gate.run(task)),
    ]);

    expect(peak).toBe(2);
    expect(gate.inFlight).toBe(0);
  });

  it('frees the slot when a task rejects', async () => {
    const gate = createGate(1);
    await expect(gate.run(async () => Promise.reject(new Error('kaputt')))).rejects.toThrow(
      'kaputt',
    );
    expect(gate.inFlight).toBe(0);
    await expect(gate.run(async () => 'weiter')).resolves.toBe('weiter');
  });

  it('serves waiters first-in-first-out', async () => {
    const gate = createGate(1);
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3, 4].map((n) =>
        gate.run(async () => {
          order.push(n);
          await new Promise((resolve) => setTimeout(resolve, 1));
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3, 4]);
  });

  it('treats a width below one as one', async () => {
    const gate = createGate(0);
    let peak = 0;
    let inFlight = 0;
    await Promise.all(
      [1, 2, 3].map(() =>
        gate.run(async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 1));
          inFlight -= 1;
        }),
      ),
    );
    expect(peak).toBe(1);
  });
});
