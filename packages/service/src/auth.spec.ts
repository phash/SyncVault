// ---------------------------------------------------------------------------
// SyncVault — Auth Plugin Tests
// ---------------------------------------------------------------------------

import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { createAuthTestServer, makeJobPayload } from './test-helpers.js';
import { challengeMac } from './auth.js';

describe('Auth Plugin', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createAuthTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  it('should auto-generate an auth token', () => {
    const token = app.repos.settings.get('auth_token');
    expect(token).toBeDefined();
    expect(typeof token).toBe('string');
    expect(token!.length).toBeGreaterThan(0);
  });

  it('should reject requests without Authorization header', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/jobs',
    });

    expect(res.statusCode).toBe(401);
    const body = res.json<{ error: string }>();
    expect(body.error).toContain('Missing Authorization');
  });

  it('should reject requests with invalid token', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: {
        authorization: 'Bearer invalid-token',
      },
    });

    expect(res.statusCode).toBe(401);
    const body = res.json<{ error: string }>();
    expect(body.error).toContain('Invalid token');
  });

  it('should accept requests with valid token', async () => {
    const token = app.repos.settings.get('auth_token');

    const res = await app.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: {
        authorization: `Bearer ${token}`,
      },
    });

    expect(res.statusCode).toBe(200);
  });

  it('should allow access to /health without auth', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string }>();
    expect(body.status).toBe('ok');
  });

  // SEC-H3 (audit v0.4.2): /docs no longer auth-exempt. The swagger UI
  // moved under /api/docs so the bearer-auth onRequest hook covers it,
  // and enableDocs defaults to off unless SYNCVAULT_ALLOW_DOCS=1.
  it('does not mount /docs when not enabled (default)', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(404);
  });

  it('requires auth on /api/docs when docs are enabled (SEC-H3)', async () => {
    const { createServer } = await import('./server.js');
    const docsApp = await createServer({
      dbPath: ':memory:',
      logger: false,
      enableAuth: true,
      enableDocs: true,
    });
    try {
      const unauth = await docsApp.inject({ method: 'GET', url: '/api/docs/json' });
      expect(unauth.statusCode).toBe(401);

      const token = docsApp.repos.settings.get('auth_token');
      const authed = await docsApp.inject({
        method: 'GET',
        url: '/api/docs/json',
        headers: { authorization: `Bearer ${token ?? ''}` },
      });
      expect(authed.statusCode).toBe(200);
    } finally {
      await docsApp.close();
    }
    // This is the only test that spins up a fresh server with the full
    // Swagger UI + OpenAPI spec (enableDocs), which is inherently slow to
    // register. Under full-suite load it brushes past the 5s default and
    // flakes — give this heavy integration test a generous explicit budget.
  }, 30_000);

  it('should allow POST /api/jobs with valid auth', async () => {
    const token = app.repos.settings.get('auth_token');

    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: {
        authorization: `Bearer ${token}`,
      },
      payload: makeJobPayload(),
    });

    expect(res.statusCode).toBe(201);
  });
});

// SEC-1 (review 2026-10-03): the hook used to test `request.url` — the RAW
// URL — for the `/api` prefix, while the router matches the DECODED path. So
// `/%61pi/jobs` skipped auth and still reached `GET /api/jobs`: full API
// access, as SYSTEM in service mode, with no token at all.
describe('Auth Plugin — the decision follows the matched route', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createAuthTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  const bypasses = [
    '/%61pi/jobs',
    '/%61%70%69/jobs',
    '/api/%6aobs',
    '/%61pi/settings',
    '/%61pi/settings/allowed-roots',
  ];

  for (const url of bypasses) {
    it(`refuses ${url} without a token`, async () => {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(401);
    });
  }

  it('refuses a percent-encoded write without a token', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/%61pi/settings/allowed-roots',
      payload: { roots: ['/tmp'] },
    });
    expect(res.statusCode).toBe(401);
  });

  it('still serves /health without a token', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('refuses an unmatched /api path without a token instead of leaking a 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(res.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Service-mode pairing (SVC-6 / SEC-10, review 2026-10-03)
// ---------------------------------------------------------------------------
// The master token lives in the service database, readable by SYSTEM and
// Administrators only. A standard user's GUI gets its OWN client token through
// an elevated `syncvault service pair`, stored by the service only as a hash
// and revocable one by one. Before sending any token, a client proves the
// listener on 7432 is the real service: an HMAC over its nonce, keyed with the
// hash of its token, which a port squatter cannot compute.
describe('Auth Plugin — client tokens and the identity challenge', () => {
  let app: FastifyInstance;
  let master: string;

  beforeEach(async () => {
    app = await createAuthTestServer();
    master = app.repos.settings.get('auth_token') ?? '';
  });

  afterEach(async () => {
    await app.close();
  });

  async function pair(name = 'manuel'): Promise<{ id: string; token: string }> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/clients',
      headers: { authorization: `Bearer ${master}` },
      payload: { name },
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ data: { id: string; token: string } }>().data;
  }

  it('lets the master token create a client token that then works', async () => {
    const client = await pair();
    const res = await app.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: { authorization: `Bearer ${client.token}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('stores only a hash of the client token', async () => {
    const client = await pair();
    expect(app.repos.settings.get('auth_clients') ?? '').not.toContain(client.token);
  });

  it('never lets a client token mint, list or revoke clients', async () => {
    const client = await pair();
    const auth = { authorization: `Bearer ${client.token}` };
    for (const [method, url] of [
      ['POST', '/api/auth/clients'],
      ['GET', '/api/auth/clients'],
      ['DELETE', `/api/auth/clients/${client.id}`],
    ] as const) {
      const res = await app.inject({ method, url, headers: auth, payload: { name: 'x' } });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('revokes one client without touching the others', async () => {
    const a = await pair('a');
    const b = await pair('b');
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/auth/clients/${a.id}`,
      headers: { authorization: `Bearer ${master}` },
    });
    expect(del.statusCode).toBe(204);
    const asA = await app.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: { authorization: `Bearer ${a.token}` },
    });
    const asB = await app.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: { authorization: `Bearer ${b.token}` },
    });
    expect(asA.statusCode).toBe(401);
    expect(asB.statusCode).toBe(200);
  });

  it('lists clients without their hashes', async () => {
    await pair('manuel');
    const res = await app.inject({
      method: 'GET',
      url: '/api/auth/clients',
      headers: { authorization: `Bearer ${master}` },
    });
    const list = res.json<{ data: Array<Record<string, unknown>> }>().data;
    expect(list).toHaveLength(1);
    expect(list[0]?.['name']).toBe('manuel');
    expect(list[0]).not.toHaveProperty('hash');
  });

  it('answers the challenge with a MAC only the token holder can predict', async () => {
    const client = await pair();
    const nonce = crypto.randomBytes(32).toString('hex');
    const res = await app.inject({
      method: 'GET',
      url: `/auth/challenge?client=${client.id}&nonce=${nonce}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ mac: string }>().mac).toBe(challengeMac(client.token, nonce));
    // The master token answers under the reserved id `master` (the CLI).
    const asMaster = await app.inject({
      method: 'GET',
      url: `/auth/challenge?client=master&nonce=${nonce}`,
    });
    expect(asMaster.json<{ mac: string }>().mac).toBe(challengeMac(master, nonce));
  });

  it('refuses a weak nonce (400) and an unknown client (404) with distinct codes', async () => {
    const short = await app.inject({
      method: 'GET',
      url: '/auth/challenge?client=master&nonce=ab',
    });
    expect(short.statusCode).toBe(400);
    const unknown = await app.inject({
      method: 'GET',
      url: `/auth/challenge?client=nope&nonce=${'a'.repeat(64)}`,
    });
    expect(unknown.statusCode).toBe(404);
  });

  // H-3 (review 2026-10-04): the challenge limiter was 30/min keyed by IP for
  // EVERYONE. Every caller is 127.0.0.1, so any local process could 429 every
  // paired user's identity check (their app then refuses to send its token).
  it('keeps a flood of challenges for one client from starving another (H-3)', async () => {
    const client = await pair();
    const nonce = 'a'.repeat(64);
    let last = 0;
    for (let i = 0; i < 200 && last !== 429; i++) {
      last = (await app.inject({ url: `/auth/challenge?client=master&nonce=${nonce}` })).statusCode;
    }
    expect(last).toBe(429);
    const res = await app.inject({ url: `/auth/challenge?client=${client.id}&nonce=${nonce}` });
    expect(res.statusCode).toBe(200);
  });

  it('allows each client a sensible number of checks per minute (H-3)', async () => {
    const client = await pair();
    for (let i = 0; i < 60; i++) {
      const res = await app.inject({
        url: `/auth/challenge?client=${client.id}&nonce=${'b'.repeat(64)}`,
      });
      expect(res.statusCode, `request ${i + 1}`).toBe(200);
    }
  });

  it('does not let rotating unknown client ids mint fresh buckets (H-3)', async () => {
    let last = 0;
    for (let i = 0; i < 200 && last !== 429; i++) {
      last = (
        await app.inject({
          url: `/auth/challenge?client=${crypto.randomUUID()}&nonce=${'c'.repeat(64)}`,
        })
      ).statusCode;
    }
    expect(last).toBe(429);
  });

  // L-2 (review 2026-10-04): re-pairing the same user minted a second token
  // and left the first one valid forever — a stale credential nobody holds.
  it('revokes the earlier client of the same user when it is paired again (L-2)', async () => {
    const sid = 'S-1-5-21-1-2-3-1001';
    const mint = async (): Promise<{ id: string; token: string }> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/clients',
        headers: { authorization: `Bearer ${master}` },
        payload: { name: 'manuel', userSid: sid },
      });
      expect(res.statusCode).toBe(201);
      return res.json<{ data: { id: string; token: string } }>().data;
    };
    const other = await pair('someone-else');
    const first = await mint();
    const second = await mint();
    const asFirst = await app.inject({
      url: '/api/jobs',
      headers: { authorization: `Bearer ${first.token}` },
    });
    const asSecond = await app.inject({
      url: '/api/jobs',
      headers: { authorization: `Bearer ${second.token}` },
    });
    const asOther = await app.inject({
      url: '/api/jobs',
      headers: { authorization: `Bearer ${other.token}` },
    });
    expect(asFirst.statusCode).toBe(401);
    expect(asSecond.statusCode).toBe(200);
    expect(asOther.statusCode).toBe(200);
  });

  it('also revokes a pre-L-2 client whose name is the SID (the old CLI default)', async () => {
    const sid = 'S-1-5-21-1-2-3-1002';
    const legacy = await pair(sid);
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/clients',
      headers: { authorization: `Bearer ${master}` },
      payload: { name: sid, userSid: sid },
    });
    expect(res.statusCode).toBe(201);
    const asLegacy = await app.inject({
      url: '/api/jobs',
      headers: { authorization: `Bearer ${legacy.token}` },
    });
    expect(asLegacy.statusCode).toBe(401);
  });

  it('refuses a userSid that is not a user account SID', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/clients',
      headers: { authorization: `Bearer ${master}` },
      payload: { name: 'x', userSid: 'S-1-5-18' },
    });
    expect(res.statusCode).toBe(400);
  });
});

// Review 2026-11-12 #1 (owner decision R3 #1): a paired client controls the
// whole service. As LocalSystem that is SYSTEM rights on the machine (an
// allowlisted C:\Users\<Admin> is enough), so pairing waits for the
// hardening to the virtual account.
describe('Auth Plugin — pairing needs a hardened service (#1)', () => {
  async function serverAs(
    serviceAccount: 'localsystem' | 'virtual' | 'other' | undefined,
  ): Promise<FastifyInstance> {
    const { createServer } = await import('./server.js');
    const app = await createServer({
      dbPath: ':memory:',
      logger: false,
      enableAuth: true,
      ...(serviceAccount === undefined ? {} : { serviceAccount }),
    });
    await app.ready();
    return app;
  }

  function mint(app: FastifyInstance): Promise<LightMyRequestResponse> {
    return app.inject({
      method: 'POST',
      url: '/api/auth/clients',
      headers: { authorization: `Bearer ${app.repos.settings.get('auth_token') ?? ''}` },
      payload: { name: 'u', userSid: 'S-1-5-21-1-2-3-1001' },
    });
  }

  it('refuses to mint a client token while the service runs as LocalSystem', async () => {
    const app = await serverAs('localsystem');
    try {
      const res = await mint(app);
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('harden-first');
      expect(app.repos.settings.get('auth_clients') ?? '[]').toBe('[]');
    } finally {
      await app.close();
    }
  });

  it('mints under the virtual account and in embedded mode', async () => {
    for (const account of ['virtual', undefined] as const) {
      const app = await serverAs(account);
      try {
        expect((await mint(app)).statusCode, String(account)).toBe(201);
      } finally {
        await app.close();
      }
    }
  });

  it('still revokes a client while the service runs as LocalSystem', async () => {
    const app = await serverAs('localsystem');
    try {
      app.repos.settings.set(
        'auth_clients',
        JSON.stringify([{ id: 'c1', name: 'u', hash: 'ab', createdAt: '2026-01-01T00:00:00Z' }]),
      );
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/auth/clients/c1',
        headers: { authorization: `Bearer ${app.repos.settings.get('auth_token') ?? ''}` },
      });
      expect(res.statusCode).toBe(204);
    } finally {
      await app.close();
    }
  });
});

// Fix run 5 (security follow-up to #1): refusing NEW pairings was not enough —
// a client paired while the service ran as the virtual account kept full
// control after a switch back to LocalSystem. Under LocalSystem a client
// token is no credential at all, on REST and on /ws; the master token still
// works, and revoking a client stays possible.
describe('Auth Plugin — client tokens wait for a hardened service', () => {
  const CLIENT_TOKEN = 'paired-client-token-harden-first-0123456789';

  async function serverWithClient(
    serviceAccount: 'localsystem' | 'virtual' | undefined,
  ): Promise<FastifyInstance> {
    const { createServer } = await import('./server.js');
    const app = await createServer({
      dbPath: ':memory:',
      logger: false,
      enableAuth: true,
      ...(serviceAccount === undefined ? {} : { serviceAccount }),
    });
    await app.ready();
    const hash = crypto.createHash('sha256').update(CLIENT_TOKEN, 'utf8').digest('hex');
    app.repos.settings.set(
      'auth_clients',
      JSON.stringify([{ id: 'c1', name: 'u', hash, createdAt: '2026-01-01T00:00:00Z' }]),
    );
    return app;
  }

  const getJobs = (app: FastifyInstance, token: string): Promise<LightMyRequestResponse> =>
    app.inject({ method: 'GET', url: '/api/jobs', headers: { authorization: `Bearer ${token}` } });

  /** Status and body of the answer to a /ws upgrade. */
  async function upgrade(
    app: FastifyInstance,
    token: string,
  ): Promise<{ status: number; body: string }> {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no address');
    const { default: WebSocket } = await import('ws');
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws?token=${token}`);
      ws.on('open', () => {
        ws.close();
        resolve({ status: 101, body: '' });
      });
      ws.on('unexpected-response', (_req, res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString('utf8')));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      ws.on('error', (err) => {
        if (!/Unexpected server response/.test(err.message)) reject(err);
      });
    });
  }

  it('answers a client token on REST with 401 harden-first under LocalSystem', async () => {
    const app = await serverWithClient('localsystem');
    try {
      const res = await getJobs(app, CLIENT_TOKEN);
      expect(res.statusCode).toBe(401);
      expect(res.json<{ code: string }>().code).toBe('harden-first');
    } finally {
      await app.close();
    }
  });

  it('refuses a client token on /ws with 401 harden-first under LocalSystem', async () => {
    const app = await serverWithClient('localsystem');
    try {
      const res = await upgrade(app, CLIENT_TOKEN);
      expect(res.status).toBe(401);
      expect((JSON.parse(res.body) as { code?: string }).code).toBe('harden-first');
    } finally {
      await app.close();
    }
  });

  it('keeps the master token working under LocalSystem, on REST and /ws', async () => {
    const app = await serverWithClient('localsystem');
    try {
      const master = app.repos.settings.get('auth_token') ?? '';
      expect((await getJobs(app, master)).statusCode).toBe(200);
      expect((await upgrade(app, master)).status).toBe(101);
    } finally {
      await app.close();
    }
  });

  it('accepts the same client token under the virtual account and embedded', async () => {
    for (const account of ['virtual', undefined] as const) {
      const app = await serverWithClient(account);
      try {
        expect((await getJobs(app, CLIENT_TOKEN)).statusCode, String(account)).toBe(200);
        expect((await upgrade(app, CLIENT_TOKEN)).status, String(account)).toBe(101);
      } finally {
        await app.close();
      }
    }
  });

  it('still lets the master token revoke that client under LocalSystem', async () => {
    const app = await serverWithClient('localsystem');
    try {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/auth/clients/c1',
        headers: { authorization: `Bearer ${app.repos.settings.get('auth_token') ?? ''}` },
      });
      expect(res.statusCode).toBe(204);
      expect(app.repos.settings.get('auth_clients')).toBe('[]');
    } finally {
      await app.close();
    }
  });
});
