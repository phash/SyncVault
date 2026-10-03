// APP-17: the Theme setting was saved but never applied.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { applyTheme, isThemeSetting } from './theme.js';

type Listener = (e: { matches: boolean }) => void;

function stubMatchMedia(prefersLight: boolean): { fire: (light: boolean) => void } {
  const listeners = new Set<Listener>();
  const mql = {
    matches: prefersLight,
    addEventListener: vi.fn((_: string, l: Listener) => listeners.add(l)),
    removeEventListener: vi.fn((_: string, l: Listener) => listeners.delete(l)),
  };
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => mql),
  );
  return {
    fire: (light) => {
      mql.matches = light;
      for (const l of listeners) l({ matches: light });
    },
  };
}

describe('applyTheme', () => {
  afterEach(() => {
    applyTheme('dark');
    document.documentElement.removeAttribute('data-theme');
    vi.unstubAllGlobals();
  });

  it('sets data-theme for explicit light/dark', () => {
    stubMatchMedia(false);
    applyTheme('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    applyTheme('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('follows prefers-color-scheme for "system", live', () => {
    const media = stubMatchMedia(true);
    applyTheme('system');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    media.fire(false);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('stops following the OS once an explicit theme is chosen', () => {
    const media = stubMatchMedia(true);
    applyTheme('system');
    applyTheme('dark');
    media.fire(true);
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });
});

describe('isThemeSetting', () => {
  it('accepts only the three known values', () => {
    expect(isThemeSetting('light')).toBe(true);
    expect(isThemeSetting('system')).toBe(true);
    expect(isThemeSetting('auto')).toBe(false);
    expect(isThemeSetting(undefined)).toBe(false);
  });
});
