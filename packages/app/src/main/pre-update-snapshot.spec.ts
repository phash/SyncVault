// ---------------------------------------------------------------------------
// SyncVault — the config snapshot before an update (review 2026-11-12 #150)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { takePreUpdateSnapshot } from './pre-update-snapshot.js';

const BASE = 'http://127.0.0.1:7432';

describe('takePreUpdateSnapshot', () => {
  it('uses the embedded server when there is one', async () => {
    const embedded = vi.fn(async () => undefined);
    const fetchFn = vi.fn();
    await takePreUpdateSnapshot(
      { embedded, serviceToken: async () => 'tok', baseUrl: BASE, fetch: fetchFn },
      '1.0.0',
    );
    expect(embedded).toHaveBeenCalledWith('1.0.0');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('asks the Windows Service for a pre-update snapshot in service mode', async () => {
    const fetchFn = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }),
    );
    await takePreUpdateSnapshot(
      { embedded: null, serviceToken: async () => 'tok', baseUrl: BASE, fetch: fetchFn },
      '1.0.0',
    );
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`${BASE}/api/backup`);
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tok');
    expect(JSON.parse(init?.body as string)).toEqual({
      reason: 'pre-update',
      targetVersion: '1.0.0',
    });
    expect(init?.redirect).toBe('error');
  });

  it('fails loudly without a verified token — never silently', async () => {
    const fetchFn = vi.fn();
    await expect(
      takePreUpdateSnapshot(
        { embedded: null, serviceToken: async () => null, baseUrl: BASE, fetch: fetchFn },
        undefined,
      ),
    ).rejects.toThrow(/not reachable/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('fails when the service refuses the snapshot', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 500 }));
    await expect(
      takePreUpdateSnapshot(
        { embedded: null, serviceToken: async () => 'tok', baseUrl: BASE, fetch: fetchFn },
        undefined,
      ),
    ).rejects.toThrow(/500/);
  });
});
