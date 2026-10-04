// ---------------------------------------------------------------------------
// SyncVault — token release gated on a verified listener (SEC-10 follow-up)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  markServiceIdentityUnverified,
  setPairedClient,
  VERIFICATION_TTL_MS,
  verifiedServiceToken,
} from './service-identity.js';

describe('verifiedServiceToken', () => {
  beforeEach(() => setPairedClient(null));

  it('is undefined without a paired client — the embedded token applies', async () => {
    expect(await verifiedServiceToken(vi.fn())).toBeUndefined();
  });

  it('releases the token right after the verified connect, without asking again', async () => {
    setPairedClient({ clientId: 'c1', token: 'tok' });
    const verify = vi.fn();
    expect(await verifiedServiceToken(verify)).toBe('tok');
    expect(verify).not.toHaveBeenCalled();
  });

  it('re-verifies after a lost connection and withholds the token from a squatter', async () => {
    setPairedClient({ clientId: 'c1', token: 'tok' });
    markServiceIdentityUnverified();
    expect(await verifiedServiceToken(async () => 'mismatch')).toBeNull();
    expect(await verifiedServiceToken(async () => 'unreachable')).toBeNull();
    const verify = vi.fn(async () => 'verified' as const);
    expect(await verifiedServiceToken(verify)).toBe('tok');
    expect(verify).toHaveBeenCalledWith('c1', 'tok');
    // Verified again: no further round trip until the next disconnect.
    expect(await verifiedServiceToken(verify)).toBe('tok');
    expect(verify).toHaveBeenCalledTimes(1);
  });
});

describe('verifiedServiceToken — a verification expires', () => {
  beforeEach(() => setPairedClient(null));

  it('asks again once the TTL is over, even without an observed disconnect', async () => {
    let clock = 1_000_000;
    setPairedClient({ clientId: 'c1', token: 'tok' }, clock);
    const verify = vi.fn(async () => 'mismatch' as const);
    expect(await verifiedServiceToken(verify, () => clock)).toBe('tok');
    clock += VERIFICATION_TTL_MS + 1;
    expect(await verifiedServiceToken(verify, () => clock)).toBeNull();
    expect(verify).toHaveBeenCalledTimes(1);
  });
});
