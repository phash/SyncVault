// ---------------------------------------------------------------------------
// SyncVault — Job Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer, makeJobPayload } from '../test-helpers.js';

describe('Job Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/jobs ───────────────────────────────────────────────────

  describe('GET /api/jobs', () => {
    it('should return empty array when no jobs exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/jobs',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[] }>();
      expect(body.data).toEqual([]);
    });

    it('should return all jobs', async () => {
      // Create two jobs first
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
        url: '/api/jobs',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: unknown[] }>();
      expect(body.data).toHaveLength(2);
    });
  });

  // ── POST /api/jobs ──────────────────────────────────────────────────

  describe('POST /api/jobs', () => {
    it('should create a job and return 201', async () => {
      const payload = makeJobPayload();
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload,
      });

      expect(res.statusCode).toBe(201);
      const body = res.json<{ data: { name: string; id: string; createdAt: number } }>();
      expect(body.data).toBeDefined();
      expect(body.data.name).toBe('Test Backup Job');
      expect(body.data.id).toBeDefined();
      expect(body.data.createdAt).toBeGreaterThan(0);
    });

    it('should return 400 for invalid data', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: { name: '' }, // Missing required fields
      });

      expect(res.statusCode).toBe(400);
    });
  });

  // ── GET /api/jobs/:id ───────────────────────────────────────────────

  describe('GET /api/jobs/:id', () => {
    it('should return a job by ID', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const created = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'GET',
        url: `/api/jobs/${created.id}`,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { id: string; name: string } }>();
      expect(body.data.id).toBe(created.id);
      expect(body.data.name).toBe('Test Backup Job');
    });

    it('should return 404 for non-existent job', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/jobs/non-existent-id',
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Job not found');
    });
  });

  // ── PUT /api/jobs/:id ───────────────────────────────────────────────

  describe('PUT /api/jobs/:id', () => {
    it('should update a job', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const created = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'PUT',
        url: `/api/jobs/${created.id}`,
        payload: { name: 'Updated Name', description: 'Updated desc' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { name: string; description: string } }>();
      expect(body.data.name).toBe('Updated Name');
      expect(body.data.description).toBe('Updated desc');
    });

    it('should return 404 for non-existent job', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/jobs/non-existent-id',
        payload: { name: 'Updated' },
      });

      expect(res.statusCode).toBe(404);
    });

    it('should return 400 when update body fails validation (empty name)', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const created = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'PUT',
        url: `/api/jobs/${created.id}`,
        payload: { name: '' }, // fails z.string().min(1).optional()
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Validation failed');
    });

    it('should re-schedule with new enabled=false (skips addJobToScheduler)', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const created = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'PUT',
        url: `/api/jobs/${created.id}`,
        payload: { enabled: false },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { enabled: boolean } }>();
      expect(body.data.enabled).toBe(false);
    });
  });

  // ── DELETE /api/jobs/:id ────────────────────────────────────────────

  describe('DELETE /api/jobs/:id', () => {
    it('should delete a job and return 204', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const created = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/jobs/${created.id}`,
      });

      expect(res.statusCode).toBe(204);

      // Verify it's gone
      const getRes = await app.inject({
        method: 'GET',
        url: `/api/jobs/${created.id}`,
      });
      expect(getRes.statusCode).toBe(404);
    });

    it('should return 404 for non-existent job', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/api/jobs/non-existent-id',
      });

      expect(res.statusCode).toBe(404);
    });
  });

  // ── POST /api/jobs/:id/run ──────────────────────────────────────────

  describe('POST /api/jobs/:id/run', () => {
    it('should trigger a job run and return 202 with runId', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const created = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'POST',
        url: `/api/jobs/${created.id}/run`,
      });

      expect(res.statusCode).toBe(202);
      const body = res.json<{ data: { runId: string } }>();
      expect(body.data.runId).toBeDefined();
    });

    it('should return 404 for non-existent job', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs/non-existent-id/run',
      });

      expect(res.statusCode).toBe(404);
    });

    it('should return 409 when the same job is already running', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const created = createRes.json<{ data: { id: string } }>().data;

      // Start the job directly via syncEngine (synchronous — adds to runningJobs immediately)
      app.syncEngine.runJob(created.id);

      // Now call the route while it's still "running"
      const res = await app.inject({
        method: 'POST',
        url: `/api/jobs/${created.id}/run`,
      });

      expect(res.statusCode).toBe(409);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('already running');
    });
  });

  // ── POST /api/jobs/:id/cancel ───────────────────────────────────────

  describe('POST /api/jobs/:id/cancel', () => {
    it('should return 409 when job is not running', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const created = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'POST',
        url: `/api/jobs/${created.id}/cancel`,
      });

      expect(res.statusCode).toBe(409);
      const body = res.json<{ error: string }>();
      expect(body.error).toContain('not running');
    });
  });
});

// ── Auth enforcement ─────────────────────────────────────────────────────────

describe('auth enforcement', () => {
  it('returns 401 on /api/jobs when auth is enabled and no token is sent', async () => {
    const { createServer } = await import('../server.js');
    const server = await createServer({ dbPath: ':memory:', enableAuth: true, logger: false });
    const response = await server.inject({ method: 'GET', url: '/api/jobs' });
    expect(response.statusCode).toBe(401);
    await server.close();
  });

  it('returns 200 on /api/jobs when a valid Bearer token is provided', async () => {
    const { createServer } = await import('../server.js');
    const server = await createServer({ dbPath: ':memory:', enableAuth: true, logger: false });
    const token = server.repos.settings.get('auth_token');
    expect(token).toBeTruthy();
    const response = await server.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: { Authorization: `Bearer ${token ?? ''}` },
    });
    expect(response.statusCode).toBe(200);
    await server.close();
  });
});
