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

import React, { lazy, useState, type ComponentType, type LazyExoticComponent } from 'react';

const failed = new Set<() => void>();

/** Lets every lazy component whose chunk failed load it again on its next render. */
export function retryFailedChunks(): void {
  const resets = [...failed];
  failed.clear();
  for (const reset of resets) reset();
}

/** A lazy page that can also be fetched ahead of its first render. */
export type PreloadableComponent<P extends object> = ComponentType<P> & {
  /**
   * Review 2026-11-12 #14: fetch the page now. A page preloaded before its
   * first render renders at once: nothing suspends, so no "Lade …" fallback
   * is committed and React's 300 ms reveal throttle never applies. Warming
   * only the module cache did not help — `React.lazy` still suspended.
   */
  preload: () => Promise<void>;
};

/**
 * `React.lazy` that can load again after `retryFailedChunks`. `load` resolves
 * to the page component itself (not a `{ default }` module).
 */
export function retryableLazy<P extends object>(
  load: () => Promise<ComponentType<P>>,
): PreloadableComponent<P> {
  let current: LazyExoticComponent<ComponentType<P>>;
  /** The page once it loaded; rendered directly by a later mount. */
  let resolved: ComponentType<P> | null = null;
  /** The load in flight or done — a preload and the first render share it. */
  let pending: Promise<ComponentType<P>> | null = null;
  const loadOnce = (): Promise<ComponentType<P>> => {
    pending ??= load().then(
      (component) => {
        resolved = component;
        return component;
      },
      (err: unknown) => {
        // The next attempt asks for the chunk again; the lazy that saw this
        // failure keeps it until `retryFailedChunks` (no render loop).
        pending = null;
        failed.add(fresh);
        throw err;
      },
    );
    return pending;
  };
  const fresh = (): void => {
    current = lazy(() => loadOnce().then((component) => ({ default: component })));
  };
  fresh();
  function RetryableLazy(props: P): React.JSX.Element {
    // Chosen once per mount: switching between the lazy wrapper and the page
    // itself would be a different element type, and remount the page.
    const [Direct] = useState<ComponentType<P> | null>(() => resolved);
    if (Direct !== null) return <Direct {...props} />;
    const Inner = current;
    return <Inner {...props} />;
  }
  return Object.assign(RetryableLazy, {
    preload: (): Promise<void> => loadOnce().then(() => undefined),
  });
}
