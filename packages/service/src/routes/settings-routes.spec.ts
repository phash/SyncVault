// ---------------------------------------------------------------------------
// SyncVault — Settings Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

describe('Settings Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/settings ──────────────────────────────────────────────

  describe('GET /api/settings', () => {
    it('should return settings', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/settings',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Record<string, string> }>();
      expect(body.data).toBeDefined();
      expect(typeof body.data).toBe('object');
    });
  });

  // ── PUT /api/settings ──────────────────────────────────────────────

  describe('PUT /api/settings', () => {
    it('should update settings', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          theme: 'dark',
          language: 'en',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { theme: string; language: string } }>();
      expect(body.data.theme).toBe('dark');
      expect(body.data.language).toBe('en');
    });

    it('should persist settings across requests', async () => {
      await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: { theme: 'dark' },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { theme: string } }>();
      expect(body.data.theme).toBe('dark');
    });

    it('should reject auth_token updates', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          auth_token: 'new-token-value',
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('auth_token');
    });

    it('should reject file_path_allowed_roots via the generic endpoint (must use dedicated route)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          file_path_allowed_roots: JSON.stringify(['C:\\Users\\test']),
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('file_path_allowed_roots');
    });

    it('should reject ai_anthropic_key via the generic endpoint (must use dedicated route)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          ai_anthropic_key: 'sk-ant-secret',
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('ai_anthropic_key');
    });

    it('should allow regular keys via the generic endpoint', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings',
        payload: {
          notify_on_error: 'true',
          log_level: 'info',
        },
      });

      expect(res.statusCode).toBe(200);
    });
  });

  // ── POST /api/settings/test-ftp ────────────────────────────────────

  describe('POST /api/settings/test-ftp', () => {
    it('should return validation error for invalid payload', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/test-ftp',
        payload: {
          host: '',
        },
      });

      expect(res.statusCode).toBe(400);
    });

    it('should report connection failure for unreachable host', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/test-ftp',
        payload: {
          host: '127.0.0.1',
          port: 19999, // Port that is very unlikely to be listening
          username: 'test',
          password: 'test',
          secure: false,
        },
      });

      expect(res.statusCode).toBe(422);
      const body = res.json<{ data: { success: boolean; error?: string } }>();
      expect(body.data.success).toBe(false);
      expect(body.data.error).toBeDefined();
    }, 30000); // Allow time for FTP connection attempt

    it('should return 429 after exceeding the per-route limit of 5 requests/min', async () => {
      const testApp = await createTestServer();
      const payload = {
        host: '127.0.0.1',
        port: 19999,
        username: 'test',
        password: 'test',
        secure: false,
      };

      let lastStatus = 0;
      for (let i = 0; i < 6; i++) {
        const res = await testApp.inject({
          method: 'POST',
          url: '/api/settings/test-ftp',
          payload,
        });
        lastStatus = res.statusCode;
      }

      await testApp.close();

      expect(lastStatus).toBe(429);
    }, 60000);
  });
});
