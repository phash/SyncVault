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

/**
 * Resolve SyncVault's persistent service data directory.
 *
 * - `SYNCVAULT_DATA_DIR` override wins (testing / relocated data dir).
 * - Windows: `%ProgramData%\SyncVault` (per-machine).
 * - macOS:   `~/Library/Application Support/SyncVault`.
 * - Linux:   `$XDG_STATE_HOME/syncvault` or `~/.local/state/syncvault`.
 */
export function resolveDataDir(): string {
  const override = process.env['SYNCVAULT_DATA_DIR'];
  if (override) return path.resolve(override);

  if (process.platform === 'win32') {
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

/** Absolute path to the persistent service SQLite database. */
export function getDbPath(): string {
  return path.join(resolveDataDir(), 'syncvault.db');
}

/**
 * The desktop app's per-user data directory — Electron's `userData` for the
 * `SyncVault` product name. This is where the app keeps ITS database, which
 * is a different file from the service's (SVC-13).
 *
 * - Windows: `%APPDATA%\SyncVault`.
 * - macOS:   `~/Library/Application Support/SyncVault`.
 * - Linux:   `$XDG_CONFIG_HOME/SyncVault` or `~/.config/SyncVault`.
 */
export function resolveAppUserDataDir(): string {
  if (process.platform === 'win32') {
    const appData = process.env['APPDATA'] ?? path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'SyncVault');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'SyncVault');
  }
  const xdgConfig = process.env['XDG_CONFIG_HOME'];
  const base =
    xdgConfig && path.isAbsolute(xdgConfig) ? xdgConfig : path.join(os.homedir(), '.config');
  return path.join(base, 'SyncVault');
}

/** Absolute path to the desktop app's per-user SQLite database. */
export function getAppDbPath(): string {
  return path.join(resolveAppUserDataDir(), 'syncvault.db');
}
