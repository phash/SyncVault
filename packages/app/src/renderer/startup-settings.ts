// ---------------------------------------------------------------------------
// SyncVault — language and theme at start
// ---------------------------------------------------------------------------
// The language and the theme live in the service's settings. The window is
// up before the service is, so the first request for them can fail — and the
// one-shot load that used to sit in main.tsx then left the whole session
// German and dark (Review 2026-11-12 #25). Three steps now:
//
//   1. `applyRememberedSettings` — at once, before the service answered: what
//      the last session applied (localStorage), else the display language of
//      the system. The window, tray and dialogs agree on a fresh profile
//      (#102), and a returning user sees no German/dark flash.
//   2. `loadStartupSettings` — the service's answer is authoritative and
//      overwrites step 1.
//   3. `loadStartupSettingsWithRetry` — a bounded number of further attempts,
//      each with a fresh token (it is null before the service listens, and in
//      service mode until the listener is verified).
//
// The detected language is never written to the service: the stored setting
// stays the explicit choice of the user, and the main process resolves the
// same way (`resolveMainLocale`).
//
// Review 2026-11-12 #54 (owner decision): linked to the Windows service the
// language and the theme are per user. The service DB is shared by every
// paired user, so step 2 does not apply its values there — this user's own
// (localStorage, per Windows profile) stay — and main hears the language
// (`reportLanguage`) for the tray and its dialogs.
// ---------------------------------------------------------------------------

import { resolveUiLanguage, type SupportedLanguage } from './i18n/index.js';
import { isThemeSetting, type ThemeSetting } from './utils/theme.js';
import { SERVICE_BASE_URL } from '../shared/service-endpoint.js';

const LANGUAGE_KEY = 'syncvault.ui.language';
const THEME_KEY = 'syncvault.ui.theme';

type UiStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface StartupSettingsDeps {
  /** The token the main process released; null when there is none (yet). */
  getToken: () => Promise<string | null | undefined>;
  fetchImpl: typeof fetch;
  applyTheme: (theme: ThemeSetting) => void;
  changeLanguage: (language: SupportedLanguage) => Promise<unknown>;
  currentLanguage: () => string;
  /** `navigator.language`. */
  systemLocale: () => string | undefined;
  /** `localStorage`, or null where there is none. */
  storage: UiStorage | null;
  delay: (ms: number) => Promise<void>;
  /** #54: true when linked to the Windows service (language/theme per user). */
  perUser?: () => Promise<boolean>;
  /** #54: tell the main process the language the window applied. */
  reportLanguage?: (language: SupportedLanguage) => void;
}

function readStored(storage: UiStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    // Blocked storage: start without the remembered value.
    return null;
  }
}

/** Remember what the UI shows, for the first moments of the next start. */
export function rememberUiSettings(
  storage: UiStorage | null,
  settings: { language?: string; theme?: string },
): void {
  try {
    if (settings.language) storage?.setItem(LANGUAGE_KEY, settings.language);
    if (settings.theme) storage?.setItem(THEME_KEY, settings.theme);
  } catch {
    // Only a convenience — the service value is applied either way.
  }
}

async function switchLanguage(deps: StartupSettingsDeps, target: SupportedLanguage): Promise<void> {
  if (target !== deps.currentLanguage()) await deps.changeLanguage(target);
}

/**
 * Step 1's language switch while it may still be loading its locale chunk.
 * i18next changes `language` only once the chunk is there, so step 2 waits
 * for it before comparing — else a fast service answer saw the old language,
 * skipped its own switch, and step 1 finished last and won.
 */
const rememberedSwitch = new WeakMap<StartupSettingsDeps, Promise<void>>();

/** Step 1: what is known without the service. Does not wait for anything. */
export function applyRememberedSettings(deps: StartupSettingsDeps): void {
  const theme = readStored(deps.storage, THEME_KEY);
  if (isThemeSetting(theme)) deps.applyTheme(theme);
  const target = resolveUiLanguage(readStored(deps.storage, LANGUAGE_KEY), deps.systemLocale());
  // Not awaited: the first paint must not wait for a locale chunk (START-02).
  // Until it is loaded the bundled German stays on screen.
  const pending = switchLanguage(deps, target).catch(() => undefined);
  rememberedSwitch.set(deps, pending);
}

/**
 * Step 2: load the settings from the service and apply them. True only when
 * they were loaded; false for a refused connection or a non-OK answer.
 */
export async function loadStartupSettings(deps: StartupSettingsDeps): Promise<boolean> {
  if (deps.perUser !== undefined && (await deps.perUser().catch(() => false))) {
    return applyPerUserSettings(deps);
  }
  let settings: Record<string, unknown>;
  try {
    const token = (await deps.getToken()) ?? '';
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await deps.fetchImpl(`${SERVICE_BASE_URL}/api/settings`, { headers });
    if (!res.ok) return false;
    const json: unknown = await res.json();
    if (typeof json !== 'object' || json === null) return false;
    const data: unknown = 'data' in json ? json.data : json;
    if (typeof data !== 'object' || data === null) return false;
    settings = { ...data };
  } catch {
    return false;
  }

  const storedTheme = settings['theme'];
  const theme: ThemeSetting = isThemeSetting(storedTheme) ? storedTheme : 'system';
  deps.applyTheme(theme);

  const storedLanguage = settings['language'];
  const language = resolveUiLanguage(
    typeof storedLanguage === 'string' ? storedLanguage : undefined,
    deps.systemLocale(),
  );
  try {
    await rememberedSwitch.get(deps);
    await switchLanguage(deps, language);
  } catch {
    // A locale chunk that does not load leaves the bundled German in place.
  }
  rememberUiSettings(deps.storage, { language, theme });
  deps.reportLanguage?.(language);
  return true;
}

/** #54: service mode — this user's remembered values, never the shared DB's. */
async function applyPerUserSettings(deps: StartupSettingsDeps): Promise<boolean> {
  const { language, theme } = rememberedUiSettings(deps.storage, deps.systemLocale());
  deps.applyTheme(theme);
  try {
    await rememberedSwitch.get(deps);
    await switchLanguage(deps, language);
  } catch {
    // A locale chunk that does not load leaves the bundled German in place.
  }
  deps.reportLanguage?.(language);
  return true;
}

/**
 * #54: the language and theme this user last applied (localStorage), the
 * system language and the system theme when none is remembered.
 */
export function rememberedUiSettings(
  storage: UiStorage | null,
  systemLocale: string | undefined,
): { language: SupportedLanguage; theme: ThemeSetting } {
  const theme = readStored(storage, THEME_KEY);
  return {
    language: resolveUiLanguage(readStored(storage, LANGUAGE_KEY), systemLocale),
    theme: isThemeSetting(theme) ? theme : 'system',
  };
}

/** Step 3: `loadStartupSettings`, repeated while the service is not there. */
export async function loadStartupSettingsWithRetry(
  deps: StartupSettingsDeps,
  attempts = 4,
  delayMs = 500,
): Promise<boolean> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (await loadStartupSettings(deps)) return true;
    if (attempt < attempts) await deps.delay(delayMs);
  }
  console.warn(
    `[startup] language and theme could not be loaded from the service (${attempts} attempts)`,
  );
  return false;
}
