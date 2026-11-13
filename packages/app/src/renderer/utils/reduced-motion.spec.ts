// ---------------------------------------------------------------------------
// SyncVault — motion driven from JS honours prefers-reduced-motion (#179)
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, it, vi } from 'vitest';
import { motionDuration, prefersReducedMotion, scrollBehavior } from './reduced-motion.js';

function stubMatchMedia(matches: boolean | null): void {
  const value =
    matches === null
      ? undefined
      : vi.fn((query: string) => ({
          matches: query === '(prefers-reduced-motion: reduce)' && matches,
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }));
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value });
}

describe('reduced motion (review 2026-11-12 #179)', () => {
  const original = window.matchMedia;
  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: original,
    });
  });

  it('reduce: no smooth scroll and no animated viewport', () => {
    stubMatchMedia(true);
    expect(prefersReducedMotion()).toBe(true);
    expect(scrollBehavior()).toBe('auto');
    expect(motionDuration(300)).toBe(0);
  });

  it('no preference: smooth scroll and the given duration', () => {
    stubMatchMedia(false);
    expect(prefersReducedMotion()).toBe(false);
    expect(scrollBehavior()).toBe('smooth');
    expect(motionDuration(200)).toBe(200);
  });

  it('without matchMedia: animates as before', () => {
    stubMatchMedia(null);
    expect(prefersReducedMotion()).toBe(false);
    expect(scrollBehavior()).toBe('smooth');
  });

  it('reads the setting at call time, so a change during the session counts', () => {
    stubMatchMedia(false);
    expect(scrollBehavior()).toBe('smooth');
    stubMatchMedia(true);
    expect(scrollBehavior()).toBe('auto');
  });
});
