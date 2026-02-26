// ---------------------------------------------------------------------------
// SyncVault — Verification Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RunStatus } from '@syncvault/core';
import type { VerificationReport } from '@syncvault/core';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import { clearVerificationReports, storeVerificationReport } from './verification-routes.js';

describe('Verification Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
    clearVerificationReports();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── POST /api/jobs/:id/verify ──────────────────────────────────────────

  describe('POST /api/jobs/:id/verify', () => {
    it('should return 404 for non-existent job', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs/nonexistent/verify',
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Job not found');
    });

    it('should return 404 when job has no successful runs', async () => {
      // Create a job
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      const res = await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/verify`,
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('No successful run found for this job');
    });
  });

  // ── GET /api/runs/:id/verification ─────────────────────────────────────

  describe('GET /api/runs/:id/verification', () => {
    it('should return 404 for non-existent run', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/runs/nonexistent/verification',
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('Run not found');
    });

    it('should return 404 when no verification report exists for the run', async () => {
      // Create a job and trigger a run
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

      const res = await app.inject({
        method: 'GET',
        url: `/api/runs/${runId}/verification`,
      });

      expect(res.statusCode).toBe(404);
      const body = res.json<{ error: string }>();
      expect(body.error).toBe('No verification report found for this run');
    });

    it('should return stored verification report', async () => {
      // Create a job and trigger a run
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

      // Store a mock verification report
      const mockReport: VerificationReport = {
        runId,
        totalFiles: 5,
        verified: 4,
        mismatched: 1,
        missing: 0,
        errors: 0,
        duration: 123,
        files: [
          { path: 'a.txt', status: 'match', sourceHash: 'abc', destHash: 'abc' },
          { path: 'b.txt', status: 'match', sourceHash: 'def', destHash: 'def' },
          { path: 'c.txt', status: 'match', sourceHash: 'ghi', destHash: 'ghi' },
          { path: 'd.txt', status: 'match', sourceHash: 'jkl', destHash: 'jkl' },
          { path: 'e.txt', status: 'mismatch', sourceHash: 'mno', destHash: 'pqr' },
        ],
      };
      storeVerificationReport(runId, mockReport);

      const res = await app.inject({
        method: 'GET',
        url: `/api/runs/${runId}/verification`,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: VerificationReport }>();
      expect(body.data.runId).toBe(runId);
      expect(body.data.totalFiles).toBe(5);
      expect(body.data.verified).toBe(4);
      expect(body.data.mismatched).toBe(1);
      expect(body.data.files).toHaveLength(5);
    });
  });
});
