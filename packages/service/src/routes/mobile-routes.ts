// ---------------------------------------------------------------------------
// SyncVault — Mobile Companion API Routes
// Optimized for mobile clients: smaller payloads, no full job config.
// Uses the same bearer token auth as the main API.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Run } from '@syncvault/core';
import { JobStateError } from '../services/job-state-error.js';

// ---------------------------------------------------------------------------
// Param interfaces
// ---------------------------------------------------------------------------

interface IdParams {
  id: string;
}

// ---------------------------------------------------------------------------
// Response types (lightweight for mobile)
// ---------------------------------------------------------------------------

interface MobileJobSummary {
  id: string;
  name: string;
  type: string;
  lastRun: number | null;
  nextRun: number | null;
}

interface MobileNotification {
  id: string;
  type: 'job:started' | 'job:finished' | 'job:error' | 'workflow:finished';
  /** The job's id, or the workflow's for `workflow:finished`. */
  jobId: string;
  runId: string;
  message: string;
  timestamp: number;
}

// ---------------------------------------------------------------------------
// In-memory notification store (last 24h)
// ---------------------------------------------------------------------------

const notifications: MobileNotification[] = [];
const MAX_NOTIFICATIONS = 200;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export function addMobileNotification(notification: MobileNotification): void {
  notifications.push(notification);

  // Trim old notifications beyond the max
  if (notifications.length > MAX_NOTIFICATIONS) {
    notifications.splice(0, notifications.length - MAX_NOTIFICATIONS);
  }
}

export function clearMobileNotifications(): void {
  notifications.length = 0;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function mobileRoutes(app: FastifyInstance): void {
  const repos = app.repos;
  const syncEngine = app.syncEngine;

  // Wire up sync engine events to mobile notifications
  syncEngine.on('job:started', ({ jobId, runId }) => {
    const job = repos.jobs.findById(jobId);
    addMobileNotification({
      id: randomUUID(),
      type: 'job:started',
      jobId,
      runId,
      message: `Job "${job?.name ?? jobId}" started`,
      timestamp: Date.now(),
    });
  });

  syncEngine.on('job:finished', ({ jobId, runId, status }) => {
    const job = repos.jobs.findById(jobId);
    addMobileNotification({
      id: randomUUID(),
      type: 'job:finished',
      jobId,
      runId,
      message: `Job "${job?.name ?? jobId}" finished with status: ${status}`,
      timestamp: Date.now(),
    });
  });

  syncEngine.on('job:error', ({ jobId, runId, error }) => {
    const job = repos.jobs.findById(jobId);
    addMobileNotification({
      id: randomUUID(),
      type: 'job:error',
      jobId,
      runId,
      message: `Job "${job?.name ?? jobId}" failed: ${error}`,
      timestamp: Date.now(),
    });
  });

  // 0.10.4: a Sicherung sends no job:* events — this is its one notification.
  syncEngine.on('workflow:finished', ({ workflowId, runId, status }) => {
    const workflow = repos.workflows.findById(workflowId);
    addMobileNotification({
      id: randomUUID(),
      type: 'workflow:finished',
      jobId: workflowId,
      runId,
      message: `Sicherung "${workflow?.name ?? workflowId}" finished with status: ${status}`,
      timestamp: Date.now(),
    });
  });

  // ── GET /mobile/status ────────────────────────────────────────────────
  // Returns lightweight service status + active jobs.
  app.get('/mobile/status', async (_request: FastifyRequest, reply: FastifyReply) => {
    // Jobs only, matched to `totalJobs` below — and to the rest of this API
    // surface, which can neither list (`GET /mobile/jobs`) nor start
    // (`POST /mobile/jobs/:id/run`) a workflow. Counting workflow runs here
    // let `activeJobs` exceed `totalJobs` and put ids in `runningJobIds` that
    // no other mobile endpoint can resolve.
    const runningJobs = syncEngine.getRunningJobs();
    const allJobs = repos.jobs.findAll();

    return reply.send({
      data: {
        status: 'ok',
        version: '0.1.0',
        uptime: process.uptime(),
        activeJobs: runningJobs.length,
        totalJobs: allJobs.length,
        runningJobIds: runningJobs,
      },
    });
  });

  // ── GET /mobile/jobs ──────────────────────────────────────────────────
  // Returns simplified job list (id, name, type, lastRun, nextRun).
  app.get('/mobile/jobs', async (_request: FastifyRequest, reply: FastifyReply) => {
    const jobs = repos.jobs.findAll();

    const summaries: MobileJobSummary[] = jobs.map((job) => {
      // The job's last REAL run: a newer skipped row (a trigger that found it
      // busy) is not when the job last ran (final review I-5).
      const lastRun: Run | null = repos.runs.findLatestByOwner({ jobId: job.id });

      return {
        id: job.id,
        name: job.name,
        type: job.type,
        lastRun: lastRun?.startedAt ?? null,
        nextRun: null, // Would be computed from scheduler; null for now
      };
    });

    return reply.send({ data: summaries });
  });

  // ── POST /mobile/jobs/:id/run ─────────────────────────────────────────
  // Trigger a job remotely.
  app.post<{ Params: IdParams }>(
    '/mobile/jobs/:id/run',
    async (request: FastifyRequest<{ Params: IdParams }>, reply: FastifyReply) => {
      const job = repos.jobs.findById(request.params.id);
      if (!job) {
        return reply.status(404).send({ error: 'Job not found' });
      }

      try {
        const runId = syncEngine.runJob(request.params.id);
        if (!runId) {
          return reply.status(409).send({ error: `Job "${request.params.id}" is already running` });
        }
        return reply.status(202).send({ data: { runId } });
      } catch (err: unknown) {
        // A precondition (engine stopping, previous run still stopping), not
        // a crash — as in POST /jobs/:id/run.
        if (err instanceof JobStateError) {
          return reply.status(409).send({ error: err.message, code: err.code });
        }
        // Don't leak err.message — a path-policy / fs error embeds absolute
        // paths. Log full, return generic + errno code.
        app.log.error({ err, jobId: request.params.id }, 'Mobile job run failed');
        const code = (err as NodeJS.ErrnoException).code;
        return reply.status(500).send({ error: 'Job run failed', code });
      }
    },
  );

  // ── GET /mobile/notifications ─────────────────────────────────────────
  // Returns recent events from the last 24 hours.
  app.get('/mobile/notifications', async (_request: FastifyRequest, reply: FastifyReply) => {
    const cutoff = Date.now() - TWENTY_FOUR_HOURS_MS;
    const recent = notifications.filter((n) => n.timestamp >= cutoff);

    return reply.send({
      data: recent,
      count: recent.length,
    });
  });
}
