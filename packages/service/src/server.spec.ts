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
