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

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('verifiedServiceToken — single flight (H-3)', () => {
  beforeEach(() => setPairedClient(null));

  it('five parallel callers after the TTL send ONE challenge and share its verdict', async () => {
    setPairedClient({ clientId: 'c1', token: 'tok' });
    markServiceIdentityUnverified();
    const pending = deferred<'verified'>();
    const verify = vi.fn(() => pending.promise);
    const calls = Array.from({ length: 5 }, () => verifiedServiceToken(verify));
    pending.resolve('verified');
    expect(await Promise.all(calls)).toEqual(['tok', 'tok', 'tok', 'tok', 'tok']);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  // Security review 2026-10-04: a grace period on `unreachable` was fail-open.
  // While the service restarts, any local process can bind 127.0.0.1:7432 and
  // answer the challenge with 429 — the token must never go to a listener
  // that did not prove itself, not even for a moment.
  it('an unreachable re-check never releases the token, not even right after a verify', async () => {
    let clock = 1_000_000;
    setPairedClient({ clientId: 'c1', token: 'tok' }, clock);
    clock += VERIFICATION_TTL_MS + 1;
    expect(
      await verifiedServiceToken(
        async () => 'unreachable',
        () => clock,
      ),
    ).toBeNull();
  });

  it('no grace after a lost connection — the listener may have changed', async () => {
    let clock = 1_000_000;
    setPairedClient({ clientId: 'c1', token: 'tok' }, clock);
    markServiceIdentityUnverified();
    clock += 1;
    expect(
      await verifiedServiceToken(
        async () => 'unreachable',
        () => clock,
      ),
    ).toBeNull();
  });

  it('no grace for a different client', async () => {
    let clock = 1_000_000;
    setPairedClient({ clientId: 'c1', token: 'tok' }, clock);
    setPairedClient({ clientId: 'c2', token: 'tok2' }, clock);
    markServiceIdentityUnverified();
    clock += 1;
    expect(
      await verifiedServiceToken(
        async () => 'unreachable',
        () => clock,
      ),
    ).toBeNull();
  });

  it('never grants grace on a mismatch', async () => {
    let clock = 1_000_000;
    setPairedClient({ clientId: 'c1', token: 'tok' }, clock);
    clock += VERIFICATION_TTL_MS + 1;
    expect(
      await verifiedServiceToken(
        async () => 'mismatch',
        () => clock,
      ),
    ).toBeNull();
  });
});

describe('verifiedServiceToken — a stale verification cannot revive (L-1)', () => {
  beforeEach(() => setPairedClient(null));

  it('a verify in flight across markServiceIdentityUnverified does not mark the NEW listener verified', async () => {
    setPairedClient({ clientId: 'c1', token: 'tok' });
    markServiceIdentityUnverified();
    const pending = deferred<'verified'>();
    const first = verifiedServiceToken(() => pending.promise);
    // The connection drops while the challenge is out.
    markServiceIdentityUnverified();
    pending.resolve('verified');
    // The caller that asked before the drop gets nothing usable…
    expect(await first).toBeNull();
    // …and the next caller must verify again.
    const verify = vi.fn(async () => 'mismatch' as const);
    expect(await verifiedServiceToken(verify)).toBeNull();
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('a verify in flight across setPairedClient never releases the OLD token', async () => {
    setPairedClient({ clientId: 'c1', token: 'old' });
    markServiceIdentityUnverified();
    const pending = deferred<'verified'>();
    const first = verifiedServiceToken(() => pending.promise);
    setPairedClient({ clientId: 'c2', token: 'new' });
    pending.resolve('verified');
    expect(await first).toBeNull();
    expect(await verifiedServiceToken(vi.fn())).toBe('new');
  });
});
