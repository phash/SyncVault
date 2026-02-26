// ---------------------------------------------------------------------------
// SyncVault — Windows Shell Extension Registry Helper
// Registers "Sync with SyncVault" context menu entry via reg.exe
// ---------------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { RegistryError } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const REGISTRY_KEY = 'HKCU\\Software\\Classes\\Directory\\shell\\SyncVault';
const COMMAND_KEY = `${REGISTRY_KEY}\\command`;
const MENU_LABEL = 'Sync with SyncVault';
const COMMAND_TEMPLATE = 'syncvault run --source "%V"';

// ---------------------------------------------------------------------------
// RegistryHelper
// ---------------------------------------------------------------------------

export class RegistryHelper {
  private readonly isWindows: boolean;

  constructor() {
    this.isWindows = process.platform === 'win32';
  }

  /**
   * Register the "Sync with SyncVault" context menu entry in the Windows
   * Registry under HKCU\Software\Classes\Directory\shell\SyncVault.
   *
   * No-op on non-Windows platforms.
   */
  register(): void {
    if (!this.isWindows) {
      return;
    }

    try {
      // Create the shell key with the display label
      execFileSync('reg.exe', [
        'add',
        REGISTRY_KEY,
        '/ve',
        '/d',
        MENU_LABEL,
        '/f',
      ]);

      // Set the Icon value (optional, uses syncvault.exe icon)
      execFileSync('reg.exe', [
        'add',
        REGISTRY_KEY,
        '/v',
        'Icon',
        '/d',
        'syncvault.exe',
        '/f',
      ]);

      // Create the command sub-key with the CLI invocation
      execFileSync('reg.exe', [
        'add',
        COMMAND_KEY,
        '/ve',
        '/d',
        COMMAND_TEMPLATE,
        '/f',
      ]);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new RegistryError('register', message);
    }
  }

  /**
   * Remove the "Sync with SyncVault" context menu entry from the Windows
   * Registry.
   *
   * No-op on non-Windows platforms.
   */
  unregister(): void {
    if (!this.isWindows) {
      return;
    }

    try {
      execFileSync('reg.exe', [
        'delete',
        REGISTRY_KEY,
        '/f',
      ]);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new RegistryError('unregister', message);
    }
  }

  /**
   * Check whether the "Sync with SyncVault" context menu entry is currently
   * registered.
   *
   * Returns false on non-Windows platforms.
   */
  isRegistered(): boolean {
    if (!this.isWindows) {
      return false;
    }

    try {
      execFileSync('reg.exe', [
        'query',
        REGISTRY_KEY,
      ]);
      return true;
    } catch {
      return false;
    }
  }
}
