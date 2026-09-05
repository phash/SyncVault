// ---------------------------------------------------------------------------
// SyncVault — RegistryHelper Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RegistryError } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Mock child_process
// ---------------------------------------------------------------------------

const mockExecFileSync = vi.fn();

// PARTIAL mock: only `execFileSync` is stubbed. Replacing the whole module
// starves every other importer in the graph — `@syncvault/core` reaches
// `sevenzip.ts`, which promisifies `execFile` at module scope, and a total
// mock made that a load-time "No execFile export is defined" failure here.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));

// Import after mock setup
import { RegistryHelper } from './registry-helper.js';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RegistryHelper', () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    mockExecFileSync.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  function setPlatform(platform: string): void {
    Object.defineProperty(process, 'platform', { value: platform });
  }

  // ---------------------------------------------------------------------------
  // register()
  // ---------------------------------------------------------------------------

  describe('register', () => {
    it('should call reg.exe add for the shell key and command key on Windows', () => {
      setPlatform('win32');
      const helper = new RegistryHelper();

      helper.register();

      // Should be called 3 times: shell key (default value), Icon value, command key
      expect(mockExecFileSync).toHaveBeenCalledTimes(3);

      // First call: add the shell key with label
      expect(mockExecFileSync).toHaveBeenNthCalledWith(1, 'reg.exe', [
        'add',
        'HKCU\\Software\\Classes\\Directory\\shell\\SyncVault',
        '/ve',
        '/d',
        'Sync with SyncVault',
        '/f',
      ]);

      // Second call: set the Icon value
      expect(mockExecFileSync).toHaveBeenNthCalledWith(2, 'reg.exe', [
        'add',
        'HKCU\\Software\\Classes\\Directory\\shell\\SyncVault',
        '/v',
        'Icon',
        '/d',
        'syncvault.exe',
        '/f',
      ]);

      // Third call: add the command sub-key
      expect(mockExecFileSync).toHaveBeenNthCalledWith(3, 'reg.exe', [
        'add',
        'HKCU\\Software\\Classes\\Directory\\shell\\SyncVault\\command',
        '/ve',
        '/d',
        'syncvault run --source "%V"',
        '/f',
      ]);
    });

    it('should be a no-op on non-Windows platforms', () => {
      setPlatform('linux');
      const helper = new RegistryHelper();

      helper.register();

      expect(mockExecFileSync).not.toHaveBeenCalled();
    });

    it('should throw RegistryError when reg.exe fails', () => {
      setPlatform('win32');
      mockExecFileSync.mockImplementation(() => {
        throw new Error('Access denied');
      });

      const helper = new RegistryHelper();

      expect(() => helper.register()).toThrow(RegistryError);
    });
  });

  // ---------------------------------------------------------------------------
  // unregister()
  // ---------------------------------------------------------------------------

  describe('unregister', () => {
    it('should call reg.exe delete on Windows', () => {
      setPlatform('win32');
      const helper = new RegistryHelper();

      helper.unregister();

      expect(mockExecFileSync).toHaveBeenCalledTimes(1);
      expect(mockExecFileSync).toHaveBeenCalledWith('reg.exe', [
        'delete',
        'HKCU\\Software\\Classes\\Directory\\shell\\SyncVault',
        '/f',
      ]);
    });

    it('should be a no-op on non-Windows platforms', () => {
      setPlatform('darwin');
      const helper = new RegistryHelper();

      helper.unregister();

      expect(mockExecFileSync).not.toHaveBeenCalled();
    });

    it('should throw RegistryError when reg.exe fails', () => {
      setPlatform('win32');
      mockExecFileSync.mockImplementation(() => {
        throw new Error('Key not found');
      });

      const helper = new RegistryHelper();

      expect(() => helper.unregister()).toThrow(RegistryError);
    });
  });

  // ---------------------------------------------------------------------------
  // isRegistered()
  // ---------------------------------------------------------------------------

  describe('isRegistered', () => {
    it('should return true when the registry key exists', () => {
      setPlatform('win32');
      mockExecFileSync.mockReturnValue('');

      const helper = new RegistryHelper();

      expect(helper.isRegistered()).toBe(true);
      expect(mockExecFileSync).toHaveBeenCalledWith('reg.exe', [
        'query',
        'HKCU\\Software\\Classes\\Directory\\shell\\SyncVault',
      ]);
    });

    it('should return false when the registry key does not exist', () => {
      setPlatform('win32');
      mockExecFileSync.mockImplementation(() => {
        throw new Error('not found');
      });

      const helper = new RegistryHelper();

      expect(helper.isRegistered()).toBe(false);
    });

    it('should return false on non-Windows platforms', () => {
      setPlatform('linux');
      const helper = new RegistryHelper();

      expect(helper.isRegistered()).toBe(false);
      expect(mockExecFileSync).not.toHaveBeenCalled();
    });
  });
});
