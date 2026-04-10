// ---------------------------------------------------------------------------
// SyncVault — Known Hosts Routes Tests (SEC-H1)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

// Two valid OpenSSH SHA256 fingerprints for testing. Each is a 43-char base64
// string (32 bytes SHA-256 → 43 base64 chars without padding) prefixed with
// `SHA256:`. These are what `ssh-keygen -lf` produces.
const VALID_FP_A = 'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s';
const VALID_FP_B = 'SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg';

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
          fingerprint: VALID_FP_A,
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
        fingerprint: VALID_FP_A,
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
          fingerprint: VALID_FP_A,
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
          fingerprint: VALID_FP_A,
          keyType: 'ssh-rsa',
        },
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: VALID_FP_B,
          keyType: 'ssh-ed25519',
        },
      });

      expect(res.statusCode).toBe(201);

      // Verify only one entry exists and it has the new fingerprint
      const listRes = await app.inject({ method: 'GET', url: '/api/known-hosts' });
      const body = listRes.json<{ data: Array<{ fingerprint: string }> }>();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]?.fingerprint).toBe(VALID_FP_B);
    });

    it('returns 400 when host is missing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: { port: 22, fingerprint: VALID_FP_A, keyType: 'ssh-rsa' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when port is out of range', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 99999,
          fingerprint: VALID_FP_A,
          keyType: 'ssh-rsa',
        },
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
        payload: { host: 'sftp.example.com', port: 22, fingerprint: VALID_FP_A },
      });
      expect(res.statusCode).toBe(400);
    });

    // ── Fingerprint format validation ─────────────────────────────────────

    it('returns 400 when fingerprint is hex (legacy/wrong format)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'aabbccddeeff0011223344556677889900112233445566778899aabbccddeeff',
          keyType: 'ssh-rsa',
        },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string; details: unknown }>();
      expect(body.error).toBe('Validation failed');
    });

    it('returns 400 when fingerprint lacks the SHA256: prefix', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s',
          keyType: 'ssh-rsa',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when fingerprint has the wrong base64 length', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'SHA256:tooshort',
          keyType: 'ssh-rsa',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when fingerprint uses the wrong hash algorithm', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'MD5:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
          keyType: 'ssh-rsa',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when fingerprint has padding `=` characters', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s=',
          keyType: 'ssh-rsa',
        },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when fingerprint contains whitespace', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/known-hosts',
        payload: {
          host: 'sftp.example.com',
          port: 22,
          fingerprint: 'SHA256: uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s',
          keyType: 'ssh-rsa',
        },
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
          fingerprint: VALID_FP_A,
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
