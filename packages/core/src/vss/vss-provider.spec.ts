// ---------------------------------------------------------------------------
// SyncVault — VSS Provider Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { VSSProvider } from './vss-provider.js';
import { VSSError } from '../models/errors.js';

// ── Mock child_process ──────────────────────────────────────────────────────

const mockExecFile = vi.fn();

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));

// ── Helpers ─────────────────────────────────────────────────────────────────

const VSSADMIN_CREATE_OUTPUT = `vssadmin 1.1 - Volume Shadow Copy Service administrative command-line tool
(C) Copyright 2001-2013 Microsoft Corp.

Successfully created shadow copy for 'C:\\'
    Shadow Copy ID: {abcd1234-5678-9012-3456-789012345678}
    Shadow Copy Volume Name: \\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy42
`;

const VSSADMIN_CREATE_OUTPUT_D = `vssadmin 1.1 - Volume Shadow Copy Service administrative command-line tool
(C) Copyright 2001-2013 Microsoft Corp.

Successfully created shadow copy for 'D:\\'
    Shadow Copy ID: {aaaa1111-2222-3333-4444-555566667777}
    Shadow Copy Volume Name: \\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy99
`;

function simulateExecFileSuccess(stdout: string): void {
  mockExecFile.mockImplementation(
    (
      _file: string,
      _args: string[],
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(null, stdout, '');
    },
  );
}

function simulateExecFileFailure(errorMessage: string): void {
  mockExecFile.mockImplementation(
    (
      _file: string,
      _args: string[],
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(new Error(errorMessage), '', errorMessage);
    },
  );
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('VSSProvider', () => {
  let provider: VSSProvider;

  beforeEach(() => {
    vi.resetAllMocks();
    provider = new VSSProvider();
  });

  // ── createShadowCopy ────────────────────────────────────────────────────

  describe('createShadowCopy', () => {
    it('should create a shadow copy and return the shadow path and ID', async () => {
      simulateExecFileSuccess(VSSADMIN_CREATE_OUTPUT);

      const result = await provider.createShadowCopy('C:');

      expect(mockExecFile).toHaveBeenCalledWith(
        'vssadmin',
        ['create', 'shadow', '/for=C:'],
        expect.any(Function),
      );
      expect(result.shadowPath).toBe(
        '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy42',
      );
      expect(result.shadowId).toBe('{abcd1234-5678-9012-3456-789012345678}');
    });

    it('should handle different drive letters', async () => {
      simulateExecFileSuccess(VSSADMIN_CREATE_OUTPUT_D);

      const result = await provider.createShadowCopy('D:');

      expect(mockExecFile).toHaveBeenCalledWith(
        'vssadmin',
        ['create', 'shadow', '/for=D:'],
        expect.any(Function),
      );
      expect(result.shadowPath).toBe(
        '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy99',
      );
      expect(result.shadowId).toBe('{aaaa1111-2222-3333-4444-555566667777}');
    });

    it('should throw VSSError when vssadmin fails', async () => {
      simulateExecFileFailure('Access denied');

      await expect(provider.createShadowCopy('C:')).rejects.toThrow(VSSError);
      await expect(provider.createShadowCopy('C:')).rejects.toThrow(
        /VSS error during create.*Access denied/,
      );
    });

    it('should throw VSSError when shadow copy path cannot be parsed', async () => {
      simulateExecFileSuccess('Unexpected output with no shadow copy info');

      await expect(provider.createShadowCopy('C:')).rejects.toThrow(VSSError);
      await expect(provider.createShadowCopy('C:')).rejects.toThrow(
        /parse/i,
      );
    });
  });

  // ── deleteShadowCopy ──────────────────────────────────────────────────

  describe('deleteShadowCopy', () => {
    it('should delete a shadow copy by ID', async () => {
      simulateExecFileSuccess('');

      await provider.deleteShadowCopy('{abcd1234-5678-9012-3456-789012345678}');

      expect(mockExecFile).toHaveBeenCalledWith(
        'vssadmin',
        ['delete', 'shadows', '/shadow={abcd1234-5678-9012-3456-789012345678}', '/quiet'],
        expect.any(Function),
      );
    });

    it('should throw VSSError when deletion fails', async () => {
      simulateExecFileFailure('Shadow copy not found');

      await expect(
        provider.deleteShadowCopy('{nonexistent-id}'),
      ).rejects.toThrow(VSSError);
    });
  });

  // ── withShadowCopy ────────────────────────────────────────────────────

  describe('withShadowCopy', () => {
    it('should create shadow copy, invoke callback, then delete', async () => {
      // First call: create shadow copy
      // Second call: delete shadow copy
      let callCount = 0;
      mockExecFile.mockImplementation(
        (
          _file: string,
          args: string[],
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callCount++;
          if (callCount === 1) {
            expect(args[0]).toBe('create');
            callback(null, VSSADMIN_CREATE_OUTPUT, '');
          } else {
            expect(args[0]).toBe('delete');
            callback(null, '', '');
          }
        },
      );

      const callbackFn = vi.fn().mockResolvedValue('result-value');

      const result = await provider.withShadowCopy('C:', callbackFn);

      expect(callbackFn).toHaveBeenCalledWith(
        '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy42',
      );
      expect(result).toBe('result-value');
      expect(callCount).toBe(2);
    });

    it('should delete shadow copy even if callback throws', async () => {
      let callCount = 0;
      mockExecFile.mockImplementation(
        (
          _file: string,
          _args: string[],
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callCount++;
          if (callCount === 1) {
            callback(null, VSSADMIN_CREATE_OUTPUT, '');
          } else {
            callback(null, '', '');
          }
        },
      );

      const callbackFn = vi.fn().mockRejectedValue(new Error('Callback failed'));

      await expect(
        provider.withShadowCopy('C:', callbackFn),
      ).rejects.toThrow('Callback failed');

      // Should have called execFile twice: once for create, once for delete
      expect(callCount).toBe(2);
    });

    it('should propagate callback return value', async () => {
      let callCount = 0;
      mockExecFile.mockImplementation(
        (
          _file: string,
          _args: string[],
          callback: (error: Error | null, stdout: string, stderr: string) => void,
        ) => {
          callCount++;
          if (callCount === 1) {
            callback(null, VSSADMIN_CREATE_OUTPUT, '');
          } else {
            callback(null, '', '');
          }
        },
      );

      const result = await provider.withShadowCopy('C:', async (shadowPath) => {
        return { files: [`${shadowPath}\\file.txt`] };
      });

      expect(result).toEqual({
        files: ['\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy42\\file.txt'],
      });
    });
  });

  // ── isAvailable ─────────────────────────────────────────────────────────

  describe('isAvailable', () => {
    it('should return true when vssadmin is accessible', async () => {
      simulateExecFileSuccess('vssadmin 1.1 - Volume Shadow Copy Service');

      const available = await provider.isAvailable();

      expect(available).toBe(true);
      expect(mockExecFile).toHaveBeenCalledWith(
        'vssadmin',
        ['list', 'shadows'],
        expect.any(Function),
      );
    });

    it('should return false when vssadmin is not accessible', async () => {
      simulateExecFileFailure('vssadmin is not recognized');

      const available = await provider.isAvailable();

      expect(available).toBe(false);
    });
  });

  // ── Error type checks ────────────────────────────────────────────────────

  describe('error types', () => {
    it('VSSError should extend SyncVaultError', () => {
      const error = new VSSError('test', 'reason');
      expect(error.name).toBe('VSSError');
      expect(error.code).toBe('VSS_ERROR');
      expect(error.context).toEqual({ operation: 'test' });
    });
  });
});
