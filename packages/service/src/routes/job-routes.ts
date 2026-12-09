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
  ROOT_UNREACHABLE_CODE,
} from '@syncvault/core';
import type { Location } from '@syncvault/core';
import { redactJobSecrets, redactJobListSecrets } from '../redact-job.js';
import { JobStateError, JobStateErrorCode } from '../services/job-state-error.js';
import {
  COMPARE_PREVIEW_TIMEOUT_MS,
  RATE_LIMIT_COMPARE_MAX,
  RATE_LIMIT_RUN_MAX,
  RATE_LIMIT_WINDOW_MS,
} from '../constants.js';
import { logRouteError } from '../logger.js';
import { keepUndoRequested } from './keep-undo.js';
import {
  onSilentDrive,
  probePolicyDrives,
  rawJobLocalPaths,
  rootUnreachableBody,
} from './policy-drives.js';
import { jobWatchOnShareRefusal } from './watch-on-share.js';

/**
 * B2 (audit v0.4.2) / field feedback 2026-12: a job may name local folders
 * only. The FTP / SFTP adapters are gone and so are their schemas, so Zod
 * alone would answer an old export file or script with a bare "Validation
 * failed". This answers first, from the raw body, with a sentence that says
 * what is wrong — the CLI's `import` prints it per entry — and the code the
 * app maps to its own message. A job STORED with such a location is read as
 * `unsupported` and refused when it runs (`LOCATION_TYPE_UNSUPPORTED`).
 */
function removedLocationType(
  body: unknown,
): { field: 'source' | 'destination'; type: string } | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  for (const field of ['source', 'destination'] as const) {
    const location: unknown = (body as Record<string, unknown>)[field];
    if (typeof location !== 'object' || location === null) continue;
    const type: unknown = (location as Record<string, unknown>)['type'];
    if (typeof type === 'string' && type !== 'local') return { field, type };
  }
  return undefined;
}

function rejectNonLocalLocation(
  reply: FastifyReply,
  removed: { field: 'source' | 'destination'; type: string },
): FastifyReply {
  return reply.status(400).send({
    error:
      `The ${removed.field} type "${removed.type}" is not supported (FTP and SFTP were removed). ` +
      'Choose a local folder or a mapped network drive.',
    code: 'adapter-not-wired',
    field: removed.field,
    adapter: removed.type,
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

/**
 * Review 2026-11-12 #0: the job's folders are canonicalised synchronously by
 * the schema refine and the overlap check. Ask their drives first; the field
 * of one that does not reply, or undefined. (Returns no reply: a Fastify
 * reply is thenable, so awaiting one from an async helper yields undefined.)
 */
async function silentDriveField(
  app: FastifyInstance,
  locations: Array<{ field: 'source' | 'destination'; path: string }>,
): Promise<'source' | 'destination' | undefined> {
  if (locations.length === 0) return undefined;
  const drives = await probePolicyDrives(
    app,
    locations.map((l) => l.path),
  );
  return locations.find((l) => onSilentDrive(drives, l.path))?.field;
}

/**
 * Review 2026-11-12 #10: how a refused preview answers. The run's own refusal
 * messages name absolute paths; the client gets a fixed text and the code
 * (global error-handler rule), the UI words it in the user's language.
 */
const COMPARE_REFUSALS: Record<string, { status: number; error: string }> = {
  [ROOT_UNREACHABLE_CODE]: { status: 409, error: 'A drive of this job does not answer' },
  RUN_DESTINATION_UNREACHABLE: { status: 409, error: 'The destination is not reachable' },
  PATH_NOT_ALLOWED: { status: 403, error: 'A folder of this job is not allowed' },
  PATH_TRAVERSAL: { status: 403, error: 'A folder of this job is not allowed' },
  [SYNC_ROOTS_OVERLAP_CODE]: { status: 400, error: 'Source and destination are nested' },
};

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
      const removed = removedLocationType(request.body);
      if (removed !== undefined) return rejectNonLocalLocation(reply, removed);

      const silentField = await silentDriveField(app, rawJobLocalPaths(request.body));
      if (silentField !== undefined) {
        return reply.status(409).send(rootUnreachableBody('job', silentField));
      }

      // Review C1/D1: a watcher is never put on a share — say so at save.
      const watchOnShare = await jobWatchOnShareRefusal(request.body);
      if (watchOnShare !== undefined) return reply.status(400).send(watchOnShare);

      const parsed = CreateJobBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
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
  // Field feedback 2026-12 (WP5): `?ifIdle=1` refuses (409 already-running)
  // while the job runs — `syncvault import --replace` rewrites the whole job
  // and must not do that under a running run. Without it a running job stays
  // editable (the app disables / renames it).
  app.put<{ Params: IdParams; Body: UpdateJobBody; Querystring: { ifIdle?: string } }>(
    '/jobs/:id',
    async (request, reply) => {
      const existing = repos.jobs.findById(request.params.id);
      if (!existing) {
        return reply.status(404).send({ error: 'Job not found' });
      }

      const removed = removedLocationType(request.body);
      if (removed !== undefined) return rejectNonLocalLocation(reply, removed);

      // #0: a changed root is compared with the kept one (overlap check), so
      // both drives are asked — only when a root changes at all.
      const changed = rawJobLocalPaths(request.body);
      if (changed.length > 0) {
        const kept = rawJobLocalPaths(existing).filter(
          (l) => !changed.some((c) => c.field === l.field),
        );
        const silentField = await silentDriveField(app, [...changed, ...kept]);
        if (silentField !== undefined) {
          return reply.status(409).send(rootUnreachableBody('job', silentField));
        }
      }

      const watchOnShare = await jobWatchOnShareRefusal(request.body, existing);
      if (watchOnShare !== undefined) return reply.status(400).send(watchOnShare);

      const parsed = UpdateJobBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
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

      // Checked last, after every await: nothing can start the job between this
      // check and the write.
      if (request.query.ifIdle === '1' && syncEngine.getRunningJobs().includes(existing.id)) {
        return reply.status(409).send({
          error: 'The job is running — try again when it has finished',
          code: JobStateErrorCode.AlreadyRunning,
        });
      }

      const updated = repos.jobs.update(request.params.id, parsed.data);

      // Re-register with scheduler
      // #158: an edit that leaves the job enabled keeps a planned follow-up.
      syncEngine.removeJobFromScheduler(updated.id, { keepFollowUp: updated.enabled });
      if (updated.enabled) {
        syncEngine.addJobToScheduler(updated);
      }
      syncEngine.notifyOwnerUpdated(updated.id, 'job', updated.enabled);

      return reply.send({ data: redactJobSecrets(updated) });
    },
  );

  // ── DELETE /jobs/:id ──────────────────────────────────────────────────
  app.delete<{ Params: IdParams; Querystring: { keepUndo?: string } }>(
    '/jobs/:id',
    async (request, reply) => {
      const existing = repos.jobs.findById(request.params.id);
      if (!existing) {
        return reply.status(404).send({ error: 'Job not found' });
      }

      // SVC-10: cancel a running run and wait for it before the rows go, and
      // take the job's undo-trash files with it (see SyncEngineService.deleteJob).
      // #46 follow-up: a builder save that changes the kind (APP-10) keeps the
      // previous versions in the undo trash restorable.
      const outcome = await syncEngine.deleteJob(existing.id, undefined, {
        keepUndo: keepUndoRequested(request.query),
      });
      if (outcome === 'still-running') {
        return reply.status(409).send({
          error: 'The job is still stopping — try again in a moment',
          code: JobStateErrorCode.AlreadyRunning,
        });
      }
      return reply.status(204).send();
    },
  );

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

  // ── GET /jobs/:id/compare ─────────────────────────────────────────────
  // Review 2026-11-12 #10: the plan the next run would execute — same scan,
  // same diff, same refusals — and nothing executed. Ends when the client
  // goes away, after COMPARE_PREVIEW_TIMEOUT_MS or when the engine stops.
  app.get<{ Params: IdParams }>(
    '/jobs/:id/compare',
    { config: { rateLimit: { max: RATE_LIMIT_COMPARE_MAX, timeWindow: RATE_LIMIT_WINDOW_MS } } },
    async (request, reply) => {
      if (!repos.jobs.findById(request.params.id)) {
        return reply.status(404).send({ error: 'Job not found', code: 'job-not-found' });
      }
      const clientGone = new AbortController();
      const onClose = (): void => {
        if (!reply.raw.writableEnded) clientGone.abort();
      };
      reply.raw.on('close', onClose);
      const timeout = AbortSignal.timeout(COMPARE_PREVIEW_TIMEOUT_MS);
      const signal = AbortSignal.any([clientGone.signal, timeout]);
      try {
        const outcome = await syncEngine.previewJob(request.params.id, signal);
        switch (outcome.kind) {
          case 'planned':
            return reply.send({ data: outcome.preview });
          case 'not-found':
            return reply.status(404).send({ error: 'Job not found', code: 'job-not-found' });
          case 'refused': {
            const known = outcome.code === undefined ? undefined : COMPARE_REFUSALS[outcome.code];
            return reply.status(known?.status ?? 400).send({
              error: known?.error ?? 'This job cannot be previewed',
              code: known === undefined ? 'compare-refused' : outcome.code,
            });
          }
          case 'aborted':
            break;
        }
      } catch (err: unknown) {
        if (!signal.aborted) {
          // A scan failure names the folder in its message: log it here,
          // send only the errno code.
          logRouteError(app.log, 'Job compare failed', { err, jobId: request.params.id });
          const cause = err instanceof Error ? err.cause : undefined;
          const errno =
            (cause as NodeJS.ErrnoException | undefined)?.code ??
            (err as NodeJS.ErrnoException).code;
          return reply.status(409).send({
            error: 'A folder of this job could not be read',
            code: 'scan-failed',
            ...(errno === undefined ? {} : { errno }),
          });
        }
      } finally {
        reply.raw.off('close', onClose);
      }
      if (timeout.aborted) {
        return reply
          .status(504)
          .send({ error: 'The comparison took too long', code: 'compare-timeout' });
      }
      // The client left (or the service is stopping): nobody to answer.
      return reply.status(503).send({ error: 'Comparison stopped', code: 'compare-aborted' });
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
