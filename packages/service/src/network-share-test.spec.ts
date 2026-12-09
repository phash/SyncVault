// ---------------------------------------------------------------------------
// SyncVault — "Verbindung testen" for a network share (WP10 10b)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { NetworkShareConnectError, type ShareLease } from './network-share-connect.js';
import { testShareAccess, type ShareTestFs } from './network-share-test.js';

const ROOT = '\\\\nas\\backup';

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: something at ${ROOT}`), { code });
}

function fakeFs(overrides: Partial<ShareTestFs> = {}): ShareTestFs & {
  written: string[];
  removed: string[];
} {
  const written: string[] = [];
  const removed: string[] = [];
  return {
    written,
    removed,
    readdir: vi.fn(async () => ['a.txt']),
    writeFile: vi.fn(async (p: string, _data: string, opts: { flag: string }) => {
      expect(opts.flag).toBe('wx');
      written.push(p);
    }),
    unlink: vi.fn(async (p: string) => {
      removed.push(p);
    }),
    ...overrides,
  };
}

function lease(): ShareLease & { release: ReturnType<typeof vi.fn> } {
  return { release: vi.fn(async () => {}) };
}

describe('testShareAccess', () => {
  it('ok: lists the root, creates and removes a unique probe file, lets go', async () => {
    const held = lease();
    const fs = fakeFs();
    expect(await testShareAccess(ROOT, async () => held, fs)).toEqual({ result: 'ok' });
    expect(fs.readdir).toHaveBeenCalledWith(ROOT);
    expect(fs.written).toHaveLength(1);
    expect(fs.written[0]).toMatch(/^\\\\nas\\backup\\\.syncvault-probe-[0-9a-f-]{36}\.tmp$/);
    expect(fs.removed).toEqual(fs.written);
    expect(held.release).toHaveBeenCalledTimes(1);
  });

  it('two probes never share a file name', async () => {
    const fs = fakeFs();
    await testShareAccess(ROOT, async () => lease(), fs);
    await testShareAccess(ROOT, async () => lease(), fs);
    expect(new Set(fs.written).size).toBe(2);
  });

  it.each([
    ['NETWORK_SHARE_AUTH_FAILED', 'auth-failed'],
    ['NETWORK_SHARE_UNREACHABLE', 'unreachable'],
    ['NETWORK_SHARE_SECRET_UNREADABLE', 'secret-unreadable'],
    // 10c: a share without credentials is never listed as the process identity.
    ['NETWORK_SHARE_CREDENTIALS_MISSING', 'credentials-missing'],
  ] as const)('a connect failure %s answers %s with the (scrubbed) text', async (code, result) => {
    const fs = fakeFs();
    const answer = await testShareAccess(
      ROOT,
      () => Promise.reject(new NetworkShareConnectError(code, 'the reason', ROOT)),
      fs,
    );
    expect(answer).toEqual({ result, detail: 'the reason' });
    expect(fs.readdir).not.toHaveBeenCalled();
  });

  it.each([
    ['EACCES', 'auth-failed'],
    ['EPERM', 'auth-failed'],
    ['ENOENT', 'unreachable'],
    ['EHOSTUNREACH', 'unreachable'],
  ])('a listing that fails with %s answers %s', async (code, result) => {
    const held = lease();
    const fs = fakeFs({ readdir: () => Promise.reject(errno(code)) });
    expect(await testShareAccess(ROOT, async () => held, fs)).toEqual({ result, detail: code });
    expect(fs.written).toEqual([]);
    expect(held.release).toHaveBeenCalledTimes(1);
  });

  it.each(['EACCES', 'EPERM', 'EROFS'])(
    'a probe file refused with %s is read-only',
    async (code) => {
      const held = lease();
      const fs = fakeFs({ writeFile: () => Promise.reject(errno(code)) });
      expect(await testShareAccess(ROOT, async () => held, fs)).toEqual({
        result: 'read-only',
        detail: code,
      });
      expect(held.release).toHaveBeenCalledTimes(1);
    },
  );

  it('a probe file that cannot be removed again is still ok, and says so', async () => {
    const fs = fakeFs({ unlink: () => Promise.reject(errno('EBUSY')) });
    expect(await testShareAccess(ROOT, async () => lease(), fs)).toEqual({
      result: 'ok',
      detail: 'probe-not-removed',
    });
  });

  it('never answers an errno message (it holds paths), only the code', async () => {
    const fs = fakeFs({ readdir: () => Promise.reject(errno('ENOENT')) });
    const answer = await testShareAccess(ROOT, async () => lease(), fs);
    expect(JSON.stringify(answer)).not.toContain('something');
  });

  // Review A7: a connection that existed already (a run held it, or a
  // mapping of the session) is no proof of the password that was typed.
  describe('an existing connection proves nothing (review A7)', () => {
    const reusedLease = (): ShareLease & { release: ReturnType<typeof vi.fn> } => ({
      reused: true,
      release: vi.fn(async () => {}),
    });

    it('the saved test still probes, and says the password was not verified', async () => {
      const held = reusedLease();
      const fs = fakeFs();
      expect(await testShareAccess(ROOT, async () => held, fs)).toEqual({
        result: 'ok',
        detail: 'already-connected-not-verified',
      });
      expect(fs.written).toHaveLength(1);
      expect(held.release).toHaveBeenCalledTimes(1);
    });

    it('the unsaved test answers already-connected without touching the share', async () => {
      const held = reusedLease();
      const fs = fakeFs();
      expect(await testShareAccess(ROOT, async () => held, fs, { unsaved: true })).toEqual({
        result: 'already-connected',
      });
      expect(fs.readdir).not.toHaveBeenCalled();
      expect(fs.written).toEqual([]);
      expect(held.release).toHaveBeenCalledTimes(1);
    });

    it('the unsaved test answers already-connected for a competing connection (1219)', async () => {
      const connect = async (): Promise<ShareLease> => {
        throw new NetworkShareConnectError('NETWORK_SHARE_AUTH_FAILED', 'other user', ROOT, 1219);
      };
      expect(await testShareAccess(ROOT, connect, fakeFs(), { unsaved: true })).toEqual({
        result: 'already-connected',
      });
      // The saved test keeps the explanation (disconnect the other one).
      expect(await testShareAccess(ROOT, connect, fakeFs())).toEqual({
        result: 'auth-failed',
        detail: 'other user',
      });
    });
  });
});
