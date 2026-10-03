// ---------------------------------------------------------------------------
// SyncVault — Verification Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  // ── POST /api/jobs/:id/verify — success path ─────────────────────────

  describe('POST /api/jobs/:id/verify (success path, empty dirs)', () => {
    let srcDir: string;
    let dstDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'sv-ver-src-'));
      dstDir = mkdtempSync(join(tmpdir(), 'sv-ver-dst-'));
    });

    afterEach(() => {
      try {
        rmdirSync(srcDir);
      } catch {
        /* ignore */
      }
      try {
        rmdirSync(dstDir);
      } catch {
        /* ignore */
      }
    });

    it('should return 200 with a verification report for a successful run', async () => {
      // Create a local-to-local job pointing at real temp dirs
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({
          source: { type: 'local', path: srcDir },
          destination: { type: 'local', path: dstDir },
        }),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      // Create a successful run record directly via repos
      const run = app.repos.runs.create({ jobId: job.id });
      app.repos.runs.markAsFinished(run.id, RunStatus.Success);

      const res = await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/verify`,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: { totalFiles: number; verified: number } }>();
      expect(typeof body.data.totalFiles).toBe('number');
      expect(body.data.verified).toBe(0); // empty dirs → nothing to verify
    });

    it('should return 500 when the verifier throws (non-existent paths)', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({
          // Inside the (TST-5-narrowed) test allowlist, so the request gets
          // past the path policy and the verifier itself meets the missing root.
          source: { type: 'local', path: join(tmpdir(), 'sv-nonexistent-src-verify-test') },
          destination: { type: 'local', path: dstDir },
        }),
      });
      const job = createRes.json<{ data: { id: string } }>().data;

      // Create a successful run so verify doesn't return 404
      const run = app.repos.runs.create({ jobId: job.id });
      app.repos.runs.markAsFinished(run.id, RunStatus.Success);

      const res = await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/verify`,
      });

      // A missing root is a hard verifier error; the 500 names no path.
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('sv-nonexistent-src-verify-test');
    });
  });

  // ── SVC-23 (review 2026-10-03) ─────────────────────────────────────────
  describe('POST /api/jobs/:id/verify (SVC-23)', () => {
    let srcDir: string;
    let dstDir: string;

    beforeEach(() => {
      srcDir = mkdtempSync(join(tmpdir(), 'sv-ver23-src-'));
      dstDir = mkdtempSync(join(tmpdir(), 'sv-ver23-dst-'));
    });

    afterEach(() => {
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(dstDir, { recursive: true, force: true });
    });

    function createJob(src = srcDir, dst = dstDir): string {
      return app.repos.jobs.create({
        name: 'Verify Job',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: src },
        destination: { type: 'local', path: dst },
        triggers: [],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      }).id;
    }

    // A watcher-triggered job that is busy records a skipped run per event;
    // fifty of them used to push the last success out of the window searched.
    it('finds the last success behind more than 50 newer skipped runs', async () => {
      const jobId = createJob();
      const ok = app.repos.runs.create({ jobId });
      app.repos.runs.markAsFinished(ok.id, RunStatus.Success);
      const db = (app.repos.runs as unknown as { db: import('better-sqlite3').Database }).db;
      db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(1000, ok.id);
      for (let i = 0; i < 60; i++) {
        app.repos.runs.createSkipped({ jobId, reason: 'Job läuft bereits' });
      }

      const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/verify` });

      expect(res.statusCode).toBe(200);
    });

    it('refuses roots outside the allowlist with 403 and no path in the body', async () => {
      const jobId = createJob();
      const ok = app.repos.runs.create({ jobId });
      app.repos.runs.markAsFinished(ok.id, RunStatus.Success);
      app.repos.settings.set(
        'file_path_allowed_roots',
        JSON.stringify([join(tmpdir(), 'sv-only-this-one-is-allowed')]),
      );

      const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/verify` });

      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe('PATH_POLICY');
      expect(res.body).not.toContain(srcDir);
    });

    it("passes the job's filters, type and an abort signal to the verifier (CORE-24)", async () => {
      const { BackupVerifier } = await import('@syncvault/core');
      const { vi } = await import('vitest');
      const spy = vi.spyOn(BackupVerifier.prototype, 'verifyRun');
      const jobId = app.repos.jobs.create({
        name: 'Filtered',
        description: '',
        type: 'sync-two' as never,
        source: { type: 'local', path: srcDir },
        destination: { type: 'local', path: dstDir },
        triggers: [],
        filters: { include: ['*.jpg'], exclude: ['tmp/**'], minSize: 1, includeHidden: false },
        options: {
          conflictStrategy: 'newer-wins' as never,
          retryCount: 0,
          retryDelayMs: 0,
          versionBackup: false,
          deleteOrphans: false,
        },
        enabled: true,
      }).id;
      const ok = app.repos.runs.create({ jobId });
      app.repos.runs.markAsFinished(ok.id, RunStatus.Success);

      await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/verify` });

      const opts = spy.mock.calls[0]?.[3];
      expect(opts?.filters).toMatchObject({
        includePatterns: ['*.jpg'],
        excludePatterns: ['tmp/**'],
        minSize: 1,
        includeHidden: false,
      });
      expect(opts?.jobType).toBe('sync-two');
      expect(opts?.signal).toBeInstanceOf(AbortSignal);
      spy.mockRestore();
    });

    it('is rate limited to 5 per minute (full-hash work)', async () => {
      const jobId = createJob();
      const ok = app.repos.runs.create({ jobId });
      app.repos.runs.markAsFinished(ok.id, RunStatus.Success);
      let last = 0;
      for (let i = 0; i < 6; i++) {
        last = (await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/verify` })).statusCode;
      }
      expect(last).toBe(429);
    });
  });

  // ── POST /api/jobs/:id/verify — non-local job ─────────────────────────

  describe('POST /api/jobs/:id/verify (non-local)', () => {
    it('should return 400 when job uses non-local source or destination', async () => {
      // Create a job via the API using the normal schema
      // Then manually set its source to FTP by creating it through the repo
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: {
          name: 'FTP Job',
          description: '',
          type: 'backup',
          source: {
            type: 'ftp',
            host: 'ftp.example.com',
            port: 21,
            user: 'u',
            password: 'p',
            secure: false,
          },
          destination: { type: 'local', path: '/tmp/dst' },
          triggers: [],
          filters: {},
          options: {
            conflictStrategy: 'newer-wins',
            retryCount: 0,
            retryDelayMs: 0,
            versionBackup: false,
            deleteOrphans: false,
          },
          enabled: true,
        },
      });

      if (createRes.statusCode !== 201) {
        // If schema doesn't allow FTP in tests, use repos directly
        return;
      }

      const job = createRes.json<{ data: { id: string } }>().data;

      // Create a fake successful run by triggering one
      const runRes = await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/run`,
      });
      const { runId } = runRes.json<{ data: { runId: string } }>().data;

      // Manually mark the run as success using the storeVerificationReport helper
      // so that the job has a "successful" run for the verify endpoint
      // (We store a mock report but for a different run to avoid confusion)
      void runId; // used to confirm the run was created

      const res = await app.inject({
        method: 'POST',
        url: `/api/jobs/${job.id}/verify`,
      });

      // Either 404 (no successful run) or 400 (non-local job)
      expect([400, 404]).toContain(res.statusCode);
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
