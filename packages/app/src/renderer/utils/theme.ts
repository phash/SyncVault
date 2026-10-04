// ---------------------------------------------------------------------------
// SyncVault — theme application (APP-17)
// ---------------------------------------------------------------------------
// `tokens.css` defines the dark palette on `:root` and overrides it under
// `[data-theme='light']`. The Settings page stored a theme choice that nothing
// ever applied; this module is the one place that turns the setting into the
// `data-theme` attribute, including "system" (follows prefers-color-scheme,
// live, while that choice is active).
// ---------------------------------------------------------------------------

export type ThemeSetting = 'light' | 'dark' | 'system';

export function isThemeSetting(value: unknown): value is ThemeSetting {
  return value === 'light' || value === 'dark' || value === 'system';
}

const LIGHT_QUERY = '(prefers-color-scheme: light)';

/** Detaches the OS listener of a previous "system" choice. */
let detachSystemListener: (() => void) | null = null;

function setAttribute(resolved: 'light' | 'dark'): void {
  document.documentElement.setAttribute('data-theme', resolved);
}

/** Apply `setting` to the document. Safe to call repeatedly. */
export function applyTheme(setting: ThemeSetting): void {
  detachSystemListener?.();
  detachSystemListener = null;

  if (setting !== 'system') {
    setAttribute(setting);
    return;
  }

  const mql = typeof window.matchMedia === 'function' ? window.matchMedia(LIGHT_QUERY) : null;
  if (!mql) {
    setAttribute('dark');
    return;
  }
  setAttribute(mql.matches ? 'light' : 'dark');
  const onChange = (e: { matches: boolean }): void => setAttribute(e.matches ? 'light' : 'dark');
  mql.addEventListener('change', onChange);
  detachSystemListener = () => mql.removeEventListener('change', onChange);
}
