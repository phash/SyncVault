// ---------------------------------------------------------------------------
// SyncVault — service-errors unit tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { SyncVaultError } from '@syncvault/core';
import { AiProviderError, InvalidLicenseError } from './service-errors.js';

describe('AiProviderError', () => {
  it('extends SyncVaultError (and therefore Error)', () => {
    const err = new AiProviderError('upstream down', 503);
    expect(err).toBeInstanceOf(AiProviderError);
    expect(err).toBeInstanceOf(SyncVaultError);
    expect(err).toBeInstanceOf(Error);
  });

  it('carries a machine-readable code and the upstream status', () => {
    const err = new AiProviderError('upstream down', 503);
    expect(err.code).toBe('AI_PROVIDER_ERROR');
    expect(err.status).toBe(503);
    expect(err.context).toEqual({ status: 503 });
    expect(err.name).toBe('AiProviderError');
    expect(err.message).toBe('upstream down');
  });

  it('omits status/context when not provided', () => {
    const err = new AiProviderError('no status');
    expect(err.status).toBeUndefined();
    expect(err.context).toBeUndefined();
  });
});

describe('InvalidLicenseError', () => {
  it('extends SyncVaultError with the INVALID_LICENSE code', () => {
    const err = new InvalidLicenseError('bad payload');
    expect(err).toBeInstanceOf(InvalidLicenseError);
    expect(err).toBeInstanceOf(SyncVaultError);
    expect(err.code).toBe('INVALID_LICENSE');
    expect(err.name).toBe('InvalidLicenseError');
    expect(err.message).toBe('bad payload');
  });
});
