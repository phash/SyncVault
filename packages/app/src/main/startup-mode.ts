// "Start in tray": a launch at Windows login opens SyncVault in the tray
// instead of popping the window up on every logon. A launch by the user
// (shortcut, installer "run", second start) always shows the window — an app
// that starts invisible after a double-click looks broken.
//
// The login item carries AUTOSTART_ARG so the app can tell the two apart
// (`wasOpenedAtLogin` is macOS-only). The choice itself lives in a small JSON
// file in userData, not in the settings DB: the main process needs it before
// the window exists, and in service mode the DB belongs to the service.
//
// Review 2026-11-12 #54 (owner decision): the UI language lives here too. In
// service mode it is per user — the service DB is shared by every paired
// user — and the main process (tray, dialogs) reads it from this file.
import { readFileSync, writeFileSync } from 'node:fs';
import { isMainLocale, type MainLocale } from './main-i18n.js';

export const AUTOSTART_ARG = '--autostart';

export interface StartupPrefs {
  startInTray: boolean;
  /** The UI language this user chose (#54); absent until one was chosen. */
  language?: MainLocale;
}

const DEFAULT_PREFS: StartupPrefs = { startInTray: true };

export function readStartupPrefs(file: string): StartupPrefs {
  const prefs: StartupPrefs = { ...DEFAULT_PREFS };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null) {
      if ('startInTray' in parsed && typeof parsed.startInTray === 'boolean') {
        prefs.startInTray = parsed.startInTray;
      }
      if ('language' in parsed && typeof parsed.language === 'string') {
        if (isMainLocale(parsed.language)) prefs.language = parsed.language;
      }
    }
  } catch {
    /* missing or corrupt → default */
  }
  return prefs;
}

export function writeStartupPrefs(file: string, prefs: StartupPrefs): void {
  writeFileSync(
    file,
    JSON.stringify({
      startInTray: prefs.startInTray,
      ...(prefs.language !== undefined ? { language: prefs.language } : {}),
    }),
  );
}

/** Change some prefs and keep the others (#54: no write drops another's value). */
export function updateStartupPrefs(file: string, patch: Partial<StartupPrefs>): StartupPrefs {
  const next = { ...readStartupPrefs(file), ...patch };
  writeStartupPrefs(file, next);
  return next;
}

export function shouldStartHidden(argv: readonly string[], prefs: StartupPrefs): boolean {
  return prefs.startInTray && argv.includes(AUTOSTART_ARG);
}

const DEEP_LINK_PREFIX = 'syncvault://';

/**
 * The arguments for `app.relaunch()`. Electron's default re-uses the whole
 * command line: a login-started app came back hidden in the tray, and a deep
 * link that had started it was followed a second time. Everything else stays
 * (in dev the app path and the switches must survive).
 */
export function relaunchArgs(argv: readonly string[]): string[] {
  return argv.slice(1).filter((arg) => arg !== AUTOSTART_ARG && !arg.startsWith(DEEP_LINK_PREFIX));
}

/** The subset of Electron's `app` the login-item helpers use. */
export interface LoginItemApi {
  getLoginItemSettings(options?: { args?: string[] }): {
    openAtLogin: boolean;
    executableWillLaunchAtLogin: boolean;
  };
  setLoginItemSettings(settings: {
    openAtLogin: boolean;
    args?: string[];
    enabled?: boolean;
  }): void;
}

export function loginItemSettingsFor(enabled: boolean): { openAtLogin: boolean; args: string[] } {
  return { openAtLogin: enabled, args: [AUTOSTART_ARG] };
}

/** On Windows `openAtLogin` is true only when the registered args match. */
export function isAutostartEnabled(api: LoginItemApi): boolean {
  return api.getLoginItemSettings({ args: [AUTOSTART_ARG] }).openAtLogin;
}

/**
 * Before 0.10.5 the login item was registered without AUTOSTART_ARG, so a
 * login launch could not be recognised. Re-register it with the marker,
 * keeping a Task-Manager "disabled" state as it is. Returns true when it
 * rewrote the entry.
 */
export function migrateLegacyLoginItem(api: LoginItemApi, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return false;
  const legacy = api.getLoginItemSettings();
  if (!legacy.openAtLogin) return false;
  api.setLoginItemSettings({
    ...loginItemSettingsFor(true),
    enabled: legacy.executableWillLaunchAtLogin,
  });
  return true;
}
