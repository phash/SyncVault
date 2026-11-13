// ---------------------------------------------------------------------------
// SyncVault — Job Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  LocationSchema,
  TriggerSchema,
  FileFilterSchema,
  JobOptionsSchema,
  JobTypeSchema,
  findSyncRootOverlap,
  describeOverlap,
  SYNC_ROOTS_OVERLAP_CODE,
} from '@syncvault/core';
import type { Location } from '@syncvault/core';
import { redactJobSecrets, redactJobListSecrets } from '../redact-job.js';
import { JobStateError, JobStateErrorCode } from '../services/job-state-error.js';
import { RATE_LIMIT_RUN_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';
import { logRouteError } from '../logger.js';

/**
 * B2 (audit v0.4.2): FTP/SFTP/S3/OneDrive adapters exist and are unit-tested,
 * but the `SyncEngineService` currently hard-codes the sync-engine read/write
 * loops to local file-system paths only. Creating a job with a non-local
 * source or destination is therefore a "save now, fail at first run" trap.
 *
 * Until the adapters are wired into the sync engine (a sizable refactor
 * touching FileScanner, DiffCalculator, SyncExecutor, and the resume /
 * dedup paths), reject non-local jobs at the API boundary with a clear
 * error so the UI can render a 400 next to the dropdown instead of creating
 * a job that silently errors on every schedule tick. The same guard in the
 * engine (`sync-engine-service.ts:625-642`) stays as a second line of
 * defense for any row that slips through (legacy installs, direct DB edits,
 * future refactor mistakes).
 */
function rejectNonLocalLocation(
  reply: FastifyReply,
  which: 'source' | 'destination',
  type: string,
): FastifyReply {
  return reply.status(400).send({
    error:
      `Adapter "${type}" is not yet wired into the sync engine. ` +
      `Only local ${which}s are currently supported. ` +
      'Remove the adapter or change to "local" to save this job.',
    code: 'adapter-not-wired',
    field: which,
    adapter: type,
  });
}

/**
 * ENG-1: refuse a job whose source and destination are the same folder or
 * nested. With the destination containing the source, a mirror listed the
 * source files as destination "orphans" and deleted them; the other way round
 * every run copied the previous copy into itself. Canonical comparison
 * (symlinks / junctions resolved), shared with the engine's run-time check.
 * Returns the reply when refused, `undefined` when the roots are fine.
 */
function rejectOverlappingRoots(
  reply: FastifyReply,
  source: Location,
  destination: Location,
): FastifyReply | undefined {
  if (source.type !== 'local' || destination.type !== 'local') return undefined;
  const overlap = findSyncRootOverlap(source.path, destination.path);
  if (overlap === undefined) return undefined;
  return reply.status(400).send({
    error: describeOverlap(overlap),
    code: SYNC_ROOTS_OVERLAP_CODE,
    field: 'destination',
    overlap,
  });
}

// ---------------------------------------------------------------------------
// Request schemas
// ---------------------------------------------------------------------------

const CreateJobBodySchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  type: JobTypeSchema,
  source: LocationSchema,
  destination: LocationSchema,
  triggers: z.array(TriggerSchema).default([]),
  filters: FileFilterSchema.default({}),
  options: JobOptionsSchema,
  enabled: z.boolean().default(true),
});

const UpdateJobBodySchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  type: JobTypeSchema.optional(),
  source: LocationSchema.optional(),
  destination: LocationSchema.optional(),
  triggers: z.array(TriggerSchema).optional(),
  filters: FileFilterSchema.optional(),
  options: JobOptionsSchema.optional(),
  enabled: z.boolean().optional(),
});

type CreateJobBody = z.infer<typeof CreateJobBodySchema>;
type UpdateJobBody = z.infer<typeof UpdateJobBodySchema>;

interface IdParams {
  id: string;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function jobRoutes(app: FastifyInstance): void {
  const repos = app.repos;
  const syncEngine = app.syncEngine;

  // ── GET /jobs ─────────────────────────────────────────────────────────
  // H1 (audit v0.4.2): source/destination credentials are scrubbed from
  // every response. Job execution reads the unredacted copy from the DB.
  app.get('/jobs', async (_request: FastifyRequest, reply: FastifyReply) => {
    const jobs = repos.jobs.findAll();
    return reply.send({ data: redactJobListSecrets(jobs) });
  });

  // ── POST /jobs ────────────────────────────────────────────────────────
  app.post(
    '/jobs',
    async (request: FastifyRequest<{ Body: CreateJobBody }>, reply: FastifyReply) => {
      const parsed = CreateJobBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
      }

      if (parsed.data.source.type !== 'local') {
        return rejectNonLocalLocation(reply, 'source', parsed.data.source.type);
      }
      if (parsed.data.destination.type !== 'local') {
        return rejectNonLocalLocation(reply, 'destination', parsed.data.destination.type);
      }
      const overlapping = rejectOverlappingRoots(
        reply,
        parsed.data.source,
        parsed.data.destination,
      );
      if (overlapping) return overlapping;

      const job = repos.jobs.create(parsed.data);
      syncEngine.addJobToScheduler(job);
      return reply.status(201).send({ data: redactJobSecrets(job) });
    },
  );

  // ── GET /jobs/:id ─────────────────────────────────────────────────────
  app.get<{ Params: IdParams }>('/jobs/:id', async (request, reply) => {
    const job = repos.jobs.findById(request.params.id);
    if (!job) {
      return reply.status(404).send({ error: 'Job not found' });
    }
    return reply.send({ data: redactJobSecrets(job) });
  });

  // ── PUT /jobs/:id ─────────────────────────────────────────────────────
  app.put<{ Params: IdParams; Body: UpdateJobBody }>('/jobs/:id', async (request, reply) => {
    const existing = repos.jobs.findById(request.params.id);
    if (!existing) {
      return reply.status(404).send({ error: 'Job not found' });
    }

    const parsed = UpdateJobBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: 'Validation failed',
        details: parsed.error.issues,
      });
    }

    if (parsed.data.source && parsed.data.source.type !== 'local') {
      return rejectNonLocalLocation(reply, 'source', parsed.data.source.type);
    }
    if (parsed.data.destination && parsed.data.destination.type !== 'local') {
      return rejectNonLocalLocation(reply, 'destination', parsed.data.destination.type);
    }
    // ENG-1: checked against the MERGED job, but only when a root changes —
    // a legacy job that already overlaps must stay editable (disable,
    // rename); the engine refuses to run it.
    if (parsed.data.source || parsed.data.destination) {
      const overlapping = rejectOverlappingRoots(
        reply,
        parsed.data.source ?? existing.source,
        parsed.data.destination ?? existing.destination,
      );
      if (overlapping) return overlapping;
    }

    const updated = repos.jobs.update(request.params.id, parsed.data);

    // Re-register with scheduler
    syncEngine.removeJobFromScheduler(updated.id);
    if (updated.enabled) {
      syncEngine.addJobToScheduler(updated);
    }
    syncEngine.notifyOwnerUpdated(updated.id, 'job', updated.enabled);

    return reply.send({ data: redactJobSecrets(updated) });
  });

  // ── DELETE /jobs/:id ──────────────────────────────────────────────────
  app.delete<{ Params: IdParams }>('/jobs/:id', async (request, reply) => {
    const existing = repos.jobs.findById(request.params.id);
    if (!existing) {
      return reply.status(404).send({ error: 'Job not found' });
    }

    // SVC-10: cancel a running run and wait for it before the rows go, and
    // take the job's undo-trash files with it (see SyncEngineService.deleteJob).
    const outcome = await syncEngine.deleteJob(existing.id);
    if (outcome === 'still-running') {
      return reply.status(409).send({
        error: 'The job is still stopping — try again in a moment',
        code: JobStateErrorCode.AlreadyRunning,
      });
    }
    return reply.status(204).send();
  });

  // ── POST /jobs/:id/run ────────────────────────────────────────────────
  app.post<{ Params: IdParams }>(
    '/jobs/:id/run',
    { config: { rateLimit: { max: RATE_LIMIT_RUN_MAX, timeWindow: RATE_LIMIT_WINDOW_MS } } },
    async (request, reply) => {
      const job = repos.jobs.findById(request.params.id);
      if (!job) {
        return reply.status(404).send({ error: 'Job not found' });
      }

      try {
        const runId = syncEngine.runJob(request.params.id);
        if (!runId) {
          return reply.status(409).send({
            error: `Job "${request.params.id}" is already running`,
            code: JobStateErrorCode.AlreadyRunning,
          });
        }
        return reply.status(202).send({ data: { runId } });
      } catch (err: unknown) {
        // e.g. ENGINE_STOPPED during shutdown, JOB_STOPPING right after a
        // cancel — a precondition, not a crash.
        if (err instanceof JobStateError) {
          return reply.status(409).send({ error: err.message, code: err.code });
        }
        // A path-policy / fs error here embeds absolute paths in err.message —
        // log it server-side, return only a generic message + errno code.
        logRouteError(app.log, 'Job run failed', { err, jobId: request.params.id });
        const code = (err as NodeJS.ErrnoException).code;
        return reply.status(500).send({ error: 'Job run failed', code });
      }
    },
  );

  // ── POST /jobs/:id/cancel ─────────────────────────────────────────────
  app.post<{ Params: IdParams }>('/jobs/:id/cancel', async (request, reply) => {
    try {
      syncEngine.cancelJob(request.params.id);
      return reply.send({ data: { cancelled: true } });
    } catch (err: unknown) {
      // Status is derived from the typed error CODE, not the message text, so
      // rewording the engine message can't silently turn a 409 into a 500.
      if (err instanceof JobStateError) {
        return reply.status(409).send({ error: err.message, code: err.code });
      }
      logRouteError(app.log, 'Job cancel failed', { err, jobId: request.params.id });
      const code = (err as NodeJS.ErrnoException).code;
      return reply.status(500).send({ error: 'Cancel failed', code });
    }
  });

  // ── POST /jobs/:id/pause ──────────────────────────────────────────────
  app.post<{ Params: IdParams }>('/jobs/:id/pause', async (request, reply) => {
    try {
      syncEngine.pauseJob(request.params.id);
      return reply.send({ data: { paused: true } });
    } catch (err: unknown) {
      if (err instanceof JobStateError) {
        return reply.status(409).send({ error: err.message, code: err.code });
      }
      logRouteError(app.log, 'Job pause failed', { err, jobId: request.params.id });
      const code = (err as NodeJS.ErrnoException).code;
      return reply.status(500).send({ error: 'Pause failed', code });
    }
  });

  // ── POST /jobs/:id/resume ─────────────────────────────────────────────
  app.post<{ Params: IdParams }>('/jobs/:id/resume', async (request, reply) => {
    try {
      const runId = syncEngine.resumeJob(request.params.id);
      return reply.status(202).send({ data: { runId } });
    } catch (err: unknown) {
      if (err instanceof JobStateError) {
        return reply.status(409).send({ error: err.message, code: err.code });
      }
      logRouteError(app.log, 'Job resume failed', { err, jobId: request.params.id });
      const code = (err as NodeJS.ErrnoException).code;
      return reply.status(500).send({ error: 'Resume failed', code });
    }
  });
}
