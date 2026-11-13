// ---------------------------------------------------------------------------
// SyncVault — a lazy page that can be loaded again after a failure
// ---------------------------------------------------------------------------
// React.lazy keeps the rejected promise of a chunk that failed to load (a
// file locked by a scanner for a moment). Every later render — the page
// boundary's Retry, leaving the page and coming back — threw that same
// error again, until the whole window was reloaded.
//
// A failed page keeps its failed lazy component (React retries a render on
// its own, and a fresh lazy there would load again and again in a loop).
// Only an explicit new attempt — the boundary's Retry, or the page boundary
// being moved to another page — calls `retryFailedChunks`, after which the
// next render asks for the chunk again.
// ---------------------------------------------------------------------------

import React, { lazy, type ComponentType, type LazyExoticComponent } from 'react';

const failed = new Set<() => void>();

/** Lets every lazy component whose chunk failed load it again on its next render. */
export function retryFailedChunks(): void {
  const resets = [...failed];
  failed.clear();
  for (const reset of resets) reset();
}

/**
 * `React.lazy` that can load again after `retryFailedChunks`. `load` resolves
 * to the page component itself (not a `{ default }` module).
 */
export function retryableLazy<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  let current: LazyExoticComponent<ComponentType<P>>;
  const fresh = (): void => {
    current = lazy(() =>
      load().then(
        (component) => ({ default: component }),
        (err: unknown) => {
          failed.add(fresh);
          throw err;
        },
      ),
    );
  };
  fresh();
  function RetryableLazy(props: P): React.JSX.Element {
    const Inner = current;
    return <Inner {...props} />;
  }
  return RetryableLazy;
}
