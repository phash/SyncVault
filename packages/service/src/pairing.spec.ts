// ---------------------------------------------------------------------------
// SyncVault — service-mode pairing helpers
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  ForeignOwnedAdminDirError,
  prepareAdminOnlyDir,
  isUserSid,
  pairingDir,
  pairingFileAclArgs,
  pairingFilePath,
  parsePairingRecord,
  preparePairingDir,
  verifyServiceIdentity,
  IDENTITY_TIMEOUT_MS,
  type PairingDirDeps,
} from './pairing.js';
import { SecurityUnreadableError, type AclReport } from './windows-acl.js';
import { createAuthTestServer } from './test-helpers.js';

const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001';

describe('pairing locations', () => {
  it('hands the token over in an administrator-only ProgramData folder, by SID', () => {
    expect(pairingFilePath(SID, { ProgramData: 'D:\\PD' })).toBe(
      `D:\\PD\\SyncVault-pairing\\${SID}.json`,
    );
    expect(pairingDir({})).toBe('C:\\ProgramData\\SyncVault-pairing');
  });

  it('accepts Microsoft Entra ID user SIDs', () => {
    expect(isUserSid('S-1-12-1-1234567890-1234567890-1234567890-1234567890')).toBe(true);
  });

  it('refuses anything that is not a user account SID', () => {
    // A path or a group SID in that slot must never become a file name.
    for (const bad of ['S-1-5-18', 'S-1-5-32-545', '..\\..\\Windows\\x', `${SID}\\..\\y`, '']) {
      expect(isUserSid(bad), bad).toBe(false);
      expect(() => pairingFilePath(bad)).toThrow();
    }
  });

  it('lets only the target user read and delete the file', () => {
    const args = pairingFileAclArgs('C:\\x.json', SID);
    expect(args).toContain('/inheritance:r');
    expect(args).toContain(`*${SID}:(M)`);
    // No write for the user, no inheritance flags on a file, no Users group.
    expect(args.some((a) => a.includes('(OI)') || a.includes('S-1-5-32-545'))).toBe(false);
  });

  it('parses only a well-formed record', () => {
    expect(parsePairingRecord('{"clientId":"a","token":"b","createdAt":"c"}')).toEqual({
      clientId: 'a',
      token: 'b',
      createdAt: 'c',
    });
    expect(parsePairingRecord('{"clientId":1}')).toBeNull();
    expect(parsePairingRecord('not json')).toBeNull();
  });
});

describe('verifyServiceIdentity (SEC-10)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  /** Route `fetch` into the in-process server. */
  function injectFetch(server: FastifyInstance): typeof fetch {
    return async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const res = await server.inject({ method: 'GET', url: `${url.pathname}${url.search}` });
      return new Response(res.body, { status: res.statusCode });
    };
  }

  it('verifies the real service holding the token', async () => {
    app = await createAuthTestServer();
    const master = app.repos.settings.get('auth_token') ?? '';
    expect(
      await verifyServiceIdentity('http://localhost:7432', 'master', master, injectFetch(app)),
    ).toBe('verified');
  });

  it('refuses a listener that cannot prove the token — the port squatter', async () => {
    app = await createAuthTestServer();
    expect(
      await verifyServiceIdentity('http://localhost:7432', 'master', 'stolen?', injectFetch(app)),
    ).toBe('mismatch');
    const squatter = (async () =>
      new Response(JSON.stringify({ mac: 'ff'.repeat(32) }), { status: 200 })) as typeof fetch;
    expect(await verifyServiceIdentity('http://x', 'master', 'tok', squatter)).toBe('mismatch');
  });

  it('treats a rate-limited challenge as unreachable, not as an impostor', async () => {
    const limited = (async () => new Response('{}', { status: 429 })) as typeof fetch;
    expect(await verifyServiceIdentity('http://x', 'master', 'tok', limited)).toBe('unreachable');
  });

  it('reports an unknown client and an unreachable listener distinctly', async () => {
    app = await createAuthTestServer();
    expect(
      await verifyServiceIdentity('http://localhost:7432', 'nope', 'x', injectFetch(app)),
    ).toBe('unknown-client');
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect(await verifyServiceIdentity('http://x', 'master', 'tok', down)).toBe('unreachable');
  });

  // Review 2026-11-12 #17: a listener that accepts the connection and then
  // says nothing held the app's start, its link and its token for minutes.
  describe('a listener that never answers', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('is unreachable after the timeout', async () => {
      const hanging = vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ) as unknown as typeof fetch;
      const settled = vi.fn();
      void verifyServiceIdentity('http://x', 'master', 'tok', hanging).then(settled);
      await vi.advanceTimersByTimeAsync(IDENTITY_TIMEOUT_MS - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith('unreachable');
    });

    it('is unreachable — not an impostor — when the body never arrives', async () => {
      const halfAnswer = (async (_input: unknown, init?: RequestInit) => {
        const res = new Response('', { status: 200 });
        Object.defineProperty(res, 'json', {
          value: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            }),
        });
        return res;
      }) as unknown as typeof fetch;
      const settled = vi.fn();
      void verifyServiceIdentity('http://x', 'master', 'tok', halfAnswer).then(settled);
      await vi.advanceTimersByTimeAsync(IDENTITY_TIMEOUT_MS);
      expect(settled).toHaveBeenCalledWith('unreachable');
    });
  });

  it('still calls a body that is not JSON a mismatch', async () => {
    const garbage = (async () => new Response('<html>', { status: 200 })) as typeof fetch;
    expect(await verifyServiceIdentity('http://x', 'master', 'tok', garbage)).toBe('mismatch');
  });
});

// F8 (review 2026-10-04): `mkdirSync(pairingDir)` left the folder with
// ProgramData's inherited `Users:(CI)(WD,AD)` until a Set-Acl a second later —
// long enough for a standard user to plant a `<victim SID>.json` with a token
// of their choosing (the victim's app would then trust a listener the planter
// controls). The folder is created WITH its protected ACL, an existing one is
// verified (and re-locked), and every entry an administrator did not create
// is removed before anything is written.
describe('preparePairingDir (F8)', () => {
  const DIR = 'C:\\ProgramData\\SyncVault-pairing';
  const locked: AclReport = {
    owner: 'S-1-5-32-544',
    protected: true,
    aces: [
      { sid: 'S-1-5-18', type: 'Allow' },
      { sid: 'S-1-5-32-544', type: 'Allow' },
    ],
  };

  function deps(over: Partial<PairingDirDeps> = {}) {
    const calls: string[] = [];
    const d: PairingDirDeps = {
      exists: () => true,
      createProtected: (p) => calls.push(`create ${p}`),
      reapplyAcl: (p) => calls.push(`acl ${p}`),
      isLink: () => false,
      realpath: (p) => p,
      securityOf: () => locked,
      list: () => [],
      remove: (p) => calls.push(`remove ${p}`),
      ...over,
    };
    return { d, calls };
  }

  it('creates a missing folder atomically with its protected ACL, never with mkdir', () => {
    let exists = false;
    const { d, calls } = deps({
      exists: () => exists,
      createProtected: (p) => {
        calls.push(`create ${p}`);
        exists = true;
      },
    });
    preparePairingDir(DIR, d);
    expect(calls).toEqual([`create ${DIR}`]);
  });

  it('refuses a folder that is a link, passes through one, or a user owns', () => {
    expect(() => preparePairingDir(DIR, deps({ isLink: (p) => p === DIR }).d)).toThrow(/link/);
    expect(() => preparePairingDir(DIR, deps({ realpath: () => 'D:\\elsewhere' }).d)).toThrow(
      /link/,
    );
    expect(() =>
      preparePairingDir(
        DIR,
        deps({ securityOf: () => ({ ...locked, owner: 'S-1-5-21-1-2-3-1001' }) }).d,
      ),
    ).toThrow(/owned/);
  });

  it('re-locks an existing folder that is not protected, and verifies the result', () => {
    let report: AclReport = { ...locked, protected: false };
    const { d, calls } = deps({
      securityOf: () => report,
      reapplyAcl: (p) => {
        calls.push(`acl ${p}`);
        report = locked;
      },
    });
    preparePairingDir(DIR, d);
    expect(calls).toEqual([`acl ${DIR}`]);

    const stuck = deps({ securityOf: () => ({ ...locked, protected: false }) });
    expect(() => preparePairingDir(DIR, stuck.d)).toThrow(/protected/);
  });

  // VM smoke before 0.12.0: a read that timed out is not a foreign owner and
  // not a failed lock-down — named as unreadable, with the cause.
  it('names an unreadable ACL as such, before and after re-locking', () => {
    const before = deps({ securityOf: () => null, securityFailure: () => 'timeout' });
    expect(() => preparePairingDir(DIR, before.d)).toThrow(SecurityUnreadableError);
    expect(() => preparePairingDir(DIR, before.d)).toThrow(/could not be read.*timeout/);
    expect(() => preparePairingDir(DIR, before.d)).not.toThrow(ForeignOwnedAdminDirError);

    let n = 0;
    const after = deps({
      securityOf: () => (++n === 1 ? { ...locked, protected: false } : null),
      securityFailure: () => 'timeout',
    });
    expect(() => preparePairingDir(DIR, after.d)).toThrow(SecurityUnreadableError);
  });

  // Review 2026-11-12 #163: a standard user who creates the folder first
  // blocks pairing for everyone. The refusal names the folder and the remedy
  // — nothing is taken over automatically (that would cross the privilege
  // boundary).
  it('names a foreign-owned folder and the remedy in its own error', () => {
    for (const owner of ['S-1-5-21-1-2-3-1001']) {
      const { d } = deps({
        securityOf: () => ({ owner, protected: false, aces: [] }),
      });
      let caught: unknown;
      try {
        prepareAdminOnlyDir(DIR, d);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ForeignOwnedAdminDirError);
      const text = (caught as Error).message;
      expect(text).toContain(DIR);
      expect(text).toMatch(/rmdir/);
      expect(text).toMatch(/\/setowner \*S-1-5-32-544/);
    }
  });

  // Review of fix run 4: an owner that could not be READ (PowerShell
  // failure) is not "another user created it" — that told the user to
  // delete a folder that may be fine. It stays a generic failure.
  it('an unreadable owner is a generic failure, not a foreign folder', () => {
    const { d } = deps({ securityOf: () => null });
    let caught: unknown;
    try {
      prepareAdminOnlyDir(DIR, d);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(ForeignOwnedAdminDirError);
    expect((caught as Error).message).toContain(DIR);
  });

  it('removes entries not created by SYSTEM/Administrators, and links, before writing', () => {
    const planted = `${DIR}\\S-1-5-21-1-2-3-1002.json`;
    const link = `${DIR}\\S-1-5-21-1-2-3-1003.json`;
    const ours = `${DIR}\\S-1-5-21-1-2-3-1004.json`;
    const { d, calls } = deps({
      list: () => [planted, link, ours],
      isLink: (p) => p === link,
      securityOf: (p) =>
        p === planted ? { owner: 'S-1-5-21-1-2-3-1001', protected: false, aces: [] } : locked,
    });
    expect(preparePairingDir(DIR, d)).toEqual([planted, link]);
    expect(calls).toEqual([`remove ${planted}`, `remove ${link}`]);
  });

  // VM smoke before 0.12.0: an entry whose owner could not be read (timeout)
  // is neither trusted nor deleted — a real hand-over file must not vanish
  // because the machine was slow. The pairing fails: try again.
  it('neither keeps nor removes an entry whose owner could not be read', () => {
    const slow = `${DIR}\\S-1-5-21-1-2-3-1005.json`;
    const { d, calls } = deps({
      list: () => [slow],
      securityOf: (p) => (p === slow ? null : locked),
      securityFailure: () => 'timeout',
    });
    expect(() => preparePairingDir(DIR, d)).toThrow(SecurityUnreadableError);
    expect(calls).toEqual([]);
  });

  it('fails when a planted entry cannot be removed', () => {
    const planted = `${DIR}\\x`;
    const { d } = deps({
      list: () => [planted],
      securityOf: (p) =>
        p === planted ? { owner: 'S-1-5-21-1-2-3-1001', protected: false, aces: [] } : locked,
      remove: () => {
        throw new Error('EPERM');
      },
    });
    expect(() => preparePairingDir(DIR, d)).toThrow(/EPERM/);
  });
});
