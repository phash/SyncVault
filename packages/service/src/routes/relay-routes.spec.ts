// ---------------------------------------------------------------------------
// SyncVault — Relay Routes Tests (SDD: written before implementation)
// REST endpoints for relay server status.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

describe('Relay Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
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
});
