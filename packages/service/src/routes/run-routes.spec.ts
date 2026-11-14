// ---------------------------------------------------------------------------
// SyncVault — Run Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import { LogLevel, RunStatus } from '@syncvault/core';

async function mkTmpDir(label: string): Promise<string> {
  const dir = path.join(
    tmpdir(),
    `sv-undo-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

describe('Run Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── Review 2026-11-12 #85 ───────────────────────────────────────────
  //
  // The paused state of a run is the engine's own bookkeeping. Every run
  // list shipped it to the window, which never reads it.
  describe('paused state stays inside the service (#85)', () => {
    it('no run response carries remainingPlan', async () => {
      const job = app.repos.jobs.create(makeJobPayload() as never);
      const run = app.repos.runs.create({ jobId: job.id });
      app.repos.runs.markAsPaused(run.id, 'x'.repeat(100_000));

      const urls = [
        '/api/runs',
        '/api/runs/latest',
        `/api/jobs/${job.id}/runs`,
        `/api/runs/${run.id}`,
      ];
      for (const url of urls) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(200);
        expect(res.body.length, url).toBeLessThan(5_000);
        const { data } = res.json<{ data: unknown }>();
        const found = (Array.isArray(data) ? data : [data]) as Array<Record<string, unknown>>;
        const paused = found.find((r) => r['id'] === run.id);
        expect(paused, url).toMatchObject({ status: RunStatus.Paused });
        expect(paused, url).not.toHaveProperty('remainingPlan');
      }
    });
  });

  // ── GET /api/runs ───────────────────────────────────────────────────

  describe('GET /api/runs', () => {
    it('should return empty array when no runs exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/runs',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: unknown[];
        pagination: { limit: number; offset: number; total: number };
      }>();
      expect(body.data).toEqual([]);
      expect(body.pagination).toEqual({ limit: 20, offset: 0, total: 0 });
    });

    it('should support pagination parameters', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/runs?limit=10&offset=5',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ pagination: { limit: number; offset: number; total: number } }>();
      expect(body.pagination).toEqual({ limit: 10, offset: 5, total: 0 });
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

    // Perf audit (2026-05) H3: the endpoint must not return an unbounded log
    // set. Seed an exact number of rows so the assertions are deterministic.
    async function seedRunWithLogs(count: number): Promise<string> {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = createRes.json<{ data: { id: string } }>().data;
      const run = app.repos.runs.create({ jobId: job.id });
      const base = Date.now();
      app.repos.logs.createMany(
        Array.from({ length: count }, (_unused, i) => ({
          runId: run.id,
          level: LogLevel.Info,
          message: `seed-${i}`,
          filePath: null,
          timestamp: base + i,
        })),
      );
      return run.id;
    }

    it('paginates the log set and reports the total', async () => {
      const runId = await seedRunWithLogs(5);

      const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}?limit=2&offset=0` });
      expect(res.statusCode).toBe(200);

      const body = res.json<{
        data: { logs: Array<{ message: string }> };
        pagination: { limit: number; offset: number; total: number };
      }>();
      expect(body.data.logs).toHaveLength(2);
      expect(body.data.logs.map((l) => l.message)).toEqual(['seed-0', 'seed-1']);
      expect(body.pagination).toEqual({ limit: 2, offset: 0, total: 5 });
    });

    it('clamps an excessive limit to 200', async () => {
      const runId = await seedRunWithLogs(3);

      const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}?limit=999999` });
      const body = res.json<{
        data: { logs: unknown[] };
        pagination: { limit: number; total: number };
      }>();
      expect(body.pagination.limit).toBe(200);
      expect(body.data.logs).toHaveLength(3); // only 3 exist
      expect(body.pagination.total).toBe(3);
    });

    // Review 2026-11-12 #59: the run log can ask for its problems only.
    describe('level filter (#59)', () => {
      async function seedMixed(): Promise<string> {
        const runId = await seedRunWithLogs(300);
        const base = Date.now() + 10_000;
        app.repos.logs.createMany([
          { runId, level: LogLevel.Warn, message: 'w1', filePath: null, timestamp: base },
          { runId, level: LogLevel.Error, message: 'e1', filePath: null, timestamp: base + 1 },
          { runId, level: LogLevel.Error, message: 'e2', filePath: null, timestamp: base + 2 },
        ]);
        return runId;
      }

      it('returns only the given levels, with their total and the problem count', async () => {
        const runId = await seedMixed();
        const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}?level=warn,error` });
        expect(res.statusCode).toBe(200);
        const body = res.json<{
          data: { logs: Array<{ message: string }> };
          pagination: { total: number };
          problemCount: number;
        }>();
        expect(body.data.logs.map((l) => l.message)).toEqual(['w1', 'e1', 'e2']);
        expect(body.pagination.total).toBe(3);
        expect(body.problemCount).toBe(3);
      });

      it('without a level, pages everything and still reports the problem count', async () => {
        const runId = await seedMixed();
        const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
        const body = res.json<{
          data: { logs: unknown[] };
          pagination: { total: number };
          problemCount: number;
        }>();
        expect(body.data.logs).toHaveLength(200);
        expect(body.pagination.total).toBe(303);
        expect(body.problemCount).toBe(3);
      });

      it.each(['bogus', 'warn,', 'warn,bogus', "error' OR 1=1 --"])(
        'refuses level=%s with 400',
        async (level) => {
          const runId = await seedMixed();
          const res = await app.inject({
            method: 'GET',
            url: `/api/runs/${runId}?level=${encodeURIComponent(level)}`,
          });
          expect(res.statusCode).toBe(400);
        },
      );
    });

    it('returns 400 for invalid pagination on the run-detail endpoint', async () => {
      const runId = await seedRunWithLogs(1);
      const res = await app.inject({ method: 'GET', url: `/api/runs/${runId}?limit=-1` });
      expect(res.statusCode).toBe(400);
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
      expect(body.data[0]?.jobId).toBe(job.id);
    });
  });

  // ── GET /api/workflows/:id/runs (0.10.4) ────────────────────────────
  describe('GET /api/workflows/:id/runs', () => {
    function makeWorkflow(name: string): string {
      return app.repos.workflows.create({
        name,
        description: '',
        steps: [],
        edges: [],
        triggers: [],
        enabled: true,
      }).id;
    }

    it('returns 404 for an unknown workflow', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/workflows/nope/runs' });
      expect(res.statusCode).toBe(404);
    });

    it("lists only that workflow's runs, newest first, with the total", async () => {
      const id = makeWorkflow('Fotos');
      const other = makeWorkflow('Dokumente');
      const first = app.repos.runs.create({ workflowId: id });
      const second = app.repos.runs.create({ workflowId: id });
      app.repos.runs.create({ workflowId: other });
      app.db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(1000, first.id);
      app.db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(2000, second.id);

      const res = await app.inject({ method: 'GET', url: `/api/workflows/${id}/runs?limit=1` });

      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: Array<{ id: string; kind: string; jobId: string }>;
        pagination: { limit: number; offset: number; total: number };
      }>();
      expect(body.data).toEqual([
        expect.objectContaining({ id: second.id, kind: 'workflow', jobId: id }),
      ]);
      expect(body.pagination).toEqual({ limit: 1, offset: 0, total: 2 });
    });

    it('returns 400 for invalid pagination', async () => {
      const id = makeWorkflow('Fotos');
      const res = await app.inject({ method: 'GET', url: `/api/workflows/${id}/runs?limit=abc` });
      expect(res.statusCode).toBe(400);
    });

    // Guard for A2: the overall history carries both kinds.
    it('GET /api/runs lists job and workflow runs together', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = created.json<{ data: { id: string } }>().data;
      app.repos.runs.create({ jobId: job.id });
      app.repos.runs.create({ workflowId: makeWorkflow('Fotos') });

      const res = await app.inject({ method: 'GET', url: '/api/runs' });
      const kinds = res
        .json<{ data: Array<{ kind: string }> }>()
        .data.map((r) => r.kind)
        .sort();
      expect(kinds).toEqual(['job', 'workflow']);
    });

    it('GET /api/runs/latest returns the newest run of every job and Sicherung, however old', async () => {
      const wf = makeWorkflow('Fotos');
      const old = app.repos.runs.create({ workflowId: wf });
      app.db.prepare('UPDATE runs SET started_at = 1 WHERE id = ?').run(old.id);
      const created = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const jobId = created.json<{ data: { id: string } }>().data.id;
      for (let i = 0; i < 250; i++) app.repos.runs.create({ jobId });

      const res = await app.inject({ method: 'GET', url: '/api/runs/latest' });

      const data = res.json<{ data: Array<{ id: string; jobId: string; kind: string }> }>().data;
      expect(data.find((r) => r.jobId === wf)).toMatchObject({ id: old.id, kind: 'workflow' });
      expect(data.filter((r) => r.jobId === jobId)).toHaveLength(1);
    });

    // Final review I-5: a trigger that lands during a long run records a
    // skipped row with a NEWER started_at. The card must still show the
    // run's own outcome — here the failure.
    it('GET /api/runs/latest returns a failed run, not the newer skipped row behind it (Sicherung and job)', async () => {
      const wf = makeWorkflow('Praxis');
      const failedWf = app.repos.runs.create({ workflowId: wf });
      app.repos.runs.markAsFinished(failedWf.id, RunStatus.Error, 'NAS nicht erreichbar');
      app.db.prepare('UPDATE runs SET started_at = 1000 WHERE id = ?').run(failedWf.id);
      const skippedWf = app.repos.runs.createSkipped({ workflowId: wf }, 'Sicherung läuft bereits');
      app.db.prepare('UPDATE runs SET started_at = 2000 WHERE id = ?').run(skippedWf.id);

      const created = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const jobId = created.json<{ data: { id: string } }>().data.id;
      const failedJob = app.repos.runs.create({ jobId });
      app.repos.runs.markAsFinished(failedJob.id, RunStatus.Error, 'x');
      app.db.prepare('UPDATE runs SET started_at = 1000 WHERE id = ?').run(failedJob.id);
      const skippedJob = app.repos.runs.createSkipped({ jobId }, 'Job läuft bereits');
      app.db.prepare('UPDATE runs SET started_at = 2000 WHERE id = ?').run(skippedJob.id);

      const res = await app.inject({ method: 'GET', url: '/api/runs/latest' });

      const data = res.json<{ data: Array<{ id: string; jobId: string; status: string }> }>().data;
      expect(data.find((r) => r.jobId === wf)).toMatchObject({ id: failedWf.id, status: 'error' });
      expect(data.find((r) => r.jobId === jobId)).toMatchObject({
        id: failedJob.id,
        status: 'error',
      });
    });

    it('GET /api/runs/latest still returns a skipped row when the owner has nothing else', async () => {
      const wf = makeWorkflow('Nur übersprungen');
      const skipped = app.repos.runs.createSkipped({ workflowId: wf }, 'busy');
      const res = await app.inject({ method: 'GET', url: '/api/runs/latest' });
      const data = res.json<{ data: Array<{ id: string; jobId: string }> }>().data;
      expect(data.find((r) => r.jobId === wf)?.id).toBe(skipped.id);
    });
  });

  // ── GET /api/undo ──────────────────────────────────────────────────

  describe('GET /api/undo', () => {
    it('should return empty array + paginated envelope when no undo items exist', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/undo',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: unknown[];
        pagination: { limit: number; offset: number; total: number };
      }>();
      expect(body.data).toEqual([]);
      // SEC/Perf (v0.4.2 audit): the endpoint is now paginated + clamped so a
      // large undo table can't ship an unbounded payload.
      expect(body.pagination).toEqual({ limit: 200, offset: 0, total: 0, totalSize: 0 });
    });

    // Review 2026-11-12 #57: search, change time and job on the Undo page.
    it('filters by path, counts the matches and names the job and the change time', async () => {
      const jobRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = jobRes.json<{ data: { id: string; name: string } }>().data;
      const run = app.repos.runs.create({ jobId: job.id });
      for (const name of ['Angebot.docx', 'Rechnung.pdf', 'angebot-alt.docx']) {
        app.repos.undo.create({
          runId: run.id,
          originalPath: `/orig/${name}`,
          backupPath: `/backup/${name}`,
          action: 'overwrite',
          size: 5,
          expiresAt: Date.now() + 60_000,
        });
      }
      const res = await app.inject({ method: 'GET', url: '/api/undo?q=angebot&limit=20' });
      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: Array<{ originalPath: string; ownerName: string; changedAt: number }>;
        pagination: { total: number; totalSize: number };
      }>();
      expect(body.data).toHaveLength(2);
      expect(body.pagination).toMatchObject({ total: 2, totalSize: 10 });
      expect(body.data[0]).toMatchObject({ ownerName: job.name, changedAt: expect.any(Number) });
    });

    // Review 2026-11-12 #57 (rest): the owner filter and its choices.
    it("keeps one job's entries and lists the owners to choose from", async () => {
      const ids: string[] = [];
      for (const name of ['Job A', 'Job B']) {
        const jobRes = await app.inject({
          method: 'POST',
          url: '/api/jobs',
          payload: { ...makeJobPayload(), name },
        });
        const job = jobRes.json<{ data: { id: string } }>().data;
        ids.push(job.id);
        const run = app.repos.runs.create({ jobId: job.id });
        for (const file of ['Angebot.docx', 'Rechnung.pdf']) {
          app.repos.undo.create({
            runId: run.id,
            originalPath: `/${name}/${file}`,
            backupPath: `/backup/${name}-${file}`,
            action: 'overwrite',
            size: 5,
            expiresAt: Date.now() + 60_000,
          });
        }
      }
      const res = await app.inject({
        method: 'GET',
        url: `/api/undo?jobId=${ids[1] ?? ''}&q=angebot&limit=20`,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: Array<{ originalPath: string }>;
        pagination: { total: number; totalSize: number };
      }>();
      expect(body.data.map((i) => i.originalPath)).toEqual(['/Job B/Angebot.docx']);
      expect(body.pagination).toMatchObject({ total: 1, totalSize: 5 });

      const owners = await app.inject({ method: 'GET', url: '/api/undo/owners' });
      expect(owners.statusCode).toBe(200);
      expect(owners.json<{ data: unknown[] }>().data).toEqual([
        { id: ids[0], name: 'Job A', count: 2 },
        { id: ids[1], name: 'Job B', count: 2 },
      ]);
    });

    it('refuses an owner id longer than 100 characters', async () => {
      const res = await app.inject({ method: 'GET', url: `/api/undo?jobId=${'a'.repeat(101)}` });
      expect(res.statusCode).toBe(400);
    });

    it('refuses a search longer than 200 characters', async () => {
      const res = await app.inject({ method: 'GET', url: `/api/undo?q=${'a'.repeat(201)}` });
      expect(res.statusCode).toBe(400);
    });

    it('should report total and clamp limit to MAX_PAGE_LIMIT', async () => {
      const jobRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = jobRes.json<{ data: { id: string } }>().data;
      const run = app.repos.runs.create({ jobId: job.id });
      for (let i = 0; i < 3; i++) {
        app.repos.undo.create({
          runId: run.id,
          originalPath: `/orig/file-${i}.txt`,
          backupPath: `/backup/file-${i}.txt`,
          action: 'overwrite',
          size: 1,
          expiresAt: Date.now() + 60_000,
        });
      }

      const res = await app.inject({ method: 'GET', url: '/api/undo?limit=1000000&offset=0' });
      expect(res.statusCode).toBe(200);
      const body = res.json<{
        data: unknown[];
        pagination: { limit: number; offset: number; total: number };
      }>();
      expect(body.pagination.limit).toBe(200); // clamped
      expect(body.pagination.total).toBe(3);
      expect(body.data).toHaveLength(3);
    });

    // Review 2026-11-12 #14: newest first, and the size of ALL entries.
    it('pages newest first and reports the size of every entry', async () => {
      const jobRes = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const job = jobRes.json<{ data: { id: string } }>().data;
      const run = app.repos.runs.create({ jobId: job.id });
      const now = Date.now();
      app.repos.undo.createMany(
        Array.from({ length: 250 }, (_, i) => ({
          runId: run.id,
          originalPath: `/orig/file-${i}.txt`,
          backupPath: `/backup/file-${i}.txt`,
          action: 'overwrite' as const,
          size: i + 1,
          expiresAt: now + 60_000 + i,
        })),
      );

      const first = await app.inject({ method: 'GET', url: '/api/undo?limit=20&offset=0' });
      const body = first.json<{
        data: Array<{ originalPath: string }>;
        pagination: { total: number; totalSize: number };
      }>();
      expect(body.data[0]?.originalPath).toBe('/orig/file-249.txt');
      expect(body.pagination.total).toBe(250);
      expect(body.pagination.totalSize).toBe((250 * 251) / 2);

      const last = await app.inject({ method: 'GET', url: '/api/undo?limit=20&offset=240' });
      const tail = last.json<{ data: Array<{ originalPath: string }> }>().data;
      expect(tail).toHaveLength(10);
      expect(tail.at(-1)?.originalPath).toBe('/orig/file-0.txt');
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
      // The page says "removed from the list" for this answer — and after its
      // reload the entry must indeed be gone, not offered again.
      expect(app.repos.undo.findById(item.id)).toBeNull();
    });

    // B1 (v0.4.2): restore must actually restore the file, not just delete
    // the DB row. Tests below exercise the real filesystem.
    describe('actual file restore (B1)', () => {
      // SVC-4: backups live in the engine's undo-trash, so the server under
      // test has to know where that is.
      let undoRoot: string;

      beforeEach(async () => {
        await app.close();
        undoRoot = await mkTmpDir('trash');
        app = await createTestServer({ undoDir: undoRoot });
      });

      afterEach(async () => {
        await fs.rm(undoRoot, { recursive: true, force: true });
      });

      async function createUndoItem(
        action: 'overwrite' | 'delete',
        originalPath: string,
        backupPath: string,
      ): Promise<{ id: string }> {
        const jobRes = await app.inject({
          method: 'POST',
          url: '/api/jobs',
          payload: makeJobPayload(),
        });
        const job = jobRes.json<{ data: { id: string } }>().data;
        const run = app.repos.runs.create({ jobId: job.id });

        return app.repos.undo.create({
          runId: run.id,
          originalPath,
          backupPath,
          action,
          size: 100,
          expiresAt: Date.now() + 60_000,
        });
      }

      it('should physically restore the file for a "delete" undo (file was removed)', async () => {
        const work = await mkTmpDir('delete');
        const originalPath = path.join(work, 'orig', 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'original content');

        const item = await createUndoItem('delete', originalPath, backupPath);

        const res = await app.inject({
          method: 'POST',
          url: `/api/undo/${item.id}/restore`,
        });

        expect(res.statusCode).toBe(200);
        const restored = await fs.readFile(originalPath, 'utf8');
        expect(restored).toBe('original content');
        await expect(fs.access(backupPath)).rejects.toThrow();
        expect(app.repos.undo.findById(item.id)).toBeNull();

        await fs.rm(work, { recursive: true, force: true });
      });

      it('should physically restore the file for an "overwrite" undo (replacing the newer version)', async () => {
        const work = await mkTmpDir('overwrite');
        const originalPath = path.join(work, 'orig', 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(originalPath), { recursive: true });
        await fs.writeFile(originalPath, 'NEW content (to be rolled back)');
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'OLD content');

        const item = await createUndoItem('overwrite', originalPath, backupPath);

        const res = await app.inject({
          method: 'POST',
          url: `/api/undo/${item.id}/restore`,
        });

        expect(res.statusCode).toBe(200);
        const restored = await fs.readFile(originalPath, 'utf8');
        expect(restored).toBe('OLD content');

        await fs.rm(work, { recursive: true, force: true });
      });

      // The sync now commits read-only files with their source's mode. Windows
      // refuses to rename over a read-only file, so the restore of an
      // overwrite failed with EPERM for every such file.
      it('restores an "overwrite" undo over a read-only current version', async () => {
        const work = await mkTmpDir('overwrite-ro');
        const originalPath = path.join(work, 'orig', 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(originalPath), { recursive: true });
        await fs.writeFile(originalPath, 'NEW');
        await fs.chmod(originalPath, 0o444);
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'OLD');
        const item = await createUndoItem('overwrite', originalPath, backupPath);
        const realRename = fs.rename.bind(fs);
        const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
          const st = await fs.lstat(to).catch(() => null);
          if (st !== null && st.isFile() && (st.mode & 0o200) === 0) {
            throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
          }
          return realRename(from, to);
        });
        try {
          const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });
          expect(res.statusCode).toBe(200);
          expect(await fs.readFile(originalPath, 'utf8')).toBe('OLD');
        } finally {
          spy.mockRestore();
          await fs.chmod(originalPath, 0o644).catch(() => undefined);
          await fs.rm(work, { recursive: true, force: true });
        }
      });

      // Security follow-up to 93bb481: the flag was cleared with chmod BY PATH
      // after an lstat. A link swapped in between made the (elevated) service
      // make an outside file writable — and the 0o7777 mask kept set-id bits.
      it('never changes the mode of an outside file swapped in for a read-only current version', async () => {
        const work = await mkTmpDir('overwrite-ro-swap');
        const outsideDir = await mkTmpDir('outside');
        const outside = path.join(outsideDir, 'secret.txt');
        await fs.writeFile(outside, 'SECRET');
        await fs.chmod(outside, 0o444);
        const originalPath = path.join(work, 'orig', 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(originalPath), { recursive: true });
        await fs.writeFile(originalPath, 'NEW');
        await fs.chmod(originalPath, 0o444);
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'OLD');
        const item = await createUndoItem('overwrite', originalPath, backupPath);
        const realRename = fs.rename.bind(fs);
        const realLstat = fs.lstat.bind(fs);
        let armed = false;
        const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
          const st = await realLstat(to).catch(() => null);
          if (st !== null && st.isFile() && (st.mode & 0o200) === 0) {
            armed = true;
            throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
          }
          return realRename(from, to);
        });
        // The seam: after the refused rename, the first look at the current
        // version sees the read-only file; right after it, the name becomes a
        // link to the outside file.
        let swapped = false;
        const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (
          p: string,
          opts?: { bigint?: boolean },
        ) => {
          const st = await realLstat(p, opts as never);
          if (armed && !swapped && p === originalPath) {
            swapped = true;
            await fs.unlink(originalPath);
            await fs.symlink(outside, originalPath);
          }
          return st;
        }) as never);
        try {
          const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });
          expect(swapped).toBe(true);
          expect((await realLstat(outside)).mode & 0o7777).toBe(0o444);
          expect(res.statusCode).toBeGreaterThanOrEqual(400);
          expect(await fs.readFile(outside, 'utf8')).toBe('SECRET');
          expect(await fs.readFile(backupPath, 'utf8')).toBe('OLD');
        } finally {
          renameSpy.mockRestore();
          lstatSpy.mockRestore();
          await fs.chmod(outside, 0o644).catch(() => undefined);
          await fs.rm(work, { recursive: true, force: true });
          await fs.rm(outsideDir, { recursive: true, force: true });
        }
      });

      // A-2/N1 (audit v0.4.2 re-review): protect against silent overwrite
      // when the user recreated a file at originalPath after deletion. Only
      // applies to action='delete' — 'overwrite' undos are expected to
      // clobber whatever is currently at the destination.
      it('returns 409 when action=delete and a file re-appeared at originalPath', async () => {
        const work = await mkTmpDir('targetexists');
        const originalPath = path.join(work, 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'OLD content (from trash)');
        // The user re-downloaded a NEW file to the same path.
        await fs.writeFile(originalPath, 'NEW content (user-created)');

        const item = await createUndoItem('delete', originalPath, backupPath);

        const res = await app.inject({
          method: 'POST',
          url: `/api/undo/${item.id}/restore`,
        });

        expect(res.statusCode).toBe(409);
        const body = res.json<{ code: string; path?: string }>();
        expect(body.code).toBe('target-exists');
        // A-3 (v0.4.2 audit): the 409 must NOT echo the absolute originalPath —
        // that leaks the user's filesystem layout. `code` alone drives the UI.
        expect(body).not.toHaveProperty('path');
        // NEW file is untouched, backup still there, DB row stays
        expect(await fs.readFile(originalPath, 'utf8')).toBe('NEW content (user-created)');
        expect(await fs.readFile(backupPath, 'utf8')).toBe('OLD content (from trash)');
        expect(app.repos.undo.findById(item.id)).not.toBeNull();

        await fs.rm(work, { recursive: true, force: true });
      });

      // Review 2026-11-12 #154: a file written at the original path after the
      // 409 pre-check (watcher job, another program) was replaced by the old
      // backup, and the route answered 200.
      it('refuses with 409 when a file appears after the pre-check (same volume)', async () => {
        const work = await mkTmpDir('race');
        const originalPath = path.join(work, 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'OLD');
        const item = await createUndoItem('delete', originalPath, backupPath);
        const { vi } = await import('vitest');
        const realMkdir = fs.mkdir.bind(fs);
        const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (p, o) => {
          const r = await realMkdir(p, o);
          await fs.writeFile(originalPath, 'NEW');
          return r;
        });

        const single = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });
        await fs.rm(originalPath);
        const batch = await app.inject({
          method: 'POST',
          url: '/api/undo/restore',
          payload: { ids: [item.id] },
        });
        mkdirSpy.mockRestore();

        expect(single.statusCode).toBe(409);
        expect(single.json<{ code: string }>().code).toBe('target-exists');
        expect(
          batch.json<{ data: { results: Array<{ ok: boolean; code?: string }> } }>().data.results,
        ).toEqual([{ id: item.id, ok: false, code: 'target-exists' }]);
        expect(await fs.readFile(originalPath, 'utf8')).toBe('NEW');
        expect(await fs.readFile(backupPath, 'utf8')).toBe('OLD');
        expect(app.repos.undo.findById(item.id)).not.toBeNull();
        await fs.rm(work, { recursive: true, force: true });
      });

      it('should recreate the parent directory if it was also deleted', async () => {
        const work = await mkTmpDir('parentmkdir');
        const originalPath = path.join(work, 'orig', 'nested', 'deep', 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'content');
        // Deliberately do NOT create path.dirname(originalPath)

        const item = await createUndoItem('delete', originalPath, backupPath);

        const res = await app.inject({
          method: 'POST',
          url: `/api/undo/${item.id}/restore`,
        });

        expect(res.statusCode).toBe(200);
        const restored = await fs.readFile(originalPath, 'utf8');
        expect(restored).toBe('content');

        await fs.rm(work, { recursive: true, force: true });
      });

      it('should return 410 and drop the DB row when the backup file is gone', async () => {
        const work = await mkTmpDir('nobackup');
        const originalPath = path.join(work, 'orig', 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'vanished.txt');
        // Deliberately do NOT create backupPath.

        const item = await createUndoItem('delete', originalPath, backupPath);

        const res = await app.inject({
          method: 'POST',
          url: `/api/undo/${item.id}/restore`,
        });

        expect(res.statusCode).toBe(410);
        const body = res.json<{ error: string }>();
        expect(body.error).toContain('no longer exists');
        // Row should be dropped so the UI stops showing a ghost entry.
        expect(app.repos.undo.findById(item.id)).toBeNull();

        await fs.rm(work, { recursive: true, force: true });
      });

      // ── SVC-4 (review 2026-10-03) ─────────────────────────────────────
      // The undo-trash sits in the app/service data directory, which is never
      // on the user's allowlist (ProgramData is even denylisted) — so checking
      // the BACKUP path against the allowlist made every restore a 403 in
      // production. The backup must instead be inside the configured undoDir;
      // the original still has to pass the user allowlist.
      it('restores a backup in the undo-trash even when the trash is outside the allowlist', async () => {
        const work = await mkTmpDir('svc4');
        const originalPath = path.join(work, 'doc.txt');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'from trash');
        app.repos.settings.set('file_path_allowed_roots', JSON.stringify([work]));

        const item = await createUndoItem('delete', originalPath, backupPath);
        const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });

        expect(res.statusCode).toBe(200);
        expect(await fs.readFile(originalPath, 'utf8')).toBe('from trash');
        await fs.rm(work, { recursive: true, force: true });
      });

      it('refuses a backup path outside the undo-trash, without echoing it', async () => {
        const work = await mkTmpDir('svc4-out');
        const originalPath = path.join(work, 'doc.txt');
        const backupPath = path.join(work, 'not-the-trash.txt');
        await fs.writeFile(backupPath, 'planted');

        const item = await createUndoItem('delete', originalPath, backupPath);
        const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });

        expect(res.statusCode).toBe(403);
        expect(res.body).not.toContain(work);
        expect(res.json<{ code: string }>().code).toBe('BACKUP_OUTSIDE_UNDO_DIR');
        await expect(fs.access(originalPath)).rejects.toThrow();
        expect(app.repos.undo.findById(item.id)).not.toBeNull();
        await fs.rm(work, { recursive: true, force: true });
      });

      it('refuses a backup that is a symlink inside the undo-trash', async () => {
        if (process.platform === 'win32') return; // symlink creation needs a privilege there
        const work = await mkTmpDir('svc4-link');
        const outside = path.join(work, 'secret.txt');
        await fs.writeFile(outside, 'not yours');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.symlink(outside, backupPath);

        const item = await createUndoItem('delete', path.join(work, 'restored.txt'), backupPath);
        const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });

        expect(res.statusCode).toBe(403);
        await expect(fs.access(path.join(work, 'restored.txt'))).rejects.toThrow();
        await fs.rm(work, { recursive: true, force: true });
      });

      it('refuses (403, no path in body) when the ORIGINAL is outside the allowlist', async () => {
        const work = await mkTmpDir('svc4-orig');
        const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
        await fs.mkdir(path.dirname(backupPath), { recursive: true });
        await fs.writeFile(backupPath, 'x');
        app.repos.settings.set(
          'file_path_allowed_roots',
          JSON.stringify([path.join(tmpdir(), 'sv-allowed-only-for-test')]),
        );

        const item = await createUndoItem('delete', path.join(work, 'doc.txt'), backupPath);
        const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });

        expect(res.statusCode).toBe(403);
        expect(res.body).not.toContain(work);
        await fs.rm(work, { recursive: true, force: true });
      });

      // ── TST-13: the cross-volume (EXDEV) fallback ─────────────────────
      // Review 2026-11-12 #81: one request for a whole selection — one per
      // item ran into the 100/min limit — with a reason per entry.
      describe('POST /api/undo/restore (batch)', () => {
        it('restores what it can and names why the rest was not restored', async () => {
          const work = await mkTmpDir('batch');
          // 1: a deleted file the user has since recreated.
          const recreated = path.join(work, 'recreated.txt');
          await fs.writeFile(recreated, 'user made this new');
          const backup1 = path.join(undoRoot, 'run-1', 'recreated.txt');
          await fs.mkdir(path.dirname(backup1), { recursive: true });
          await fs.writeFile(backup1, 'old deleted content');
          const exists = await createUndoItem('delete', recreated, backup1);
          // 2: an overwrite to roll back.
          const overwritten = path.join(work, 'doc.txt');
          await fs.writeFile(overwritten, 'NEW');
          const backup2 = path.join(undoRoot, 'run-1', 'doc.txt');
          await fs.writeFile(backup2, 'OLD');
          const ok = await createUndoItem('overwrite', overwritten, backup2);
          // 3: its backup file is gone.
          const gone = await createUndoItem(
            'overwrite',
            path.join(work, 'gone.txt'),
            path.join(undoRoot, 'run-1', 'gone.txt'),
          );

          const res = await app.inject({
            method: 'POST',
            url: '/api/undo/restore',
            payload: { ids: [exists.id, ok.id, gone.id] },
          });

          expect(res.statusCode).toBe(200);
          const results = res.json<{
            data: { results: Array<{ id: string; ok: boolean; code?: string }> };
          }>().data.results;
          const byId = new Map(results.map((r) => [r.id, r]));
          expect(byId.get(exists.id)).toEqual({ id: exists.id, ok: false, code: 'target-exists' });
          expect(byId.get(ok.id)).toEqual({ id: ok.id, ok: true });
          expect(byId.get(gone.id)).toEqual({ id: gone.id, ok: false, code: 'backup-gone' });
          expect(await fs.readFile(recreated, 'utf8')).toBe('user made this new');
          expect(await fs.readFile(overwritten, 'utf8')).toBe('OLD');
          expect(app.repos.undo.findById(exists.id)).not.toBeNull();
          expect(app.repos.undo.findById(ok.id)).toBeNull();
          expect(app.repos.undo.findById(gone.id)).toBeNull();
          expect(res.body).not.toContain(work);
          expect(res.body).not.toContain(undoRoot);

          await fs.rm(work, { recursive: true, force: true });
        });

        it('restores newest first, whatever order the ids come in (APP-28)', async () => {
          const work = await mkTmpDir('order');
          const target = path.join(work, 'doc.txt');
          await fs.writeFile(target, 'NOW');
          await fs.mkdir(path.join(undoRoot, 'older'), { recursive: true });
          await fs.mkdir(path.join(undoRoot, 'newer'), { recursive: true });
          await fs.writeFile(path.join(undoRoot, 'older', 'doc.txt'), 'BEFORE FIRST SYNC');
          await fs.writeFile(path.join(undoRoot, 'newer', 'doc.txt'), 'BEFORE SECOND SYNC');
          const older = await createUndoItem(
            'overwrite',
            target,
            path.join(undoRoot, 'older', 'doc.txt'),
          );
          const newer = await createUndoItem(
            'overwrite',
            target,
            path.join(undoRoot, 'newer', 'doc.txt'),
          );
          const runOf = (id: string): string => app.repos.undo.findById(id)!.runId;
          app.db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(1_000, runOf(older.id));
          app.db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(2_000, runOf(newer.id));

          const res = await app.inject({
            method: 'POST',
            url: '/api/undo/restore',
            payload: { ids: [older.id, newer.id] },
          });

          expect(res.statusCode).toBe(200);
          expect(await fs.readFile(target, 'utf8')).toBe('BEFORE FIRST SYNC');
          await fs.rm(work, { recursive: true, force: true });
        });

        it('takes a large selection in one request and refuses a malformed one', async () => {
          const first = await createUndoItem(
            'overwrite',
            path.join(undoRoot, 'x-0'),
            path.join(undoRoot, 'none', 'x-0'),
          );
          const runId = app.repos.undo.findById(first.id)!.runId;
          const ids = [first.id];
          for (let i = 1; i < 150; i++) {
            ids.push(
              app.repos.undo.create({
                runId,
                originalPath: path.join(undoRoot, `x-${i}`),
                backupPath: path.join(undoRoot, 'none', `x-${i}`),
                action: 'overwrite',
                size: 1,
                expiresAt: Date.now() + 60_000,
              }).id,
            );
          }
          const res = await app.inject({
            method: 'POST',
            url: '/api/undo/restore',
            payload: { ids },
          });
          expect(res.statusCode).toBe(200);
          expect(res.json<{ data: { results: unknown[] } }>().data.results).toHaveLength(150);

          for (const payload of [{ ids: [] }, { ids: Array(201).fill('x') }, { ids: [42] }, {}]) {
            const bad = await app.inject({ method: 'POST', url: '/api/undo/restore', payload });
            expect(bad.statusCode).toBe(400);
          }
        });
      });

      describe('EXDEV fallback (TST-13)', () => {
        async function setup(label: string): Promise<{
          work: string;
          originalPath: string;
          backupPath: string;
          id: string;
        }> {
          const work = await mkTmpDir(label);
          const originalPath = path.join(work, 'doc.txt');
          const backupPath = path.join(undoRoot, 'run-1', `${label}.txt`);
          await fs.mkdir(path.dirname(backupPath), { recursive: true });
          await fs.writeFile(backupPath, 'OLD bytes');
          const item = await createUndoItem('delete', originalPath, backupPath);
          return { work, originalPath, backupPath, id: item.id };
        }

        function exdev(): NodeJS.ErrnoException {
          return Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
        }

        it('copies across volumes, removes the backup and drops the row', async () => {
          const { work, originalPath, backupPath, id } = await setup('exdev-ok');
          const { vi } = await import('vitest');
          // #154: a 'delete' undo is put back with a hard link (exclusive), and
          // a cross-volume one falls back to an exclusive copy.
          const renameSpy = vi.spyOn(fs, 'link').mockRejectedValueOnce(exdev());

          const res = await app.inject({ method: 'POST', url: `/api/undo/${id}/restore` });

          expect(res.statusCode).toBe(200);
          expect(await fs.readFile(originalPath, 'utf8')).toBe('OLD bytes');
          await expect(fs.access(backupPath)).rejects.toThrow();
          expect(app.repos.undo.findById(id)).toBeNull();
          renameSpy.mockRestore();
          await fs.rm(work, { recursive: true, force: true });
        });

        it('treats a failed unlink of the backup as a successful restore', async () => {
          const { work, originalPath, backupPath, id } = await setup('exdev-unlink');
          const { vi } = await import('vitest');
          // #154: a 'delete' undo is put back with a hard link (exclusive), and
          // a cross-volume one falls back to an exclusive copy.
          const renameSpy = vi.spyOn(fs, 'link').mockRejectedValueOnce(exdev());
          const unlinkSpy = vi
            .spyOn(fs, 'unlink')
            .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));

          const res = await app.inject({ method: 'POST', url: `/api/undo/${id}/restore` });

          expect(res.statusCode).toBe(200);
          expect(await fs.readFile(originalPath, 'utf8')).toBe('OLD bytes');
          await expect(fs.access(backupPath)).resolves.toBeUndefined(); // orphan is fine
          expect(app.repos.undo.findById(id)).toBeNull();
          renameSpy.mockRestore();
          unlinkSpy.mockRestore();
          await fs.rm(work, { recursive: true, force: true });
        });

        // Review 2026-11-12 #154: the 409 used to rest on a check made before
        // mkdir; a file written in between was replaced by the old backup.
        it('refuses with 409 when a file appears between the check and an exclusive copy', async () => {
          const { work, originalPath, backupPath, id } = await setup('exdev-race');
          const { vi } = await import('vitest');
          const linkSpy = vi.spyOn(fs, 'link').mockRejectedValueOnce(exdev());
          const realMkdir = fs.mkdir.bind(fs);
          const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (p, o) => {
            const r = await realMkdir(p, o);
            await fs.writeFile(originalPath, 'NEW');
            return r;
          });

          const res = await app.inject({ method: 'POST', url: `/api/undo/${id}/restore` });

          mkdirSpy.mockRestore();
          linkSpy.mockRestore();
          expect(res.statusCode).toBe(409);
          expect(res.json<{ code: string }>().code).toBe('target-exists');
          expect(await fs.readFile(originalPath, 'utf8')).toBe('NEW');
          expect(await fs.readFile(backupPath, 'utf8')).toBe('OLD bytes');
          expect(app.repos.undo.findById(id)).not.toBeNull();
          await fs.rm(work, { recursive: true, force: true });
        });

        it('answers 500 and keeps the row when the cross-volume copy fails', async () => {
          const { work, backupPath, id } = await setup('exdev-copyfail');
          const { vi } = await import('vitest');
          // #154: a 'delete' undo is put back with a hard link (exclusive), and
          // a cross-volume one falls back to an exclusive copy.
          const renameSpy = vi.spyOn(fs, 'link').mockRejectedValueOnce(exdev());
          const copySpy = vi
            .spyOn(fs, 'copyFile')
            .mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }));

          const res = await app.inject({ method: 'POST', url: `/api/undo/${id}/restore` });

          expect(res.statusCode).toBe(500);
          expect(res.json<{ code: string }>().code).toBe('ENOSPC');
          expect(await fs.readFile(backupPath, 'utf8')).toBe('OLD bytes');
          expect(app.repos.undo.findById(id)).not.toBeNull();
          renameSpy.mockRestore();
          copySpy.mockRestore();
          await fs.rm(work, { recursive: true, force: true });
        });
      });

      it('should return 403 when paths fall outside the allowlist (policy enforcement)', async () => {
        // Shrink the allowlist so tmp is NOT covered.
        app.repos.settings.set(
          'file_path_allowed_roots',
          JSON.stringify([path.join(tmpdir(), 'sv-allowed-only-for-test')]),
        );

        const work = await mkTmpDir('policy');
        const originalPath = path.join(work, 'orig.txt');
        const backupPath = path.join(undoRoot, 'trash.txt');
        await fs.writeFile(backupPath, 'content');

        const item = await createUndoItem('delete', originalPath, backupPath);

        const res = await app.inject({
          method: 'POST',
          url: `/api/undo/${item.id}/restore`,
        });

        expect(res.statusCode).toBe(403);
        // Backup file should still be there — we did not touch the FS.
        await expect(fs.access(backupPath)).resolves.not.toThrow();
        // DB row must stay so the user can fix their allowlist and retry.
        expect(app.repos.undo.findById(item.id)).not.toBeNull();

        await fs.rm(work, { recursive: true, force: true });
      });
    });
  });
});
