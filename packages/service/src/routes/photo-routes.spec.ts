// ---------------------------------------------------------------------------
// SyncVault — Photo Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import photoRoutes from './photo-routes.js';
import type { Repositories } from '../server.js';

// ---------------------------------------------------------------------------
// Mock PhotoOrganizer + path-policy helpers from @syncvault/core
// ---------------------------------------------------------------------------
// FS2 (audit v0.4.2) added `resolveAllowedRootsForSync` + `resolveSafePath`
// imports — the mock has to export them too, otherwise the route throws on
// `undefined is not a function`. Defaults to "all paths allowed" so the
// pre-existing /plan tests keep working unchanged; the /execute tests
// override with stricter behaviour when they assert on policy violations.
// ---------------------------------------------------------------------------

const mockOrganize = vi.fn();
const mockResolveSafePath = vi.fn();
const mockResolveAllowedRootsForSync = vi.fn((_stored: string | null | undefined): string[] => [
  '/',
  'C:\\',
]);

vi.mock('@syncvault/core', async (importOriginal) => ({
  // The rest of core as it is (error classes for the share lease, WP10 10d).
  ...(await importOriginal<typeof import('@syncvault/core')>()),
  // Review 2026-11-12 #1: the copy opens its source through the real helper.
  openPlainFile: (await importOriginal<typeof import('@syncvault/core')>()).openPlainFile,
  PhotoOrganizer: vi.fn(function (this: { organize: typeof mockOrganize }) {
    this.organize = mockOrganize;
  }),
  resolveSafePath: (...args: unknown[]) => mockResolveSafePath(...args),
  resolveAllowedRootsForSync: (stored: string | null | undefined) =>
    mockResolveAllowedRootsForSync(stored),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function buildApp() {
  const app = Fastify({ logger: false });
  // Minimal decorate: photo-routes reads `app.repos.settings.get(...)` for
  // the allowlist key. The mock above ignores the value, but Fastify still
  // needs the decorator to exist at registration time.
  // Partial stub: photo-routes only ever touches `repos.settings.get`, so the
  // other repositories are deliberately absent.
  app.decorate('repos', {
    settings: { get: () => null },
  } as unknown as Repositories);
  // WP10 10d: no folder here lies on a registered share.
  app.decorate('networkShareConnector', {
    supported: false,
    needsConnect: () => false,
    acquireForPaths: () => Promise.reject(new Error('not used')),
    acquireCredentials: () => Promise.reject(new Error('not used')),
  });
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
    // The route uses resolveSafePath's RETURN value (the canonical path) for
    // everything downstream, so the default double echoes its input.
    mockResolveSafePath.mockImplementation((p: string) => p);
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
        payload: {
          sourceDir: 'C:\\photos',
          pattern: '{year}/{month}/{filename}',
          destDir: 'D:\\sorted',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: typeof plan }>();
      expect(body.data).toEqual(plan);
      expect(mockOrganize).toHaveBeenCalledWith(
        'C:\\photos',
        '{year}/{month}/{filename}',
        'D:\\sorted',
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

    // Review 2026-11-12 #73: without a destination the plan held relative
    // targets that /execute resolved against the process's working folder.
    it('should return 400 when destDir is missing or blank', async () => {
      const app = await buildApp();
      for (const destDir of [undefined, '', '   ']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/photo-sync/plan',
          payload: { sourceDir: 'C:\\photos', pattern: '{year}/{filename}', destDir },
        });
        expect(res.statusCode).toBe(400);
      }
      expect(mockOrganize).not.toHaveBeenCalled();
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
        payload: {
          sourceDir: 'C:\\photos',
          pattern: '{year}/{month}/{filename}',
          destDir: 'D:\\sorted',
        },
      });

      expect(res.statusCode).toBe(500);
      const body = res.json<{ error: string }>();
      // SEC (v0.4.2 audit): the raw error ('Permission denied') embeds the
      // scanned path, so it must NOT be echoed — only a generic message.
      expect(body.error).toBe('Photo scan failed');
      expect(body.error).not.toContain('Permission denied');
    });

    it('should handle empty organize plan (no photos)', async () => {
      const emptyPlan = { moves: [], duplicates: [], noExif: [] };
      mockOrganize.mockResolvedValueOnce(emptyPlan);

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: 'C:\\empty', pattern: '{year}/{filename}', destDir: 'D:\\sorted' },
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

    // SVC-20 / A-1: the organizer must scan the CANONICAL directories the
    // policy approved, not the raw client strings it was asked about.
    it('hands the canonical, policy-approved paths to the organizer', async () => {
      mockOrganize.mockResolvedValueOnce({ moves: [], duplicates: [], noExif: [] });
      mockResolveSafePath.mockImplementation((p: string) => `/canonical${p}`);

      const app = await buildApp();
      await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: '/photos', pattern: '{year}/{filename}', destDir: '/sorted' },
      });

      expect(mockOrganize).toHaveBeenCalledWith(
        '/canonical/photos',
        '{year}/{filename}',
        '/canonical/sorted',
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
        payload: {
          sourceDir: 'C:\\photos',
          pattern: '{year}/{month}/{filename}',
          destDir: 'D:\\sorted',
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: typeof plan }>();
      expect(body.data.duplicates).toHaveLength(1);
      expect(body.data.noExif).toHaveLength(1);
    });

    it('returns 403 when sourceDir is outside the path allowlist', async () => {
      mockResolveSafePath.mockImplementationOnce(() => {
        throw new Error('Path not allowed: /etc/passwd');
      });

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: '/etc/passwd', pattern: '{year}/{filename}', destDir: 'D:\\sorted' },
      });

      expect(res.statusCode).toBe(403);
      expect(mockOrganize).not.toHaveBeenCalled();
    });
  });

  // ── POST /api/photo-sync/execute ──────────────────────────────────────────
  // FS2 (audit v0.4.2): apply the OrganizePlan on disk. Tests use real tmp
  // files to exercise the copy + mkdir + overwrite behaviour end-to-end.

  describe('POST /api/photo-sync/execute', () => {
    it('returns 400 when moves[] is empty', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: { moves: [] },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 when moves exceeds 10000 entries', async () => {
      const app = await buildApp();
      const moves = Array.from({ length: 10_001 }, (_, i) => ({
        from: `/src/${i}.jpg`,
        to: `/dest/${i}.jpg`,
      }));
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: { moves },
      });
      expect(res.statusCode).toBe(400);
    });

    it('refuses a relative path with 400 PATH_RELATIVE and writes nothing (#73)', async () => {
      const { existsSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { tmpdir } = await import('node:os');
      const app = await buildApp();
      for (const move of [
        { from: join(tmpdir(), 'a.jpg'), to: 'sv-photo-rel-2024/05/IMG.jpg' },
        { from: 'IMG.jpg', to: join(tmpdir(), 'b.jpg') },
      ]) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/photo-sync/execute',
          payload: { moves: [move] },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ code: 'PATH_RELATIVE' });
      }
      expect(mockResolveSafePath).not.toHaveBeenCalled();
      expect(existsSync(join(process.cwd(), 'sv-photo-rel-2024'))).toBe(false);
    });

    // Review 2026-11-12 #3: the app sends a large plan in parts of up to
    // 1000 moves / 512 KiB. Fastify's default 1 MiB body limit refused a part
    // with long paths, and 10 requests a minute cut a 12-part plan off.
    it('accepts a part of 1000 moves with long paths (body over 1 MiB)', async () => {
      const { mkdtemp, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const root = await mkdtemp(join(tmpdir(), 'sv-photo-big-'));
      try {
        const deep = ['a', 'b', 'c'].map((ch) => ch.repeat(200));
        const moves = Array.from({ length: 1000 }, (_, i) => ({
          from: join(root, 'src', ...deep, `${i}.jpg`),
          to: join(root, 'dest', ...deep, `${i}.jpg`),
        }));
        const payload = JSON.stringify({ moves });
        expect(payload.length).toBeGreaterThan(1024 * 1024);

        const app = await buildApp();
        const res = await app.inject({
          method: 'POST',
          url: '/api/photo-sync/execute',
          headers: { 'content-type': 'application/json' },
          payload,
        });

        expect(res.statusCode).toBe(200);
        // The sources do not exist: every move is a per-file failure.
        expect(res.json<{ data: { total: number; failed: number } }>().data).toMatchObject({
          total: 1000,
          failed: 1000,
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('lets a plan of many parts through the rate limit', async () => {
      const { default: rateLimit } = await import('@fastify/rate-limit');
      const app = Fastify({ logger: false });
      app.decorate('repos', { settings: { get: () => null } } as unknown as Repositories);
      await app.register(rateLimit, { global: true, max: 100, timeWindow: 60_000 });
      await app.register(photoRoutes, { prefix: '/api' });
      await app.ready();

      const statuses: number[] = [];
      for (let i = 0; i < 30; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/photo-sync/execute',
          payload: { moves: [] },
        });
        statuses.push(res.statusCode);
      }
      expect(statuses).not.toContain(429);
    });

    it('rejects with 403 when any move path fails the allowlist', async () => {
      mockResolveSafePath
        .mockImplementationOnce(() => 'ok') // from allowed
        .mockImplementationOnce(() => {
          throw new Error('Path not allowed');
        }); // to rejected

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: {
          moves: [{ from: '/tmp/a.jpg', to: '/etc/a.jpg' }],
        },
      });
      expect(res.statusCode).toBe(403);
      // SVC-20: neither the policy message nor the attempted paths go back.
      expect(res.json()).toEqual({ error: 'Path not allowed', code: 'PATH_POLICY' });
    });

    it('copies files to their destination with parent directory creation', async () => {
      const { mkdtemp, writeFile, readFile, access } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const root = await mkdtemp(join(tmpdir(), 'sv-photo-exec-'));
      const src = join(root, 'source', 'img.jpg');
      const dest = join(root, 'sorted', '2024', '03', 'img.jpg');
      await writeFile(src.replace('img.jpg', '.gitkeep'), '').catch(() => {});
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(root, 'source'), { recursive: true });
      await writeFile(src, 'image-bytes');

      // A-1 (audit v0.4.2 re-review): route now uses the CANONICAL return
      // value of resolveSafePath for downstream fs ops, so the mock must
      // echo the input path rather than a sentinel.
      mockResolveSafePath.mockImplementation((p: string) => p);

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: {
          moves: [{ from: src, to: dest }],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: { total: number; copied: number; skipped: number; failed: number };
      }>();
      expect(body.data.total).toBe(1);
      expect(body.data.copied).toBe(1);
      expect(body.data.failed).toBe(0);

      await expect(access(dest)).resolves.not.toThrow();
      expect((await readFile(dest)).toString()).toBe('image-bytes');

      const { rm } = await import('node:fs/promises');
      await rm(root, { recursive: true, force: true });
    });

    // L-3 (review 2026-10-04): the post-mkdir re-validation computed the
    // destination as it resolves NOW and then threw the answer away — the copy
    // still went to the pre-flight path. Like run-routes' undo restore, the
    // copy must target the re-validated canonical path.
    it('copies to the destination as re-validated AFTER mkdir (L-3)', async () => {
      const { mkdtemp, writeFile, readFile, rm, access } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const root = await mkdtemp(join(tmpdir(), 'sv-photo-reval-'));
      const src = join(root, 'src.jpg');
      const dest = join(root, 'dest.jpg');
      const canonicalNow = join(root, 'canonical-now.jpg');
      await writeFile(src, 'bytes');
      let calls = 0;
      mockResolveSafePath.mockImplementation((p: string) => {
        calls++;
        // 1: from, 2: to (pre-flight), 3: to after mkdir → resolves elsewhere now.
        return calls === 3 ? canonicalNow : p;
      });

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: { moves: [{ from: src, to: dest }] },
      });

      expect(res.statusCode).toBe(200);
      expect((await readFile(canonicalNow)).toString()).toBe('bytes');
      await expect(access(dest)).rejects.toThrow();
      await rm(root, { recursive: true, force: true });
    });

    it('skips the move when destination exists and overwrite is false (default)', async () => {
      const { mkdtemp, writeFile, mkdir, readFile, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const root = await mkdtemp(join(tmpdir(), 'sv-photo-skip-'));
      const src = join(root, 'src.jpg');
      const dest = join(root, 'dest.jpg');
      await mkdir(root, { recursive: true });
      await writeFile(src, 'NEW content');
      await writeFile(dest, 'EXISTING content');

      // A-1 (audit v0.4.2 re-review): route now uses the CANONICAL return
      // value of resolveSafePath for downstream fs ops, so the mock must
      // echo the input path rather than a sentinel.
      mockResolveSafePath.mockImplementation((p: string) => p);

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: { moves: [{ from: src, to: dest }] },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: { total: number; copied: number; skipped: number; failed: number };
      }>();
      expect(body.data.skipped).toBe(1);
      expect(body.data.copied).toBe(0);
      expect((await readFile(dest)).toString()).toBe('EXISTING content');

      await rm(root, { recursive: true, force: true });
    });

    // SVC-20 (review 2026-10-03): the exists-check and the copy were two
    // steps, so a file created between them was overwritten even with
    // overwrite=false. The refusal has to be the placement itself — since
    // review 2026-11-12 #1 an exclusive link of the verified temp file (or a
    // COPYFILE_EXCL copy where the volume has no hard links).
    it('makes the no-overwrite refusal atomic (COPYFILE_EXCL)', async () => {
      const fsMod = await import('node:fs');
      const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const root = await mkdtemp(join(tmpdir(), 'sv-photo-excl-'));
      const src = join(root, 'src.jpg');
      const dest = join(root, 'dest.jpg');
      await writeFile(src, 'NEW');
      mockResolveSafePath.mockImplementation((p: string) => p);
      const copySpy = vi.spyOn(fsMod.promises, 'copyFile');
      const linkSpy = vi.spyOn(fsMod.promises, 'link');

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: { moves: [{ from: src, to: dest }] },
      });

      expect(res.statusCode).toBe(200);
      expect(linkSpy).toHaveBeenCalledWith(expect.any(String), dest);
      for (const call of copySpy.mock.calls) {
        expect(call[2]).toBe(fsMod.constants.COPYFILE_EXCL);
      }
      copySpy.mockRestore();
      linkSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    });

    // Review 2026-11-12 #148: the planner already picks free names for
    // targets that exist at scan time, so overwrite could only ever destroy a
    // file that appeared after the scan — without an undo copy. Refused.
    it('refuses overwrite=true and leaves an existing destination as it is', async () => {
      const { mkdtemp, writeFile, mkdir, readFile, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const root = await mkdtemp(join(tmpdir(), 'sv-photo-over-'));
      const src = join(root, 'src.jpg');
      const dest = join(root, 'dest.jpg');
      await mkdir(root, { recursive: true });
      await writeFile(src, 'NEW content');
      await writeFile(dest, 'OLD content');

      // A-1 (audit v0.4.2 re-review): route now uses the CANONICAL return
      // value of resolveSafePath for downstream fs ops, so the mock must
      // echo the input path rather than a sentinel.
      mockResolveSafePath.mockImplementation((p: string) => p);

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: { moves: [{ from: src, to: dest }], overwrite: true },
      });

      expect(res.statusCode).toBe(400);
      expect((await readFile(dest)).toString()).toBe('OLD content');

      await rm(root, { recursive: true, force: true });
    });

    it('records per-file failures without aborting the remaining moves', async () => {
      const { mkdtemp, writeFile, mkdir, rm } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const root = await mkdtemp(join(tmpdir(), 'sv-photo-partial-'));
      const good = join(root, 'good.jpg');
      const goodDest = join(root, 'sorted', 'good.jpg');
      const bad = join(root, 'does-not-exist.jpg');
      const badDest = join(root, 'sorted', 'bad.jpg');
      await mkdir(root, { recursive: true });
      await writeFile(good, 'ok');
      // deliberately do NOT create `bad`

      // A-1 (audit v0.4.2 re-review): route now uses the CANONICAL return
      // value of resolveSafePath for downstream fs ops, so the mock must
      // echo the input path rather than a sentinel.
      mockResolveSafePath.mockImplementation((p: string) => p);

      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: {
          moves: [
            { from: good, to: goodDest },
            { from: bad, to: badDest },
          ],
        },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: {
          total: number;
          copied: number;
          failed: number;
          results: Array<{ ok: boolean; error?: string }>;
        };
      }>();
      expect(body.data.total).toBe(2);
      expect(body.data.copied).toBe(1);
      expect(body.data.failed).toBe(1);
      expect(body.data.results[1]?.ok).toBe(false);

      await rm(root, { recursive: true, force: true });
    });
  });
});
