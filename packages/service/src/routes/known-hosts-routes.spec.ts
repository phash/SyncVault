// ---------------------------------------------------------------------------
// SyncVault — Known Hosts Routes Tests (SEC-H1)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

describe('Known Hosts Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/known-hosts ─────────────────────────────────────────────────

  describe('GET /api/known-hosts', () => {
    it('returns an empty list when no hosts are approved', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/known-hosts',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[] }>();
      expect(body.data).toEqual([]);
    });

    it('returns approved hosts after a POST', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'aabbccddeeff',
          keyType: 'ssh-ed25519',
        },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/known-hosts',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: Array<{ host: string; port: number; fingerprint: string; keyType: string }>;
      }>();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({
        host: 'sftp.example.com',
        port: 22,
        fingerprint: 'aabbccddeeff',
        keyType: 'ssh-ed25519',
      });
    });
  });

  // ── POST /api/known-hosts ────────────────────────────────────────────────

  describe('POST /api/known-hosts', () => {
    it('approves a new host and returns 201', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'aabbccddeeff',
          keyType: 'ssh-rsa',
        },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json<{ data: string }>();
      expect(body.data).toBe('approved');
    });

    it('updates an existing host and returns 201', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'old-fingerprint',
          keyType: 'ssh-rsa',
        },
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'new-fingerprint',
          keyType: 'ssh-ed25519',
        },
      });

      expect(res.statusCode).toBe(201);

      // Verify only one entry exists and it has the new fingerprint
      const listRes = await app.inject({ method: 'GET', url: '/api/known-hosts' });
      const body = listRes.json<{ data: Array<{ fingerprint: string }> }>();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]?.fingerprint).toBe('new-fingerprint');
    });

    it('returns 400 when host is missing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: { port: 22, fingerprint: 'fp', keyType: 'ssh-rsa' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when port is out of range', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: { host: 'sftp.example.com', port: 99999, fingerprint: 'fp', keyType: 'ssh-rsa' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when fingerprint is empty', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: { host: 'sftp.example.com', port: 22, fingerprint: '', keyType: 'ssh-rsa' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when keyType is missing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: { host: 'sftp.example.com', port: 22, fingerprint: 'fp' },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // ── DELETE /api/known-hosts ──────────────────────────────────────────────

  describe('DELETE /api/known-hosts', () => {
    it('removes an approved host and returns 204', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'aabbcc',
          keyType: 'ssh-rsa',
        },
      });

      const res = await app.inject({
        method: 'DELETE',
        url: '/api/known-hosts',
        payload: { host: 'sftp.example.com', port: 22 },
      });

      expect(res.statusCode).toBe(204);

      const listRes = await app.inject({ method: 'GET', url: '/api/known-hosts' });
      const body = listRes.json<{ data: unknown[] }>();
      expect(body.data).toHaveLength(0);
    });

    it('returns 204 even when the host does not exist (idempotent)', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/known-hosts',
        payload: { host: 'nonexistent.example.com', port: 22 },
      });
      expect(res.statusCode).toBe(204);
    });

    it('returns 400 when host is missing', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/known-hosts',
        payload: { port: 22 },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when port is out of range', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/known-hosts',
        payload: { host: 'sftp.example.com', port: 0 },
      });
      expect(res.statusCode).toBe(400);
    });
  });
});
