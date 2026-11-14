// ---------------------------------------------------------------------------
// SyncVault — Companion, mobile and relay routes are removed (review 2026-11-12 #203)
// ---------------------------------------------------------------------------
// The companion PWA, its /api/mobile/* API and the relay WebSocket were
// gated behind `enableCompanion` / `enableRelay` since audit v0.4.2 (C1/C2)
// and no shipped entry point (service-main, the embedded Electron server,
// the dev start) ever switched them on. The companion page could not even
// load data: its fetches carried no bearer token and always got 401. They
// were removed, not gated: nothing may answer on these paths, and no option
// can bring them back.
// ---------------------------------------------------------------------------

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { createTestServer } from './test-helpers.js';

const here = dirname(fileURLToPath(import.meta.url)); // packages/service/src

describe('companion, mobile and relay routes are removed (#203)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns 404 on GET /companion and its PWA files', async () => {
    for (const url of ['/companion', '/companion/manifest.json', '/companion/sw.js']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
    }
  });

  it('returns 404 on /api/mobile/*', async () => {
    const status = await app.inject({ method: 'GET', url: '/api/mobile/status' });
    expect(status.statusCode).toBe(404);

    const jobs = await app.inject({ method: 'GET', url: '/api/mobile/jobs' });
    expect(jobs.statusCode).toBe(404);
  });

  it('returns 404 on /api/relay/*', async () => {
    const status = await app.inject({ method: 'GET', url: '/api/relay/status' });
    expect(status.statusCode).toBe(404);

    const peers = await app.inject({ method: 'GET', url: '/api/relay/peers' });
    expect(peers.statusCode).toBe(404);
  });

  it('refuses the /relay WebSocket upgrade', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Invalid address');
    const port = address.port;

    const closeCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/relay?peerId=x`);
      ws.on('close', (code) => resolve(code));
      ws.on('unexpected-response', (_req, res) => {
        // No route: Fastify answers 404 and the upgrade never completes.
        resolve(4404);
        res.destroy();
      });
      ws.on('error', () => {
        /* ignore — the close / unexpected-response handler resolves the promise */
      });
    });

    expect(closeCode).toBe(4404);
  });

  it('has no option, route module or relay core left that could mount them', () => {
    const server = readFileSync(join(here, 'server.ts'), 'utf8');
    expect(server).not.toMatch(/enableCompanion|enableRelay/);
    for (const rel of [
      'routes/companion-routes.ts',
      'routes/mobile-routes.ts',
      'routes/relay-routes.ts',
      'companion',
      '../../core/src/relay',
    ]) {
      expect(existsSync(join(here, rel)), rel).toBe(false);
    }
  });
});

// SEC-17 (review 2026-10-03): the peer-sync feature was dead on arrival — a
// peer's `/api/peers/self/export` needs that peer's bearer token, so every
// proxied fetch answered 401; the service binds 127.0.0.1, so no peer could
// reach it anyway; and the `.local` host allowance turned the proxy into an
// SSRF primitive. Removed, not gated: nothing may answer on these paths, with
// or without the optional-route flags.
describe('peer routes are removed (SEC-17)', () => {
  it.each([
    ['GET', '/api/peers'],
    ['POST', '/api/peers'],
    ['GET', '/api/peers/self'],
    ['GET', '/api/peers/self/export'],
    ['GET', '/api/peers/abc/jobs'],
    ['DELETE', '/api/peers/abc'],
  ] as const)('%s %s answers 404', async (method, url) => {
    const { createTestServer } = await import('./test-helpers.js');
    const app = await createTestServer();
    try {
      const res = await app.inject({ method, url, payload: method === 'POST' ? {} : undefined });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
