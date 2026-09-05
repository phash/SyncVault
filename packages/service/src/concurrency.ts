// ---------------------------------------------------------------------------
// SyncVault — bounded-concurrency map
// ---------------------------------------------------------------------------
// `Promise.all(rows.map(async …))` starts EVERY task at once. For pure
// JavaScript that is free; for anything that occupies a libuv threadpool slot
// — `fs.promises.*`, `dns`, `crypto.pbkdf2` — it is not: the pool defaults to
// four threads, and a fan-out wider than that stalls every other async
// operation in the process behind it, not just the request that caused it.
//
// This is the helper for those cases. Order is preserved, so a caller can
// keep pairing results with their inputs by index.
// ---------------------------------------------------------------------------

/**
 * `array.map` with at most `limit` tasks in flight.
 *
 * Rejections behave like `Promise.all`: the first one rejects the whole call.
 * Tasks already running are not cancelled (nothing here can cancel an `fs`
 * call), but no further task is started.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const width = Math.max(1, Math.min(Math.floor(limit), items.length));
  const results = new Array<R>(items.length);
  let next = 0;

  // `width` workers pulling from one shared cursor, rather than fixed slices:
  // a slice-per-worker would leave the whole request waiting on whichever
  // slice happened to contain the one unreachable share.
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      // `noUncheckedIndexedAccess` — the bound above already guarantees this.
      const item = items[index] as T;
      results[index] = await task(item, index);
    }
  };

  await Promise.all(Array.from({ length: width }, worker));
  return results;
}

/**
 * A PROCESS-WIDE cap on how many of something may run at once.
 *
 * `mapWithConcurrency` bounds ONE call. That is not the same thing: the
 * backup-history route's own rate limit allows 30 requests inside a single
 * second, and thirty per-request bounds of four are one hundred and twenty
 * concurrent `access()` calls against a libuv pool of four. A gate shared by
 * every request is what actually bounds the pool occupancy.
 *
 * Waiters are served first-in-first-out, so a burst cannot starve the request
 * that arrived first.
 */
export interface ConcurrencyGate {
  run<T>(task: () => Promise<T>): Promise<T>;
  /** For tests and diagnostics. */
  readonly inFlight: number;
}

export function createGate(width: number): ConcurrencyGate {
  const limit = Math.max(1, Math.floor(width));
  const waiting: Array<() => void> = [];
  let active = 0;

  // The slot is TRANSFERRED to the next waiter rather than freed and re-taken.
  // Freeing it first would leave a window in which a fresh caller sees
  // `active < limit` and takes it too, putting `limit + 1` tasks in flight.
  function release(): void {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }

  return {
    get inFlight(): number {
      return active;
    },
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (active >= limit) {
        await new Promise<void>((resolve) => waiting.push(resolve));
      } else {
        active += 1;
      }
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}
