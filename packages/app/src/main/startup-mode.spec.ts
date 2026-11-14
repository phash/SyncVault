import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTOSTART_ARG,
  isAutostartEnabled,
  loginItemSettingsFor,
  migrateLegacyLoginItem,
  readStartupPrefs,
  relaunchArgs,
  shouldStartHidden,
  writeStartupPrefs,
  updateStartupPrefs,
  type LoginItemApi,
} from './startup-mode.js';

function loginItemApi(registered: string[] | null, approved = true): LoginItemApi {
  return {
    getLoginItemSettings: vi.fn((options?: { args?: string[] }) => {
      const args = options?.args ?? [];
      const matches = registered !== null && args.join(' ') === registered.join(' ');
      return { openAtLogin: matches, executableWillLaunchAtLogin: registered !== null && approved };
    }),
    setLoginItemSettings: vi.fn(),
  };
}

describe('startup prefs', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'sv-startup-'));
    file = path.join(dir, 'startup-prefs.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('defaults to starting in the tray when nothing is stored', () => {
    expect(readStartupPrefs(file)).toEqual({ startInTray: true });
  });

  it('round-trips the stored choice', () => {
    writeStartupPrefs(file, { startInTray: false });
    expect(readStartupPrefs(file)).toEqual({ startInTray: false });
    writeStartupPrefs(file, { startInTray: true });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ startInTray: true });
  });

  // Review 2026-11-12 #54: in service mode the UI language is per user and
  // lives here, next to startInTray.
  it('keeps the UI language and startInTray together', () => {
    writeStartupPrefs(file, { startInTray: false, language: 'en' });
    expect(readStartupPrefs(file)).toEqual({ startInTray: false, language: 'en' });
    updateStartupPrefs(file, { startInTray: true });
    expect(readStartupPrefs(file)).toEqual({ startInTray: true, language: 'en' });
    updateStartupPrefs(file, { language: 'fr' });
    expect(readStartupPrefs(file)).toEqual({ startInTray: true, language: 'fr' });
  });

  it('ignores an unsupported language and keeps the rest', () => {
    writeFileSync(file, JSON.stringify({ startInTray: false, language: 'xx' }));
    expect(readStartupPrefs(file)).toEqual({ startInTray: false });
    writeFileSync(file, JSON.stringify({ startInTray: 'no', language: 'it' }));
    expect(readStartupPrefs(file)).toEqual({ startInTray: true, language: 'it' });
  });

  it('falls back to the default for a corrupt or foreign file', () => {
    writeFileSync(file, '{not json');
    expect(readStartupPrefs(file)).toEqual({ startInTray: true });
    writeFileSync(file, JSON.stringify({ startInTray: 'no' }));
    expect(readStartupPrefs(file)).toEqual({ startInTray: true });
  });
});

describe('shouldStartHidden', () => {
  it('hides the window only for a login launch with start-in-tray on', () => {
    expect(shouldStartHidden(['SyncVault.exe', AUTOSTART_ARG], { startInTray: true })).toBe(true);
  });

  it('shows the window for a launch by the user, even with start-in-tray on', () => {
    expect(shouldStartHidden(['SyncVault.exe'], { startInTray: true })).toBe(false);
  });

  it('shows the window for a login launch with start-in-tray off', () => {
    expect(shouldStartHidden(['SyncVault.exe', AUTOSTART_ARG], { startInTray: false })).toBe(false);
  });
});

// Review 2026-11-12 #60: "Dienst neu starten" relaunched with the inherited
// command line — `--autostart` brought the app back hidden in the tray.
describe('relaunchArgs', () => {
  it('drops the executable, the autostart marker and a deep link', () => {
    expect(
      relaunchArgs(['C:/SyncVault.exe', '--autostart', 'syncvault://pair?x=1', '--foo']),
    ).toEqual(['--foo']);
  });

  it('keeps the dev app path', () => {
    expect(relaunchArgs(['electron', '.', '--autostart'])).toEqual(['.']);
  });

  it('a relaunched app shows its window', () => {
    const argv = ['SyncVault.exe', ...relaunchArgs(['SyncVault.exe', '--autostart'])];
    expect(shouldStartHidden(argv, { startInTray: true })).toBe(false);
  });
});

describe('login item', () => {
  it('registers the login item with the autostart marker', () => {
    expect(loginItemSettingsFor(true)).toEqual({ openAtLogin: true, args: [AUTOSTART_ARG] });
    expect(loginItemSettingsFor(false)).toEqual({ openAtLogin: false, args: [AUTOSTART_ARG] });
  });

  it('reads the state of the marked login item', () => {
    expect(isAutostartEnabled(loginItemApi([AUTOSTART_ARG]))).toBe(true);
    expect(isAutostartEnabled(loginItemApi(null))).toBe(false);
  });

  it('re-registers a pre-tray login item (no marker) with the marker', () => {
    const api = loginItemApi([]);
    expect(migrateLegacyLoginItem(api, 'win32')).toBe(true);
    expect(api.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      args: [AUTOSTART_ARG],
      enabled: true,
    });
  });

  it('keeps a legacy login item disabled in Task Manager disabled', () => {
    const api = loginItemApi([], false);
    migrateLegacyLoginItem(api, 'win32');
    expect(api.setLoginItemSettings).toHaveBeenCalledWith({
      openAtLogin: true,
      args: [AUTOSTART_ARG],
      enabled: false,
    });
  });

  it('leaves a marked or missing login item alone', () => {
    const marked = loginItemApi([AUTOSTART_ARG]);
    const missing = loginItemApi(null);
    expect(migrateLegacyLoginItem(marked, 'win32')).toBe(false);
    expect(migrateLegacyLoginItem(missing, 'win32')).toBe(false);
    expect(marked.setLoginItemSettings).not.toHaveBeenCalled();
    expect(missing.setLoginItemSettings).not.toHaveBeenCalled();
  });

  it('does nothing outside Windows', () => {
    const api = loginItemApi([]);
    expect(migrateLegacyLoginItem(api, 'linux')).toBe(false);
    expect(api.setLoginItemSettings).not.toHaveBeenCalled();
  });
});
