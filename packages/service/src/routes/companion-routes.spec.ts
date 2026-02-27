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

  // ── GET /companion/manifest.webmanifest ────────────────────────────────

  describe('GET /companion/manifest.webmanifest', () => {
    it('should return 200 with manifest+json content type', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion/manifest.webmanifest',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('application/manifest+json');
    });

    it('should include required PWA manifest fields', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion/manifest.webmanifest',
      });

      const manifest = JSON.parse(res.body) as Record<string, unknown>;
      expect(manifest).toHaveProperty('name', 'SyncVault Companion');
      expect(manifest).toHaveProperty('short_name', 'SyncVault');
      expect(manifest).toHaveProperty('start_url', '/companion');
      expect(manifest).toHaveProperty('display', 'standalone');
      expect(manifest).toHaveProperty('icons');
      expect(Array.isArray(manifest.icons)).toBe(true);
      expect((manifest.icons as unknown[]).length).toBeGreaterThanOrEqual(2);
    });
  });

  // ── GET /companion/sw.js ───────────────────────────────────────────────

  describe('GET /companion/sw.js', () => {
    it('should return 200 with javascript content type', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion/sw.js',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('application/javascript');
    });

    it('should include Service-Worker-Allowed header', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion/sw.js',
      });

      expect(res.headers['service-worker-allowed']).toBe('/');
    });

    it('should contain service worker event listeners', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion/sw.js',
      });

      expect(res.body).toContain("addEventListener('install'");
      expect(res.body).toContain("addEventListener('activate'");
      expect(res.body).toContain("addEventListener('fetch'");
    });
  });

  // ── GET /companion/offline.html ────────────────────────────────────────

  describe('GET /companion/offline.html', () => {
    it('should return 200 with HTML content type', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion/offline.html',
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
    });

    it('should contain offline message', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion/offline.html',
      });

      expect(res.body).toContain('offline');
      expect(res.body).toContain('<!DOCTYPE html>');
    });
  });

  // ── GET /companion (PWA enhancements) ──────────────────────────────────

  describe('GET /companion (PWA)', () => {
    it('should include manifest link tag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      expect(res.body).toContain('<link rel="manifest" href="/companion/manifest.webmanifest">');
    });

    it('should include theme-color meta tag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      expect(res.body).toContain('<meta name="theme-color" content="#1a1a2e">');
    });

    it('should include apple-mobile-web-app-capable meta tag', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      expect(res.body).toContain('<meta name="apple-mobile-web-app-capable" content="yes">');
    });

    it('should include service worker registration script', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/companion',
      });

      expect(res.body).toContain("navigator.serviceWorker.register('/companion/sw.js')");
    });
  });
});
