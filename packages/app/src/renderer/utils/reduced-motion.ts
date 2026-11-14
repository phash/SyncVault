// ---------------------------------------------------------------------------
// SyncVault — prefers-reduced-motion for motion driven from JS
// ---------------------------------------------------------------------------
// tokens.css stops CSS animations under `prefers-reduced-motion: reduce`, but
// it cannot reach a smooth `scrollIntoView` or React Flow's animated
// `fitView` (a d3 timer). Review 2026-11-12 #179: RDP sessions report reduced
// motion, so those glided anyway. The setting is read at call time, so a
// change during the session counts.
// ---------------------------------------------------------------------------

const REDUCE_QUERY = '(prefers-reduced-motion: reduce)';

export function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(REDUCE_QUERY).matches;
}

/** 'auto' (a jump) under reduced motion, 'smooth' otherwise. */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

/** 0 under reduced motion, else `ms` — for animated viewport changes. */
export function motionDuration(ms: number): number {
  return prefersReducedMotion() ? 0 : ms;
}
