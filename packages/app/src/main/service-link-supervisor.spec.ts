// ---------------------------------------------------------------------------
// SyncVault — keep trying to reach the Windows Service (H-2 / F2)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ServiceLinkState } from './auth-state.js';
import type { ServiceLink } from './service-pairing.js';
import {
  createLinkSupervisor,
  LINK_CONNECT_CAP_MS,
  LINK_RETRY_DELAYS_MS,
} from './service-link-supervisor.js';

function harness(results: ServiceLink[]) {
  let state: ServiceLinkState = 'unreachable';
  const connect = vi.fn(
    async (): Promise<ServiceLink> => results.shift() ?? { state: 'unreachable' },
  );
  const apply = vi.fn((link: ServiceLink) => {
    state = link.state;
  });
  const supervisor = createLinkSupervisor({ connect, apply, currentState: () => state });
  return {
    connect,
    apply,
    supervisor,
    setState: (s: ServiceLinkState) => (state = s),
    state: () => state,
  };
}

describe('createLinkSupervisor', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('an app started before the service connects once the service is up', async () => {
    const h = harness([{ state: 'unreachable' }, { state: 'paired', clientId: 'c', token: 't' }]);
    h.supervisor.watch();
    await vi.advanceTimersByTimeAsync(LINK_RETRY_DELAYS_MS[0]!);
    expect(h.state()).toBe('unreachable');
    await vi.advanceTimersByTimeAsync(LINK_RETRY_DELAYS_MS[1]!);
    expect(h.state()).toBe('paired');
    expect(h.apply).toHaveBeenLastCalledWith({ state: 'paired', clientId: 'c', token: 't' });
    // Paired: no further attempts.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.connect).toHaveBeenCalledTimes(2);
  });

  it('keeps re-checking while pairing is needed (a hand-over may appear) and backs off', async () => {
    const h = harness([]);
    h.setState('needs-pairing');
    h.connect.mockResolvedValue({ state: 'needs-pairing' });
    h.supervisor.watch();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const max = LINK_RETRY_DELAYS_MS[LINK_RETRY_DELAYS_MS.length - 1]!;
    // Capped back-off: about one attempt per cap interval, never a tight loop.
    expect(h.connect.mock.calls.length).toBeGreaterThan(5);
    expect(h.connect.mock.calls.length).toBeLessThanOrEqual(Math.ceil((10 * 60_000) / max) + 4);
  });

  it('does nothing while the link is already usable', async () => {
    const h = harness([]);
    h.setState('paired');
    h.supervisor.watch();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.connect).not.toHaveBeenCalled();
  });

  it('drops a late result when a pairing from the UI settled the link meanwhile', async () => {
    let resolve!: (l: ServiceLink) => void;
    const h = harness([]);
    h.connect.mockImplementation(() => new Promise<ServiceLink>((r) => (resolve = r)));
    h.supervisor.watch();
    await vi.advanceTimersByTimeAsync(LINK_RETRY_DELAYS_MS[0]!);
    h.setState('paired');
    resolve({ state: 'unreachable' });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.state()).toBe('paired');
  });

  it('stop() cancels the pending retry', async () => {
    const h = harness([]);
    h.supervisor.watch();
    h.supervisor.stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.connect).not.toHaveBeenCalled();
  });

  it('a throwing connect counts as unreachable and is retried', async () => {
    const h = harness([]);
    h.connect.mockRejectedValueOnce(new Error('boom'));
    h.connect.mockResolvedValueOnce({ state: 'paired', clientId: 'c', token: 't' });
    h.supervisor.watch();
    await vi.advanceTimersByTimeAsync(LINK_RETRY_DELAYS_MS[0]! + LINK_RETRY_DELAYS_MS[1]!);
    expect(h.state()).toBe('paired');
  });

  it('watch() twice never runs two retry loops', async () => {
    const h = harness([]);
    h.supervisor.watch();
    h.supervisor.watch();
    await vi.advanceTimersByTimeAsync(LINK_RETRY_DELAYS_MS[0]!);
    expect(h.connect).toHaveBeenCalledTimes(1);
  });

  // Review 2026-11-12 #17: one connect that never settled pinned the
  // supervisor for good — no further attempt until the app was restarted.
  it('a connect that never settles is given up and retried', async () => {
    const h = harness([]);
    h.connect
      .mockImplementationOnce(() => new Promise<ServiceLink>(() => undefined))
      .mockResolvedValueOnce({ state: 'paired', clientId: 'c', token: 't' });
    h.supervisor.watch();
    await vi.advanceTimersByTimeAsync(LINK_RETRY_DELAYS_MS[0]!);
    expect(h.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LINK_CONNECT_CAP_MS);
    expect(h.apply).toHaveBeenLastCalledWith({ state: 'unreachable' });
    await vi.advanceTimersByTimeAsync(LINK_RETRY_DELAYS_MS[1]!);
    expect(h.connect).toHaveBeenCalledTimes(2);
    expect(h.state()).toBe('paired');
  });
});
