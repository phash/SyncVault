// ---------------------------------------------------------------------------
// SyncVault — server.ts integration tests
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createServer, isLoopbackHost } from './server.js';

let server: FastifyInstance | null = null;

afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

describe('CORS origin allowlist', () => {
  it('rejects CORS preflight from file:// origin (SEC-H6)', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/api/jobs',
      headers: {
        origin: 'file://',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    // CORS reject: no Access-Control-Allow-Origin echoing file://
    expect(response.headers['access-control-allow-origin']).not.toBe('file://');
    // Either the header is absent entirely OR it's set to the wildcard / another value
  });

  it('allows CORS preflight from http://localhost:7432', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/api/jobs',
      headers: {
        origin: 'http://localhost:7432',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:7432');
  });

  it('allows CORS preflight from http://127.0.0.1:7432', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/api/jobs',
      headers: {
        origin: 'http://127.0.0.1:7432',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(response.headers['access-control-allow-origin']).toBe('http://127.0.0.1:7432');
  });
});

// ---------------------------------------------------------------------------
// TEST-GAP-4 (v0.2.2): auth is mandatory by default
// ---------------------------------------------------------------------------
// The v0.1.9 audit closed SEC-1 by making `enableAuth: true` the default in
// `createServer()`. Before v0.2.2 the "default is on" contract was enforced
// only by review convention — every existing spec either uses
// `createAuthTestServer()` (explicitly on) or `createTestServer()` (explicitly
// off). No test verified that omitting the field entirely behaves the same
// as `enableAuth: true`.
//
// These tests lock in the default so a future refactor that accidentally
// flips it (e.g. `enableAuth ?? false` instead of `enableAuth ?? true`)
// gets caught in CI.
// ---------------------------------------------------------------------------

describe('createServer — auth mandatory by default (SEC-1 / TEST-GAP-4)', () => {
  it('rejects an unauthenticated GET /api/jobs with 401 when enableAuth is omitted', async () => {
    // No `enableAuth` key at all — should default to true.
    server = await createServer({ dbPath: ':memory:', logger: false });

    const response = await server.inject({
      method: 'GET',
      url: '/api/jobs',
      // Deliberately no Authorization header
    });

    expect(response.statusCode).toBe(401);
  });

  it('rejects an unauthenticated GET /api/jobs with 401 when enableAuth: true is explicit', async () => {
    server = await createServer({ dbPath: ':memory:', logger: false, enableAuth: true });

    const response = await server.inject({
      method: 'GET',
      url: '/api/jobs',
    });

    expect(response.statusCode).toBe(401);
  });

  it('accepts an unauthenticated GET /api/jobs with 200 only when enableAuth: false is explicit', async () => {
    // This is the test-only escape hatch. Production code must never pass
    // `false`. The test documents the fact that the hatch exists ONLY when
    // the caller opts in, and that silent defaults cannot flip it on.
    server = await createServer({ dbPath: ':memory:', logger: false, enableAuth: false });

    const response = await server.inject({
      method: 'GET',
      url: '/api/jobs',
    });

    expect(response.statusCode).toBe(200);
  });
});

// A-3 + B-3 (audit v0.4.2 re-review): global error handler must not echo
// raw `err.message` (which may include absolute FS paths) to the client.
describe('global error handler (A-3 / B-3)', () => {
  it('returns a sanitised 500 payload without leaking err.message', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    // Register a synthetic handler that throws an fs-style ErrnoException.
    server.get('/test-boom', () => {
      const err = new Error(
        "EACCES: permission denied, open 'C:\\Users\\victim\\Documents\\secrets.txt'",
      ) as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    });
    await server.ready();

    const res = await server.inject({ method: 'GET', url: '/test-boom' });
    expect(res.statusCode).toBe(500);
    const body = res.json<{ error: string; code?: string }>();
    expect(body.error).toBe('Internal server error');
    expect(body.code).toBe('EACCES');
    // Absolute paths from the raw error message must NOT be in the body
    expect(JSON.stringify(body)).not.toContain('secrets.txt');
    expect(JSON.stringify(body)).not.toContain('victim');
  });

  it('forwards 4xx errors verbatim (validation / auth messages are safe)', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    server.get('/test-bad-request', () => {
      const err = new Error('Invalid request: missing foo') as Error & { statusCode: number };
      err.statusCode = 400;
      throw err;
    });
    await server.ready();

    const res = await server.inject({ method: 'GET', url: '/test-bad-request' });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string }>();
    expect(body.error).toBe('Invalid request: missing foo');
  });
});

describe('/health version reporting', () => {
  it('reports the injected appVersion (not a hard-coded literal)', async () => {
    server = await createServer({
      dbPath: ':memory:',
      enableAuth: false,
      logger: false,
      appVersion: '1.2.3',
    });
    const res = await server.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string; version: string }>();
    expect(body.status).toBe('ok');
    expect(body.version).toBe('1.2.3');
  });

  it("falls back to 'unknown' when appVersion is omitted", async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    const res = await server.inject({ method: 'GET', url: '/health' });
    const body = res.json<{ version: string }>();
    expect(body.version).toBe('unknown');
  });
});

// SEC-3 (review 2026-10-03): DNS rebinding. A page that re-points its own
// hostname at 127.0.0.1 is same-origin with itself, so CORS never fires — only
// the Host header still names the attacker's domain.
describe('Host header (DNS rebinding)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('refuses a request addressed to a foreign hostname, before auth', async () => {
    app = await createServer({ dbPath: ':memory:', logger: false });
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'evil.example:7432' },
    });
    expect(res.statusCode).toBe(421);
  });

  for (const host of ['localhost:7432', '127.0.0.1:7432', '[::1]:7432', 'LOCALHOST']) {
    it(`answers a request addressed to ${host}`, async () => {
      app = await createServer({ dbPath: ':memory:', logger: false });
      const res = await app.inject({ method: 'GET', url: '/health', headers: { host } });
      expect(res.statusCode).toBe(200);
    });
  }

  it('refuses a request without a Host header', () => {
    expect(isLoopbackHost(undefined)).toBe(false);
    expect(isLoopbackHost('')).toBe(false);
    expect(isLoopbackHost('127.0.0.1.evil.example')).toBe(false);
  });
});
