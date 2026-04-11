// ---------------------------------------------------------------------------
// SyncVault — server.ts integration tests
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createServer } from './server.js';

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
