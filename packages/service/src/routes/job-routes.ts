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
} from '@syncvault/core';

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
  app.get('/jobs', async (_request: FastifyRequest, reply: FastifyReply) => {
    const jobs = repos.jobs.findAll();
    return reply.send({ data: jobs });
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

      const job = repos.jobs.create(parsed.data);
      syncEngine.addJobToScheduler(job);
      return reply.status(201).send({ data: job });
    },
  );

  // ── GET /jobs/:id ─────────────────────────────────────────────────────
  app.get<{ Params: IdParams }>('/jobs/:id', async (request, reply) => {
    const job = repos.jobs.findById(request.params.id);
    if (!job) {
      return reply.status(404).send({ error: 'Job not found' });
    }
    return reply.send({ data: job });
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

    const updated = repos.jobs.update(request.params.id, parsed.data);

    // Re-register with scheduler
    syncEngine.removeJobFromScheduler(updated.id);
    if (updated.enabled) {
      syncEngine.addJobToScheduler(updated);
    }

    return reply.send({ data: updated });
  });

  // ── DELETE /jobs/:id ──────────────────────────────────────────────────
  app.delete<{ Params: IdParams }>('/jobs/:id', async (request, reply) => {
    const existing = repos.jobs.findById(request.params.id);
    if (!existing) {
      return reply.status(404).send({ error: 'Job not found' });
    }

    syncEngine.removeJobFromScheduler(existing.id);
    repos.jobs.delete(request.params.id);
    return reply.status(204).send();
  });

  // ── POST /jobs/:id/run ────────────────────────────────────────────────
  app.post<{ Params: IdParams }>(
    '/jobs/:id/run',
    { config: { rateLimit: { max: 20, timeWindow: 60_000 } } },
    async (request, reply) => {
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
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(500).send({ error: message });
      }
    },
  );

  // ── POST /jobs/:id/cancel ─────────────────────────────────────────────
  app.post<{ Params: IdParams }>('/jobs/:id/cancel', async (request, reply) => {
    try {
      syncEngine.cancelJob(request.params.id);
      return reply.send({ data: { cancelled: true } });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('not running')) {
        return reply.status(409).send({ error: message });
      }
      return reply.status(500).send({ error: message });
    }
  });

  // ── POST /jobs/:id/pause ──────────────────────────────────────────────
  app.post<{ Params: IdParams }>('/jobs/:id/pause', async (request, reply) => {
    try {
      syncEngine.pauseJob(request.params.id);
      return reply.send({ data: { paused: true } });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('not running')) {
        return reply.status(409).send({ error: message });
      }
      return reply.status(500).send({ error: message });
    }
  });

  // ── POST /jobs/:id/resume ─────────────────────────────────────────────
  app.post<{ Params: IdParams }>('/jobs/:id/resume', async (request, reply) => {
    try {
      const runId = syncEngine.resumeJob(request.params.id);
      return reply.status(202).send({ data: { runId } });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('No paused run') || message.includes('already running')) {
        return reply.status(409).send({ error: message });
      }
      return reply.status(500).send({ error: message });
    }
  });
}
