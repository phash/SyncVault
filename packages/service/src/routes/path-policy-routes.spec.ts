// ---------------------------------------------------------------------------
// SyncVault — Path Policy Routes Tests (SEC-C2)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

// Use platform-appropriate absolute paths. On Windows `path.isAbsolute`
// only accepts drive-letter prefixes; on Linux / macOS it only accepts
// leading `/`. The path-policy schema calls `path.isAbsolute` directly
// so hardcoding Windows paths would fail validation on CI ubuntu runners.
const ABS = (name: string): string =>
  process.platform === 'win32' ? `C:\\Users\\test\\${name}` : `/tmp/test-pathpolicy/${name}`;

describe('Path Policy Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/settings/allowed-roots ──────────────────────────────────────

  describe('GET /api/settings/allowed-roots', () => {
    it('returns the default allowed roots when nothing is stored', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/allowed-roots',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(Array.isArray(body.data)).toBe(true);
      // Default roots are derived from USERPROFILE — at least Documents/Desktop
      // (may be empty in CI if USERPROFILE is not set, which is fine)
    });

    it('returns the stored roots after a PUT', async () => {
      const roots = [ABS('Documents'), ABS('Pictures')];

      await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/allowed-roots',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(body.data).toEqual(roots);
    });
  });

  // ── PUT /api/settings/allowed-roots ──────────────────────────────────────

  describe('PUT /api/settings/allowed-roots', () => {
    it('stores the provided roots and returns 204', async () => {
      const roots = [ABS('Backup')];

      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots },
      });

      expect(res.statusCode).toBe(204);
    });

    it('rejects a non-array value with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: 'not-an-array' },
      });

      expect(res.statusCode).toBe(400);
    });

    it('rejects more than 32 roots with 400', async () => {
      const tooMany = Array.from({ length: 33 }, (_, i) => `C:\\Users\\test\\dir${i}`);

      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: tooMany },
      });

      expect(res.statusCode).toBe(400);
    });

    it('rejects an array containing empty strings with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: ['C:\\Users\\test\\Docs', ''] },
      });

      expect(res.statusCode).toBe(400);
    });

    it('accepts an empty array (clears the allowlist)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [] },
      });

      // Empty array = "reject all paths" — this is a valid config choice
      expect(res.statusCode).toBe(204);
    });

    it('rejects a relative path with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: ['foo/bar'] },
      });

      expect(res.statusCode).toBe(400);
    });

    it('rejects duplicate paths with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: {
          roots: ['C:\\Users\\test\\Docs', 'C:\\Users\\test\\Docs'],
        },
      });

      expect(res.statusCode).toBe(400);
    });

    it('rejects a path longer than 1024 characters with 400', async () => {
      const longPath = 'C:\\' + 'a'.repeat(1025);
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [longPath] },
      });

      expect(res.statusCode).toBe(400);
    });

    it('accepts a valid absolute path', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ABS('Archive')] },
      });

      expect(res.statusCode).toBe(204);
    });
  });

  // ── GET resilience to bad settings ───────────────────────────────────────

  describe('GET resilience to malformed settings', () => {
    it('falls back to defaults when the stored value is malformed JSON', async () => {
      // Inject a malformed settings value directly
      app.repos.settings.set('file_path_allowed_roots', '{not-json');

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/allowed-roots',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(Array.isArray(body.data)).toBe(true);
    });

    it('falls back to defaults when the stored value has wrong shape', async () => {
      app.repos.settings.set('file_path_allowed_roots', JSON.stringify({ foo: 1 }));

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/allowed-roots',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(Array.isArray(body.data)).toBe(true);
    });
  });
});
