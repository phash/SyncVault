// ---------------------------------------------------------------------------
// SyncVault — Companion Routes Tests (SDD: written before implementation)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

describe('Companion Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /companion ─────────────────────────────────────────────────────

  describe('GET /companion', () => {
    it('should return 200 with HTML content type', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
    });

    it('should return a valid HTML page with SyncVault title', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      expect(res.body).toContain('<!DOCTYPE html>');
      expect(res.body).toContain('SyncVault');
    });

    it('should reference the mobile API endpoints in the page script', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      expect(res.body).toContain('/api/mobile/status');
      expect(res.body).toContain('/api/mobile/jobs');
      expect(res.body).toContain('/api/mobile/notifications');
    });

    it('should include a trigger-job form or button markup', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      // Page must have an interactive element to trigger jobs
      expect(res.body).toContain('/api/mobile/jobs');
      expect(res.body.toLowerCase()).toMatch(/run|trigger|start/);
    });

    it('should set cache-control header to prevent stale responses', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      expect(res.headers['cache-control']).toBe('no-cache');
    });
  });
});
