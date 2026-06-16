import { describe, it, expect } from 'vitest';
import { SyncVaultError, ConfigBackupError } from './errors.js';

describe('ConfigBackupError', () => {
  it('is a SyncVaultError with code CONFIG_BACKUP_ERROR and context', () => {
    const err = new ConfigBackupError('create', 'disk full');
    expect(err).toBeInstanceOf(SyncVaultError);
    expect(err.code).toBe('CONFIG_BACKUP_ERROR');
    expect(err.name).toBe('ConfigBackupError');
    expect(err.message).toContain('create');
    expect(err.message).toContain('disk full');
    expect(err.context).toEqual({ operation: 'create' });
  });
});
