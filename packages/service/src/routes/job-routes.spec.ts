// ---------------------------------------------------------------------------
// SyncVault — Job Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import { RunStatus } from '@syncvault/core';
import { JobStateError, JobStateErrorCode } from '../services/job-state-error.js';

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
    // Older UIs, the CLI and scripts still send the removed job-level
    // retryCount / retryDelayMs / versionBackup options. Such a request must
    // not 400, and the dead keys must not be stored or echoed back.
    it('accepts a request carrying the removed legacy options and drops them', async () => {
      const legacyOptions = {
        conflictStrategy: 'newer-wins',
        retryCount: 3,
        retryDelayMs: 5000,
        versionBackup: true,
        deleteOrphans: false,
      };
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({ options: legacyOptions }),
      });

      expect(res.statusCode).toBe(201);
      const body = res.json<{ data: { id: string; options: Record<string, unknown> } }>();
      expect(body.data.options).not.toHaveProperty('retryCount');
      expect(body.data.options).not.toHaveProperty('retryDelayMs');
      expect(body.data.options).not.toHaveProperty('versionBackup');
      const stored = app.repos.jobs.findById(body.data.id);
      expect(stored?.options).toEqual({
        conflictStrategy: 'newer-wins',
        deleteOrphans: false,
        verifyIntegrity: false,
      });
    });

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

    // Review 2026-11-12 #50: any non-empty string was saved; the scheduler
    // then refused it when arming and the job never ran on its schedule.
    it.each(['0 2 * *', '0 25 * * *', 'NaN 0 * * *'])(
      'refuses a schedule the scheduler cannot arm (%s) and saves nothing',
      async (cron) => {
        const res = await app.inject({
          method: 'POST',
          url: '/api/jobs',
          payload: makeJobPayload({ triggers: [{ type: 'schedule', cron }] }),
        });

        expect(res.statusCode).toBe(400);
        const list = await app.inject({ method: 'GET', url: '/api/jobs' });
        expect(list.json<{ data: unknown[] }>().data).toEqual([]);
      },
    );

    it('accepts a valid schedule', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({ triggers: [{ type: 'schedule', cron: '30 18 * * 1-5' }] }),
      });

      expect(res.statusCode).toBe(201);
    });

    it('refuses such a schedule on an update and keeps the stored one', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload({ triggers: [{ type: 'schedule', cron: '0 3 * * *' }] }),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({
        method: 'PUT',
        url: `/api/jobs/${id}`,
        payload: { triggers: [{ type: 'schedule', cron: '0 2 * *' }] },
      });

      expect(res.statusCode).toBe(400);
      const stored = await app.inject({ method: 'GET', url: `/api/jobs/${id}` });
      expect(stored.json<{ data: { triggers: unknown[] } }>().data.triggers).toEqual([
        { type: 'schedule', cron: '0 3 * * *' },
      ]);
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

    // Field feedback 2026-12 (WP5): `syncvault import --replace` must not
    // rewrite a job under its own running run. The app still edits a running
    // job (disable, rename) — only a caller that asks with ?ifIdle=1 is refused.
    describe('?ifIdle=1 (import --replace)', () => {
      async function createJob(): Promise<string> {
        const res = await app.inject({
          method: 'POST',
          url: '/api/jobs',
          payload: makeJobPayload(),
        });
        return res.json<{ data: { id: string } }>().data.id;
      }

      it('refuses with 409 already-running while the job runs, and changes nothing', async () => {
        const id = await createJob();
        vi.spyOn(app.syncEngine, 'getRunningJobs').mockReturnValue([id]);

        const res = await app.inject({
          method: 'PUT',
          url: `/api/jobs/${id}?ifIdle=1`,
          payload: { name: 'Replaced' },
        });

        expect(res.statusCode).toBe(409);
        expect(res.json<{ code: string }>().code).toBe(JobStateErrorCode.AlreadyRunning);
        const after = await app.inject({ method: 'GET', url: `/api/jobs/${id}` });
        expect(after.json<{ data: { name: string } }>().data.name).toBe('Test Backup Job');
      });

      it('updates an idle job', async () => {
        const id = await createJob();
        const res = await app.inject({
          method: 'PUT',
          url: `/api/jobs/${id}?ifIdle=1`,
          payload: { name: 'Replaced' },
        });
        expect(res.statusCode).toBe(200);
      });

      it('without ?ifIdle a running job is still editable (app toggle)', async () => {
        const id = await createJob();
        vi.spyOn(app.syncEngine, 'getRunningJobs').mockReturnValue([id]);
        const res = await app.inject({
          method: 'PUT',
          url: `/api/jobs/${id}`,
          payload: { enabled: false },
        });
        expect(res.statusCode).toBe(200);
      });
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

    // SVC-10: deleting mid-run must stop the run first, not pull the rows out
    // from under a still-copying executor.
    it('cancels and waits for a running run before deleting (SVC-10)', async () => {
      const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const src = mkdtempSync(join(tmpdir(), 'sv-jobdel-src-'));
      const dst = mkdtempSync(join(tmpdir(), 'sv-jobdel-dst-'));
      try {
        for (let i = 0; i < 200; i++) writeFileSync(join(src, `f${i}.txt`), `${i}`);
        const created = (
          await app.inject({
            method: 'POST',
            url: '/api/jobs',
            payload: makeJobPayload({
              source: { type: 'local', path: src },
              destination: { type: 'local', path: dst },
            }),
          })
        ).json<{ data: { id: string } }>().data;
        const run = await app.inject({ method: 'POST', url: `/api/jobs/${created.id}/run` });
        expect(run.statusCode).toBe(202);

        const res = await app.inject({ method: 'DELETE', url: `/api/jobs/${created.id}` });

        expect(res.statusCode).toBe(204);
        expect(app.syncEngine.getRunningJobs()).not.toContain(created.id);
        expect(app.repos.jobs.findById(created.id)).toBeNull();
      } finally {
        rmSync(src, { recursive: true, force: true });
        rmSync(dst, { recursive: true, force: true });
      }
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

    // Review 2026-11-12 #47: Start right after Stop. The cancelled run has
    // not let go yet; the answer says so with its own code and the history
    // gets no "Übersprungen" row. A real duplicate start keeps both.
    it('answers 409 JOB_STOPPING while the cancelled run lets go, 409 JOB_ALREADY_RUNNING for a duplicate', async () => {
      const created = (
        await app.inject({ method: 'POST', url: '/api/jobs', payload: makeJobPayload() })
      ).json<{ data: { id: string } }>().data;
      // Hold the run at its drive probe.
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      app.syncEngine.useRootProber(async () => {
        await gate;
        return { unreachable: [], isReachable: () => true };
      });
      const run = (url: string): Promise<{ statusCode: number; json<T>(): T }> =>
        app.inject({ method: 'POST', url });
      const skippedRows = (): number =>
        app.repos.runs.findByJobId(created.id).filter((r) => r.status === RunStatus.Skipped).length;

      expect((await run(`/api/jobs/${created.id}/run`)).statusCode).toBe(202);

      const duplicate = await run(`/api/jobs/${created.id}/run`);
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json<{ code?: string }>().code).toBe('JOB_ALREADY_RUNNING');
      expect(skippedRows()).toBe(1);

      // A cancel during the drive probe frees the job at once (a984c8f), so
      // over HTTP the "still stopping" window cannot be held open. The engine
      // side of that window is covered in sync-engine-service.run-control.spec
      // (#47); this checks how the route answers it.
      expect((await run(`/api/jobs/${created.id}/cancel`)).statusCode).toBe(200);
      const realRunJob = app.syncEngine.runJob.bind(app.syncEngine);
      const spy = vi.spyOn(app.syncEngine, 'runJob').mockImplementationOnce(() => {
        throw new JobStateError(
          `Job "${created.id}" is still stopping — try again in a moment`,
          JobStateErrorCode.Stopping,
        );
      });
      const stopping = await run(`/api/jobs/${created.id}/run`);
      expect(stopping.statusCode).toBe(409);
      expect(stopping.json<{ code?: string }>().code).toBe('JOB_STOPPING');
      expect(skippedRows()).toBe(1);
      spy.mockImplementation(realRunJob);

      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await run(`/api/jobs/${created.id}/run`)).statusCode).toBe(202);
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

  // ── H1 (audit v0.4.2): credential redaction on responses ────────────────
  describe('credential redaction (H1)', () => {
    // The API refuses FTP / SFTP jobs and the schemas are gone (field
    // feedback 2026-12), so a job with credentials exists only as a row
    // written before: inserted here with raw SQL. Its location is read as
    // `unsupported`, and nothing of the connection reaches a response.
    const SFTP_DEST = {
      type: 'sftp',
      host: 'sftp.example.com',
      port: 22,
      username: 'alice',
      password: 'super-secret-password-123',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAA...\n-----END OPENSSH PRIVATE KEY-----',
      path: '/backups',
    };

    function createLegacySftpJob(): string {
      const id = 'legacy-sftp-job';
      app.db
        .prepare(
          `INSERT INTO jobs (id, name, description, type, source, destination, triggers, filters, options, enabled, created_at, updated_at)
           VALUES (?, 'Legacy SFTP Job', NULL, 'backup', ?, ?, '[]', '{}', '{"conflictStrategy":"newer-wins","deleteOrphans":false}', 1, 1, 1)`,
        )
        .run(id, JSON.stringify({ type: 'local', path: '/tmp/src' }), JSON.stringify(SFTP_DEST));
      return id;
    }

    function expectNoCredentials(text: string): void {
      expect(text).not.toContain('super-secret-password-123');
      expect(text).not.toContain('PRIVATE KEY');
      expect(text).not.toContain('alice');
    }

    it('GET /api/jobs lists the job without credentials', async () => {
      createLegacySftpJob();

      const res = await app.inject({ method: 'GET', url: '/api/jobs' });
      const body = res.json<{ data: Array<{ destination: unknown }> }>();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]?.destination).toEqual({ type: 'unsupported', adapter: 'sftp' });
      expectNoCredentials(res.body);
    });

    it('GET /api/jobs/:id answers without credentials, every time', async () => {
      const id = createLegacySftpJob();

      for (let i = 0; i < 3; i++) {
        const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}` });
        expect(res.statusCode).toBe(200);
        expectNoCredentials(res.body);
      }
    });

    it('reading never rewrites the stored row', async () => {
      const id = createLegacySftpJob();

      await app.inject({ method: 'GET', url: `/api/jobs/${id}` });
      await app.inject({ method: 'GET', url: '/api/jobs' });

      const row = app.db.prepare('SELECT destination FROM jobs WHERE id = ?').get(id) as {
        destination: string;
      };
      expect(JSON.parse(row.destination)).toEqual(SFTP_DEST);
    });
  });

  // B2 (audit v0.4.2): save-then-fail-at-run trap closed at the API
  describe('non-local-adapter gate (B2)', () => {
    it('POST /api/jobs with FTP destination returns 400 adapter-not-wired', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: {
          name: 'FTP Backup',
          description: '',
          type: 'backup',
          source: { type: 'local', path: '/tmp/src' },
          destination: {
            type: 'ftp',
            host: 'ftp.example.com',
            port: 21,
            username: 'u',
            password: 'p',
            path: '/',
            secure: false,
          },
          triggers: [],
          filters: {},
          options: {
            conflictStrategy: 'newer-wins',
            deleteOrphans: false,
          },
          enabled: true,
        },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string; code: string; field: string; adapter: string }>();
      expect(body.code).toBe('adapter-not-wired');
      expect(body.field).toBe('destination');
      expect(body.adapter).toBe('ftp');
      // The CLI's `import` prints this sentence per entry: it names the type.
      expect(body.error).toContain('"ftp"');
      expect(body.error).toContain('not supported');
    });

    // An entry of an export file written by an older version, exactly as the
    // CLI's `import` posts it (id, timestamps and all): refused with the same
    // sentence, not a bare "Validation failed".
    it('POST /api/jobs with an exported FTP job entry answers the same 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: {
          id: 'old-id',
          name: 'Old FTP export',
          type: 'backup',
          enabled: true,
          source: {
            type: 'ftp',
            host: 'h',
            port: 21,
            username: 'u',
            password: '***',
            path: '/',
            secure: false,
          },
          destination: { type: 'local', path: '/tmp/dst' },
          triggers: [],
          filters: {},
          options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
          createdAt: 1,
          updatedAt: 1,
        },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json<{ error: string; code: string; field: string }>();
      expect(body.code).toBe('adapter-not-wired');
      expect(body.field).toBe('source');
      expect(body.error).toContain('"ftp"');
    });

    it('POST /api/jobs with SFTP source returns 400 adapter-not-wired (field=source)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: {
          name: 'SFTP Source',
          description: '',
          type: 'backup',
          source: {
            type: 'sftp',
            host: 'sftp.example.com',
            port: 22,
            username: 'u',
            password: 'p',
            path: '/',
          },
          destination: { type: 'local', path: '/tmp/dest' },
          triggers: [],
          filters: {},
          options: {
            conflictStrategy: 'newer-wins',
            deleteOrphans: false,
          },
          enabled: true,
        },
      });
      expect(res.statusCode).toBe(400);
      const body = res.json<{ code: string; field: string; adapter: string }>();
      expect(body.code).toBe('adapter-not-wired');
      expect(body.field).toBe('source');
      expect(body.adapter).toBe('sftp');
    });

    it('PUT /api/jobs/:id rejects a change to a non-local adapter', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      const id = created.json<{ data: { id: string } }>().data.id;

      const res = await app.inject({
        method: 'PUT',
        url: `/api/jobs/${id}`,
        payload: {
          destination: {
            type: 'ftp',
            host: 'ftp.example.com',
            port: 21,
            username: 'u',
            password: 'p',
            path: '/',
            secure: false,
          },
        },
      });

      expect(res.statusCode).toBe(400);
      const body = res.json<{ code: string }>();
      expect(body.code).toBe('adapter-not-wired');
    });

    it('allows local-to-local (baseline)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      expect(res.statusCode).toBe(201);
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
