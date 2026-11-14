// ---------------------------------------------------------------------------
// SyncVault — overlapping page loads report the newest outcome
// ---------------------------------------------------------------------------
// The pages reload their lists from several places: the event refresh (which
// retries a failed load, #58), the first load, and the actions' own
// `void loadData()` after Start / Stop / Pause. Only the newest load may
// land. A superseded load used to resolve `true` — "the newer one reports for
// itself" — but an action's reload reports to nobody: when it failed (a 429),
// the event refresh it had superseded saw `true` and never retried, and the
// page kept a stale run list. A superseded load now resolves with the outcome
// of the load that superseded it.
// ---------------------------------------------------------------------------

import { useCallback, useRef } from 'react';

/**
 * Wraps `load`. It receives `isCurrent()` — false once a newer call began —
 * and must not apply its results when that is false.
 */
export function useNewestLoad<A extends unknown[]>(
  load: (isCurrent: () => boolean, ...args: A) => Promise<boolean>,
): (...args: A) => Promise<boolean> {
  const seqRef = useRef(0);
  const latestRef = useRef<Promise<boolean> | null>(null);
  return useCallback(
    (...args: A): Promise<boolean> => {
      const seq = ++seqRef.current;
      const isCurrent = (): boolean => seq === seqRef.current;
      const run = load(isCurrent, ...args).then((ok) =>
        isCurrent() || latestRef.current === null ? ok : latestRef.current,
      );
      latestRef.current = run;
      return run;
    },
    [load],
  );
}
