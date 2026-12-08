// ---------------------------------------------------------------------------
// SyncVault — shared service path resolution
// ---------------------------------------------------------------------------
// Extracted so both the standalone service entry point (service-main.ts) and
// the CLI can locate the same persistent data directory / DB without the CLI
// having to import the service entry point (which has launch side effects).
// service-main.ts imports `resolveDataDir` from here — the only copy.
// ---------------------------------------------------------------------------

import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';

/**
 * Resolve SyncVault's persistent service data directory.
 *
 * - `SYNCVAULT_DATA_DIR` override wins (testing / relocated data dir).
 * - Windows: `<SV_MACHINE_DATA_DIR>\SyncVault` when the setup handed over the
 *   known-folder data root (review B7: the elevated setup inherits the
 *   user's environment, where ProgramData can point anywhere), else
 *   `%ProgramData%\SyncVault` (per-machine).
 * - macOS:   `~/Library/Application Support/SyncVault`.
 * - Linux:   `$XDG_STATE_HOME/syncvault` or `~/.local/state/syncvault`.
 */
export function resolveDataDir(): string {
  const override = process.env['SYNCVAULT_DATA_DIR'];
  if (override) return path.resolve(override);

  if (process.platform === 'win32') {
    const machine = process.env['SV_MACHINE_DATA_DIR'];
    if (machine !== undefined && isAbsoluteMachineDir(machine)) {
      return path.join(machine, 'SyncVault');
    }
    const programData = process.env['ProgramData'] ?? 'C:\\ProgramData';
    return path.join(programData, 'SyncVault');
  }

  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'SyncVault');
  }

  const xdgState = process.env['XDG_STATE_HOME'];
  const base =
    xdgState && path.isAbsolute(xdgState) ? xdgState : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'syncvault');
}

/**
 * A drive-absolute Windows path (`C:\…`); on a POSIX host (the specs) also
 * `/…`. A relative or UNC value is ignored.
 */
function isAbsoluteMachineDir(dir: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(dir)) return true;
  return path.sep === '/' && dir.startsWith('/');
}

/** Absolute path to the persistent service SQLite database. */
export function getDbPath(): string {
  return path.join(resolveDataDir(), 'syncvault.db');
}

/**
 * Electron names the app's `userData` folder after package.json's `name`
 * (`@syncvault/app` — there is no `productName` there), so the packaged app
 * keeps its data in `<base>/@syncvault/app` (review 2026-11-12 #100).
 * `paths.spec.ts` pins this to packages/app/package.json.
 */
export const APP_USER_DATA_SEGMENTS = ['@syncvault', 'app'] as const;

/** The folder the CLI looked in before #100; still read for older installs. */
const LEGACY_APP_USER_DATA_NAME = 'SyncVault';

/** Where the per-user config folders live on this platform. */
function appUserDataBase(): string {
  if (process.platform === 'win32') {
    return process.env['APPDATA'] ?? path.join(os.homedir(), 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  const xdgConfig = process.env['XDG_CONFIG_HOME'];
  return xdgConfig && path.isAbsolute(xdgConfig) ? xdgConfig : path.join(os.homedir(), '.config');
}

/**
 * The desktop app's per-user data directory — Electron's `userData`. This is
 * where the app keeps ITS database, which is a different file from the
 * service's (SVC-13).
 *
 * - Windows: `%APPDATA%\@syncvault\app`.
 * - macOS:   `~/Library/Application Support/@syncvault/app`.
 * - Linux:   `$XDG_CONFIG_HOME/@syncvault/app` or `~/.config/@syncvault/app`.
 *
 * The legacy `<base>/SyncVault` is still read: the folder holding a database
 * wins, then a folder that exists, then the one Electron uses. Nothing is
 * moved — this only follows where the data really is.
 */
export function resolveAppUserDataDir(): string {
  const base = appUserDataBase();
  const candidates = [
    path.join(base, ...APP_USER_DATA_SEGMENTS),
    path.join(base, LEGACY_APP_USER_DATA_NAME),
  ];
  const withDb = candidates.find((dir) => existsSync(path.join(dir, 'syncvault.db')));
  if (withDb !== undefined) return withDb;
  const existing = candidates.find((dir) => existsSync(dir));
  return existing ?? path.join(base, ...APP_USER_DATA_SEGMENTS);
}

/** Absolute path to the desktop app's per-user SQLite database. */
export function getAppDbPath(): string {
  return path.join(resolveAppUserDataDir(), 'syncvault.db');
}
