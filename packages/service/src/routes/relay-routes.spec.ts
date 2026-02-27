// ---------------------------------------------------------------------------
// SyncVault — Relay Routes Tests (SDD: written before implementation)
// REST endpoints for relay server status.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { createTestServer } from '../test-helpers.js';
import { relayServer } from './relay-routes.js';

// ---------------------------------------------------------------------------
// WS helpers (same buffer pattern as ws-routes.spec.ts)
// ---------------------------------------------------------------------------

type BufWs = WebSocket & { _msgs: Array<Record<string, unknown>> };
const openSockets: BufWs[] = [];

async function startListening(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Invalid address');
  return address.port;
}

function connectWs(port: number, path: string): Promise<BufWs> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`) as BufWs;
    ws._msgs = [];
    openSockets.push(ws);
    ws.on('message', (raw) => {
      try {
        ws._msgs.push(JSON.parse((raw as Buffer).toString('utf8')) as Record<string, unknown>);
      } catch {
        /* ignore */
      }
    });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

describe('Relay Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
    openSockets.length = 0;
  });

  afterEach(async () => {
    for (const ws of openSockets) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    openSockets.length = 0;
    await app.close();
  });

  // ── GET /api/relay/status ─────────────────────────────────────────────

  describe('GET /api/relay/status', () => {
    it('should return 200 with connectedPeers and uptime', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/relay/status',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { connectedPeers: number; uptime: number } }>();
      expect(body.data).toHaveProperty('connectedPeers');
      expect(body.data).toHaveProperty('uptime');
      expect(typeof body.data.connectedPeers).toBe('number');
      expect(typeof body.data.uptime).toBe('number');
      expect(body.data.connectedPeers).toBe(0);
    });
  });

  // ── GET /api/relay/peers ──────────────────────────────────────────────

  describe('GET /api/relay/peers', () => {
    it('should return 200 with array of peer IDs', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/relay/peers',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data).toHaveLength(0);
    });
  });

  // ── GET /relay — WebSocket endpoint ───────────────────────────────────

  describe('GET /relay (WebSocket)', () => {
    it('should close with code 1008 when peerId query param is missing', async () => {
      const port = await startListening(app);

      const closeCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`);
        ws.on('close', (code) => resolve(code));
        ws.on('error', () => {
          /* ignore */
        });
      });

      expect(closeCode).toBe(1008);
    });

    it('should register the peer when valid peerId is provided', async () => {
      const port = await startListening(app);
      const peerId = 'test-peer-relay-spec';

      const ws = await connectWs(port, `/relay?peerId=${peerId}`);

      // Give the server time to register
      await new Promise((r) => setTimeout(r, 30));

      expect(relayServer.getPeers()).toContain(peerId);

      // Cleanup: terminate socket → server fires close → removePeer
      ws.terminate();
      await new Promise((r) => setTimeout(r, 30));
      relayServer.disconnect(peerId); // ensure cleanup even if close event races
    });
  });
});
