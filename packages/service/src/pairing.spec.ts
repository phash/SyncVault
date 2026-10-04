// ---------------------------------------------------------------------------
// SyncVault — service-mode pairing helpers
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  isUserSid,
  pairingDir,
  pairingFileAclArgs,
  pairingFilePath,
  parsePairingRecord,
  verifyServiceIdentity,
} from './pairing.js';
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
});
