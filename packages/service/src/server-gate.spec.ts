// ---------------------------------------------------------------------------
// SyncVault — Companion + Relay route-gating tests (C1/C2 audit v0.4.2)
// ---------------------------------------------------------------------------
// The companion PWA and the relay WebSocket are both protocol-level
// security liabilities in their current form (see audit v0.4.2 findings
// C1 + C2). They stay in the tree because the pairing/identity redesign
// is non-trivial, but they must NOT be mounted in production builds
// unless an operator explicitly opts in. The server factory therefore
// gates their registration behind `enableCompanion` / `enableRelay`,
// which default to `false`.
//
// These tests lock in that default: a bare `createServer()` must return
// 404 on every companion/mobile/relay route. Flipping either flag to
// `true` is an explicit, auditable decision a future contributor has to
// make — it is not possible to silently ship them enabled by accident.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { createTestServerWithoutOptionalRoutes } from './test-helpers.js';

describe('Companion + Relay default gating (C1/C2)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServerWithoutOptionalRoutes();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns 404 on GET /companion when enableCompanion is off', async () => {
    const res = await app.inject({ method: 'GET', url: '/companion' });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 on /api/mobile/* when enableCompanion is off', async () => {
    const status = await app.inject({ method: 'GET', url: '/api/mobile/status' });
    expect(status.statusCode).toBe(404);

    const jobs = await app.inject({ method: 'GET', url: '/api/mobile/jobs' });
    expect(jobs.statusCode).toBe(404);
  });

  it('returns 404 on /api/relay/* when enableRelay is off', async () => {
    const status = await app.inject({ method: 'GET', url: '/api/relay/status' });
    expect(status.statusCode).toBe(404);

    const peers = await app.inject({ method: 'GET', url: '/api/relay/peers' });
    expect(peers.statusCode).toBe(404);
  });

  it('closes the /relay WebSocket with a non-101 handshake when enableRelay is off', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('Invalid address');
    const port = address.port;

    const closeCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/relay?peerId=x`);
      ws.on('close', (code) => resolve(code));
      ws.on('unexpected-response', (_req, res) => {
        // When the route isn't mounted, Fastify returns a 404 → the upgrade
        // never completes. `unexpected-response` fires — close with 4404 as
        // a sentinel the test can assert on.
        resolve(4404);
        res.destroy();
      });
      ws.on('error', () => {
        /* ignore — the close / unexpected-response handler resolves the promise */
      });
    });

    expect(closeCode).not.toBe(1000); // not a clean close
  });
});
