// ---------------------------------------------------------------------------
// SyncVault — Auth Plugin Tests
// ---------------------------------------------------------------------------

import crypto from 'node:crypto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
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

  it('refuses a weak nonce and an unknown client without revealing which', async () => {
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
});
