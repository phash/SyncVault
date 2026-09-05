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
