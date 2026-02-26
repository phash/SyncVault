// ---------------------------------------------------------------------------
// SyncVault — Mobile Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import { clearMobileNotifications, addMobileNotification } from './mobile-routes.js';

describe('Mobile Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
    clearMobileNotifications();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/mobile/status ────────────────────────────────────────────

  describe('GET /api/mobile/status', () => {
    it('should return service status', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/mobile/status',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Record<string, unknown> }>();
      expect(body.data.status).toBe('ok');
      expect(body.data.version).toBe('0.1.0');
      expect(body.data.uptime).toBeGreaterThanOrEqual(0);
      expect(body.data.activeJobs).toBe(0);
      expect(body.data.totalJobs).toBe(0);
      expect(body.data.runningJobIds).toEqual([]);
    });

    it('should reflect total jobs count', async () => {
      // Create two jobs
      await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({ name: 'Job 1' }),
      });
      await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({ name: 'Job 2' }),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/mobile/status',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { totalJobs: number } }>();
      expect(body.data.totalJobs).toBe(2);
    });
  });

  // ── GET /api/mobile/jobs ──────────────────────────────────────────────

  describe('GET /api/mobile/jobs', () => {
    it('should return empty array when no jobs exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/mobile/jobs',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[] }>();
      expect(body.data).toEqual([]);
    });

    it('should return simplified job summaries', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({ name: 'Test Mobile Job' }),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/mobile/jobs',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Array<{ id: string; name: string; type: string; lastRun: number | null; nextRun: number | null }> }>();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]!.name).toBe('Test Mobile Job');
      expect(body.data[0]!.type).toBeDefined();
      expect(body.data[0]!.lastRun).toBeNull(); // No runs yet
      expect(body.data[0]!.nextRun).toBeNull();
    });

    it('should include lastRun timestamp when a job has runs', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({ name: 'Job With Run' }),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      // Trigger a run
      await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/run`,
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/mobile/jobs',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Array<{ lastRun: number | null }> }>();
      expect(body.data[0]!.lastRun).toBeGreaterThan(0);
    });
  });

  // ── POST /api/mobile/jobs/:id/run ─────────────────────────────────────

  describe('POST /api/mobile/jobs/:id/run', () => {
    it('should trigger a job and return 202 with runId', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'POST',
        url: `/api/mobile/jobs/${job.id}/run`,
      });

      expect(res.statusCode).toBe(202);
      const body = res.json<{ data: { runId: string } }>();
      expect(body.data.runId).toBeDefined();
    });

    it('should return 404 for non-existent job', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/mobile/jobs/nonexistent/run',
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Job not found');
    });
  });

  // ── GET /api/mobile/notifications ─────────────────────────────────────

  describe('GET /api/mobile/notifications', () => {
    it('should return empty array when no notifications exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/mobile/notifications',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[]; count: number }>();
      expect(body.data).toEqual([]);
      expect(body.count).toBe(0);
    });

    it('should return recent notifications', async () => {
      addMobileNotification({
        id: 'notif-1',
        type: 'job:started',
        jobId: 'job-1',
        runId: 'run-1',
        message: 'Job started',
        timestamp: Date.now(),
      });

      addMobileNotification({
        id: 'notif-2',
        type: 'job:finished',
        jobId: 'job-1',
        runId: 'run-1',
        message: 'Job finished',
        timestamp: Date.now(),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/mobile/notifications',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Array<{ id: string; type: string }>; count: number }>();
      expect(body.data).toHaveLength(2);
      expect(body.count).toBe(2);
      expect(body.data[0]!.type).toBe('job:started');
      expect(body.data[1]!.type).toBe('job:finished');
    });

    it('should filter out notifications older than 24h', async () => {
      const twentyFiveHoursAgo = Date.now() - (25 * 60 * 60 * 1000);

      addMobileNotification({
        id: 'notif-old',
        type: 'job:started',
        jobId: 'job-1',
        runId: 'run-1',
        message: 'Old notification',
        timestamp: twentyFiveHoursAgo,
      });

      addMobileNotification({
        id: 'notif-new',
        type: 'job:finished',
        jobId: 'job-1',
        runId: 'run-1',
        message: 'Recent notification',
        timestamp: Date.now(),
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/mobile/notifications',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: Array<{ id: string }>; count: number }>();
      expect(body.count).toBe(1);
      expect(body.data[0]!.id).toBe('notif-new');
    });
  });
});
