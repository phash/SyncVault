// ---------------------------------------------------------------------------
// SyncVault — Peer Routes Tests (SDD: written before implementation)
// Multi-computer job-config sync via REST peer discovery.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import { clearPeers } from './peer-routes.js';

describe('Peer Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
    clearPeers();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/peers ────────────────────────────────────────────────────

  describe('GET /api/peers', () => {
    it('should return an empty list when no peers are registered', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/peers' });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[] }>();
      expect(body.data).toEqual([]);
    });

    it('should return all registered peers', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Laptop', host: '192.168.1.10', port: 7432 },
      });
      await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'NAS', host: '192.168.1.20', port: 7432 },
      });

      const res = await app.inject({ method: 'GET', url: '/api/peers' });
      const body = res.json<{ data: unknown[] }>();
      expect(body.data).toHaveLength(2);
    });
  });

  // ── POST /api/peers ───────────────────────────────────────────────────

  describe('POST /api/peers', () => {
    it('should register a new peer and return 201', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Desktop', host: '192.168.1.5', port: 7432 },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json<{
        data: { id: string; name: string; host: string; port: number; addedAt: number };
      }>();
      expect(body.data.name).toBe('Desktop');
      expect(body.data.host).toBe('192.168.1.5');
      expect(body.data.port).toBe(7432);
      expect(body.data.id).toBeDefined();
      expect(body.data.addedAt).toBeGreaterThan(0);
    });

    it('should return 400 when host is missing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Test', port: 7432 },
      });

      expect(res.statusCode).toBe(400);
    });

    it('should return 400 when name is missing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { host: '192.168.1.5', port: 7432 },
      });

      expect(res.statusCode).toBe(400);
    });

    it('should use default port 7432 when port is not specified', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Server', host: '10.0.0.1' },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json<{ data: { port: number } }>();
      expect(body.data.port).toBe(7432);
    });

    it('should accept optional relayUrl field', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Relay Peer', host: '10.0.0.5', relayUrl: 'ws://relay.example.com/relay' },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json<{ data: { relayUrl?: string } }>();
      expect(body.data.relayUrl).toBe('ws://relay.example.com/relay');
    });

    it('should return 400 when port is not a number', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Bad', host: '10.0.0.1', port: 'abc' },
      });

      expect(res.statusCode).toBe(400);
    });
  });

  // ── GET /api/peers/self ───────────────────────────────────────────────

  describe('GET /api/peers/self', () => {
    it('should return info about this instance', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/peers/self' });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { version: string; uptime: number; hostname: string } }>();
      expect(body.data.version).toBeDefined();
      expect(body.data.uptime).toBeGreaterThanOrEqual(0);
      expect(body.data.hostname).toBeDefined();
    });
  });

  // ── DELETE /api/peers/:id ─────────────────────────────────────────────

  describe('DELETE /api/peers/:id', () => {
    it('should remove a registered peer and return 204', async () => {
      const registerRes = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Desktop', host: '192.168.1.5', port: 7432 },
      });
      const peer = registerRes.json<{ data: { id: string } }>().data;

      const deleteRes = await app.inject({
        method: 'DELETE',
        url: `/api/peers/${peer.id}`,
      });
      expect(deleteRes.statusCode).toBe(204);

      // Verify it's gone
      const listRes = await app.inject({ method: 'GET', url: '/api/peers' });
      const body = listRes.json<{ data: unknown[] }>();
      expect(body.data).toHaveLength(0);
    });

    it('should return 404 for a non-existent peer', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/peers/nonexistent-id',
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Peer not found');
    });
  });

  // ── GET /api/peers/:id/jobs ───────────────────────────────────────────

  describe('GET /api/peers/:id/jobs', () => {
    it('should return 404 when peer does not exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/peers/nonexistent/jobs',
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Peer not found');
    });

    it('should proxy and return the remote peer response on success', async () => {
      const mockPayload = { data: { version: '0.1.0', jobs: [], exportedAt: 1 } };
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve(mockPayload),
        }),
      );

      const registerRes = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Remote', host: '192.168.1.100', port: 7432 },
      });
      const peer = registerRes.json<{ data: { id: string; lastSeen: null } }>().data;

      const res = await app.inject({
        method: 'GET',
        url: `/api/peers/${peer.id}/jobs`,
      });

      expect(res.statusCode).toBe(200);
      vi.unstubAllGlobals();
    });

    it('should return 502 when the remote peer responds with a non-ok status', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValueOnce({
          ok: false,
          status: 503,
        }),
      );

      const registerRes = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Down', host: '10.0.0.1', port: 7432 },
      });
      const peer = registerRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'GET',
        url: `/api/peers/${peer.id}/jobs`,
      });

      expect(res.statusCode).toBe(502);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('503');
      vi.unstubAllGlobals();
    });

    it('should return 502 when fetch throws a network error', async () => {
      // A-3 (re-review): handler now returns { error, code } without the
      // raw error message. The errno code is still exposed so the UI can
      // show a useful hint.
      const netErr = Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
      vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(netErr));

      const registerRes = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Unreachable', host: '10.0.0.2', port: 7432 },
      });
      const peer = registerRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'GET',
        url: `/api/peers/${peer.id}/jobs`,
      });

      expect(res.statusCode).toBe(502);
      const body = res.json<{ error: string; code: string }>();
      expect(body.error).toBe('Could not reach peer');
      expect(body.code).toBe('ECONNREFUSED');
      vi.unstubAllGlobals();
    });

    it('passes redirect: "error" to fetch (B-7 SSRF hardening)', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: { version: '0.4', exportedAt: 0, sourceHostname: 'x', jobs: [] },
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      const registerRes = await app.inject({
        method: 'POST',
        url: '/api/peers',
        payload: { name: 'Peer', host: '10.0.0.3', port: 7432 },
      });
      const peer = registerRes.json<{ data: { id: string } }>().data;

      await app.inject({
        method: 'GET',
        url: `/api/peers/${peer.id}/jobs`,
      });

      const [, opts] = fetchMock.mock.calls[0] ?? [];
      expect(opts).toEqual(expect.objectContaining({ redirect: 'error' }));
      vi.unstubAllGlobals();
    });
  });

  // ── POST /api/peers/export ────────────────────────────────────────────

  describe('POST /api/peers/export', () => {
    it('should return an empty job list when no jobs exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/peers/self/export',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { version: string; jobs: unknown[] } }>();
      expect(body.data.jobs).toEqual([]);
      expect(body.data.version).toBeDefined();
    });

    it('should export existing jobs', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({ name: 'Export Test Job' }),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/peers/self/export',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { jobs: Array<{ name: string }> } }>();
      expect(body.data.jobs).toHaveLength(1);
      expect(body.data.jobs[0]!.name).toBe('Export Test Job');
    });
  });
});
