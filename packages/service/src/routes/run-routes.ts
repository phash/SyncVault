// ---------------------------------------------------------------------------
// SyncVault — Run & Log Routes
// ---------------------------------------------------------------------------

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { resolveAllowedRootsForSync, resolveSafePath } from '@syncvault/core';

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

      // SEC (review B1): validate both paths against the path policy before
      // touching the filesystem. An attacker who edits the DB directly
      // (or a corrupted undo row) should not be able to trick the restore
      // path into writing outside the allowlist.
      const allowedRoots = resolveAllowedRootsForSync(
        repos.settings.get('file_path_allowed_roots'),
      );
      try {
        resolveSafePath(item.originalPath, { allowedRoots });
        resolveSafePath(item.backupPath, { allowedRoots });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Path not allowed';
        app.log.error({ err, item }, 'Undo restore path policy violation');
        return reply.status(403).send({ error: msg });
      }

      // Verify the backup file still exists. If it was manually deleted (or
      // retention cleanup already reclaimed it) there is nothing to restore —
      // drop the stale DB row so the UI is consistent and return 410.
      try {
        await fs.access(item.backupPath);
      } catch {
        repos.undo.delete(item.id);
        return reply.status(410).send({ error: 'Backup file no longer exists' });
      }

      // Make sure the parent directory of originalPath exists. The original
      // file may have been inside a directory that was itself deleted since.
      try {
        await fs.mkdir(path.dirname(item.originalPath), { recursive: true });
      } catch (err) {
        app.log.error({ err, item }, 'Undo restore: mkdir parent failed');
        return reply.status(500).send({
          error: 'Restore failed',
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      // Rename the backup back over the original path. Cross-device rename
      // fails with EXDEV on POSIX / `EXDEV`-like on Windows when trash lives
      // on a different volume than the source — fall back to copy + unlink.
      try {
        await fs.rename(item.backupPath, item.originalPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EXDEV') {
          try {
            await fs.copyFile(item.backupPath, item.originalPath);
            await fs.unlink(item.backupPath);
          } catch (copyErr) {
            app.log.error({ err: copyErr, item }, 'Undo restore: cross-device copy failed');
            return reply.status(500).send({
              error: 'Restore failed',
              detail: copyErr instanceof Error ? copyErr.message : String(copyErr),
            });
          }
        } else {
          app.log.error({ err, item }, 'Undo restore: rename failed');
          return reply.status(500).send({
            error: 'Restore failed',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Only delete the DB row AFTER the filesystem operation succeeded —
      // otherwise a mid-operation crash would leave the file in the trash
      // with no record of where it belonged.
      repos.undo.delete(item.id);

      return reply.send({ data: { restored: true, item } });
    },
  );
}
