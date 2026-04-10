// ---------------------------------------------------------------------------
// SyncVault — Run Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer, makeJobPayload } from '../test-helpers.js';

describe('Run Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/runs ───────────────────────────────────────────────────

  describe('GET /api/runs', () => {
    it('should return empty array when no runs exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/runs',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[]; pagination: { limit: number; offset: number } }>();
      expect(body.data).toEqual([]);
      expect(body.pagination).toEqual({ limit: 20, offset: 0 });
    });

    it('should support pagination parameters', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/runs?limit=10&offset=5',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ pagination: { limit: number; offset: number } }>();
      expect(body.pagination).toEqual({ limit: 10, offset: 5 });
    });

    it('should return 400 for non-numeric limit', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/runs?limit=abc' });
      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('Invalid pagination');
    });

    it('should return 400 for negative offset', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/runs?limit=10&offset=-1' });
      expect(res.statusCode).toBe(400);
    });

    it('should clamp limit to 200 when an excessively large value is requested', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/runs?limit=10000000',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ pagination: { limit: number; offset: number } }>();
      expect(body.pagination.limit).toBe(200);
    });

    it('should return runs after triggering a job', async () => {
      // Create a job
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      // Trigger the job
      await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/run`,
      });

      // Wait a small amount for the run to be created
      await new Promise((resolve) => setTimeout(resolve, 50));

      const res = await app.inject({
        method: 'GET',
        url: '/api/runs',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[] }>();
      expect(body.data.length).toBeGreaterThanOrEqual(1);
    });
  });

  // ── GET /api/runs/:id ──────────────────────────────────────────────

  describe('GET /api/runs/:id', () => {
    it('should return 404 for non-existent run', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/runs/non-existent-id',
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Run not found');
    });

    it('should return a run with logs', async () => {
      // Create a job and trigger it
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      const runRes = await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/run`,
      });
      const { runId } = runRes.json<{ data: { runId: string } }>().data;

      // Wait a small amount for logs to be created
      await new Promise((resolve) => setTimeout(resolve, 50));

      const res = await app.inject({
        method: 'GET',
        url: `/api/runs/${runId}`,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { id: string; logs: unknown[] } }>();
      expect(body.data.id).toBe(runId);
      expect(body.data.logs).toBeDefined();
      expect(Array.isArray(body.data.logs)).toBe(true);
    });
  });

  // ── GET /api/jobs/:id/runs ─────────────────────────────────────────

  describe('GET /api/jobs/:id/runs', () => {
    it('should return 404 for non-existent job', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/jobs/non-existent-id/runs',
      });

      expect(res.statusCode).toBe(404);
    });

    it('should return 400 for invalid pagination on /jobs/:id/runs', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'GET',
        url: `/api/jobs/${job.id}/runs?limit=abc`,
      });
      expect(res.statusCode).toBe(400);
    });

    it('should return runs for a specific job', async () => {
      // Create a job
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      // Trigger a run
      await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/run`,
      });

      await new Promise((resolve) => setTimeout(resolve, 50));

      const res = await app.inject({
        method: 'GET',
        url: `/api/jobs/${job.id}/runs`,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { jobId: string }[] }>();
      expect(body.data.length).toBeGreaterThanOrEqual(1);
      expect(body.data[0].jobId).toBe(job.id);
    });
  });

  // ── GET /api/undo ──────────────────────────────────────────────────

  describe('GET /api/undo', () => {
    it('should return empty array when no undo items exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/undo',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[] }>();
      expect(body.data).toEqual([]);
    });
  });

  // ── POST /api/undo/:id/restore ─────────────────────────────────────

  describe('POST /api/undo/:id/restore', () => {
    it('should return 404 for non-existent undo item', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/undo/non-existent-id/restore',
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Undo item not found');
    });

    it('should return 410 when undo item has expired', async () => {
      // Need a real run for the FK constraint
      const jobRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = jobRes.json<{ data: { id: string } }>().data;
      const run = app.repos.runs.create({ jobId: job.id });

      const item = app.repos.undo.create({
        runId: run.id,
        originalPath: '/orig/file.txt',
        backupPath: '/backup/file.txt',
        action: 'overwrite',
        size: 100,
        expiresAt: Date.now() - 5000, // expired 5s ago
      });

      const res = await app.inject({
        method: 'POST',
        url: `/api/undo/${item.id}/restore`,
      });

      expect(res.statusCode).toBe(410);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('expired');
    });

    it('should restore and return 200 for a valid (non-expired) undo item', async () => {
      // Need a real run for the FK constraint
      const jobRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = jobRes.json<{ data: { id: string } }>().data;
      const run = app.repos.runs.create({ jobId: job.id });

      const item = app.repos.undo.create({
        runId: run.id,
        originalPath: '/orig/valid.txt',
        backupPath: '/backup/valid.txt',
        action: 'delete',
        size: 50,
        expiresAt: Date.now() + 60_000, // expires in 60s
      });

      const res = await app.inject({
        method: 'POST',
        url: `/api/undo/${item.id}/restore`,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { restored: boolean } }>();
      expect(body.data.restored).toBe(true);

      // Item should be deleted after restore
      expect(app.repos.undo.findById(item.id)).toBeNull();
    });
  });
});
