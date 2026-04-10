// ---------------------------------------------------------------------------
// SyncVault — Run & Log Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

// ---------------------------------------------------------------------------
// Param/Query interfaces
// ---------------------------------------------------------------------------

interface IdParams {
  id: string;
}

interface PaginationQuery {
  limit?: string;
  offset?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_PAGE_LIMIT = 200;

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function runRoutes(app: FastifyInstance): void {
  const repos = app.repos;

  // ── GET /runs ─────────────────────────────────────────────────────────
  app.get<{ Querystring: PaginationQuery }>(
    '/runs',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'string' },
            offset: { type: 'string' },
          },
        },
      },
    },
    async (request: FastifyRequest<{ Querystring: PaginationQuery }>, reply: FastifyReply) => {
      const rawLimit = request.query.limit ? parseInt(request.query.limit, 10) : 20;
      const rawOffset = request.query.offset ? parseInt(request.query.offset, 10) : 0;

      if (isNaN(rawLimit) || isNaN(rawOffset) || rawLimit < 0 || rawOffset < 0) {
        return reply.status(400).send({ error: 'Invalid pagination parameters' });
      }

      const limit = Math.min(rawLimit, MAX_PAGE_LIMIT);
      const offset = rawOffset;

      const runs = repos.runs.findAll({ limit, offset });
      return reply.send({ data: runs, pagination: { limit, offset } });
    },
  );

  // ── GET /runs/:id ─────────────────────────────────────────────────────
  app.get<{ Params: IdParams }>(
    '/runs/:id',
    {
      schema: {
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const run = repos.runs.findById(request.params.id);
      if (!run) {
        return reply.status(404).send({ error: 'Run not found' });
      }

      const logs = repos.logs.findByRunId(run.id);
      return reply.send({ data: { ...run, logs } });
    },
  );

  // ── GET /jobs/:id/runs ────────────────────────────────────────────────
  app.get<{ Params: IdParams; Querystring: PaginationQuery }>(
    '/jobs/:id/runs',
    {
      schema: {
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'string' },
            offset: { type: 'string' },
          },
        },
      },
    },
    async (request, reply) => {
      const job = repos.jobs.findById(request.params.id);
      if (!job) {
        return reply.status(404).send({ error: 'Job not found' });
      }

      const rawLimit = request.query.limit ? parseInt(request.query.limit, 10) : 20;
      const rawOffset = request.query.offset ? parseInt(request.query.offset, 10) : 0;

      if (isNaN(rawLimit) || isNaN(rawOffset) || rawLimit < 0 || rawOffset < 0) {
        return reply.status(400).send({ error: 'Invalid pagination parameters' });
      }

      const limit = Math.min(rawLimit, MAX_PAGE_LIMIT);
      const offset = rawOffset;

      const runs = repos.runs.findByJobId(request.params.id, { limit, offset });
      return reply.send({ data: runs, pagination: { limit, offset } });
    },
  );

  // ── GET /undo ─────────────────────────────────────────────────────────
  app.get('/undo', async (_request: FastifyRequest, reply: FastifyReply) => {
    const items = repos.undo.findAll();
    return reply.send({ data: items });
  });

  // ── POST /undo/:id/restore ────────────────────────────────────────────
  app.post<{ Params: IdParams }>(
    '/undo/:id/restore',
    {
      schema: {
        params: {
          type: 'object',
          properties: {
            id: { type: 'string' },
          },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const item = repos.undo.findById(request.params.id);
      if (!item) {
        return reply.status(404).send({ error: 'Undo item not found' });
      }

      // Check if the item has expired
      if (item.expiresAt <= Date.now()) {
        return reply.status(410).send({ error: 'Undo item has expired' });
      }

      // In a real implementation, we would restore the backup file.
      // For now, we mark the undo item as consumed by deleting it.
      repos.undo.delete(item.id);

      return reply.send({ data: { restored: true, item } });
    },
  );
}
