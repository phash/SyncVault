// ---------------------------------------------------------------------------
// SyncVault — overlapping page loads report the newest outcome
// ---------------------------------------------------------------------------
// A page load that a newer one supersedes used to resolve `true` ("the newer
// one reports for itself"). But the newer one is often an action's
// `void loadData()` whose result nobody reads: when IT failed (a 429), the
// event refresh that was superseded saw `true` and never retried.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useNewestLoad } from './useNewestLoad.js';

function deferred(): { promise: Promise<boolean>; resolve: (ok: boolean) => void } {
  let resolve: (ok: boolean) => void = () => {};
  const promise = new Promise<boolean>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('useNewestLoad', () => {
  it('a superseded load reports the outcome of the load that superseded it', async () => {
    const first = deferred();
    const second = deferred();
    const queue = [first, second];
    const { result } = renderHook(() =>
      useNewestLoad(async (isCurrent: () => boolean) => {
        const ok = await queue.shift()!.promise;
        return isCurrent() ? ok : true;
      }),
    );

    const refresh = result.current();
    const action = result.current();
    first.resolve(true);
    second.resolve(false);

    await expect(action).resolves.toBe(false);
    await expect(refresh).resolves.toBe(false);
  });

  it('a load nobody superseded reports its own outcome', async () => {
    const { result } = renderHook(() => useNewestLoad(async () => false));
    await expect(result.current()).resolves.toBe(false);
  });

  it('passes its arguments through', async () => {
    const seen: unknown[] = [];
    const { result } = renderHook(() =>
      useNewestLoad(async (_isCurrent: () => boolean, background?: boolean) => {
        seen.push(background);
        return true;
      }),
    );
    await result.current(true);
    expect(seen).toEqual([true]);
  });
});
