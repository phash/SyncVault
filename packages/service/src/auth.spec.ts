// ---------------------------------------------------------------------------
// SyncVault — Auth Plugin Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createAuthTestServer, makeJobPayload } from './test-helpers.js';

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
