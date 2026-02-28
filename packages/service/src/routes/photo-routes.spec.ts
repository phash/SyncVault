// ---------------------------------------------------------------------------
// SyncVault — Photo Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import photoRoutes from './photo-routes.js';

// ---------------------------------------------------------------------------
// Mock PhotoOrganizer from @syncvault/core
// ---------------------------------------------------------------------------

const mockOrganize = vi.fn();

vi.mock('@syncvault/core', () => ({
  PhotoOrganizer: vi.fn(function (this: { organize: typeof mockOrganize }) {
    this.organize = mockOrganize;
  }),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function buildApp() {
  const app = Fastify({ logger: false });
  await app.register(photoRoutes, { prefix: '/api' });
  await app.ready();
  return app;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('photo-routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── POST /api/photo-sync/plan ─────────────────────────────────────────────

  describe('POST /api/photo-sync/plan', () => {
    it('should return 200 with an organize plan', async () => {
      const plan = {
        moves: [{ from: 'C:\\\\photos\\\\img.jpg', to: 'C:\\\\sorted\\\\2024\\\\01\\\\img.jpg' }],
        duplicates: [],
        noExif: [],
      };
      mockOrganize.mockResolvedValueOnce(plan);

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: 'C:\\photos', pattern: '{year}/{month}/{filename}' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: typeof plan }>();
      expect(body.data).toEqual(plan);
      expect(mockOrganize).toHaveBeenCalledWith(
        'C:\\photos',
        '{year}/{month}/{filename}',
        undefined,
      );
    });

    it('should return 400 when sourceDir is missing', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { pattern: '{year}/{month}/{filename}' },
      });

      expect(res.statusCode).toBe(400);
    });

    it('should return 400 when pattern is missing', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: 'C:\\photos' },
      });

      expect(res.statusCode).toBe(400);
    });

    it('should return 500 when PhotoOrganizer throws', async () => {
      mockOrganize.mockRejectedValueOnce(new Error('Permission denied'));

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: 'C:\\photos', pattern: '{year}/{month}/{filename}' },
      });

      expect(res.statusCode).toBe(500);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('Permission denied');
    });

    it('should handle empty organize plan (no photos)', async () => {
      const emptyPlan = { moves: [], duplicates: [], noExif: [] };
      mockOrganize.mockResolvedValueOnce(emptyPlan);

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: 'C:\\empty', pattern: '{year}/{filename}' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: typeof emptyPlan }>();
      expect(body.data.moves).toHaveLength(0);
      expect(body.data.duplicates).toHaveLength(0);
      expect(body.data.noExif).toHaveLength(0);
    });

    it('should pass destDir to organizer when provided', async () => {
      mockOrganize.mockResolvedValueOnce({ moves: [], duplicates: [], noExif: [] });

      const app = await buildApp();
      await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: {
          sourceDir: 'C:\\photos',
          pattern: '{year}/{month}/{filename}',
          destDir: 'D:\\sorted',
        },
      });

      expect(mockOrganize).toHaveBeenCalledWith(
        'C:\\photos',
        '{year}/{month}/{filename}',
        'D:\\sorted',
      );
    });

    it('should handle plan with duplicates and noExif entries', async () => {
      const plan = {
        moves: [],
        duplicates: [{ file: 'C:\\photos\\img2.jpg', existingFile: 'C:\\photos\\img1.jpg' }],
        noExif: ['C:\\photos\\screenshot.jpg'],
      };
      mockOrganize.mockResolvedValueOnce(plan);

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: 'C:\\photos', pattern: '{year}/{month}/{filename}' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: typeof plan }>();
      expect(body.data.duplicates).toHaveLength(1);
      expect(body.data.noExif).toHaveLength(1);
    });
  });
});
