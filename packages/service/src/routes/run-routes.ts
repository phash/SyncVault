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
      const total = repos.runs.count();
      return reply.send({ data: runs, pagination: { limit, offset, total } });
    },
  );

  // ── GET /runs/:id ─────────────────────────────────────────────────────
  // Perf audit (2026-05) H3: the sync engine writes one log row per copied/
  // deleted file, so a large run can hold tens of thousands of rows. This
  // endpoint used to return all of them in a single synchronous query +
  // multi-MB JSON payload, blocking the event loop. Paginate like the list
  // endpoints (clamped to MAX_PAGE_LIMIT) and report the total so the UI can
  // page through.
  app.get<{ Params: IdParams; Querystring: PaginationQuery }>(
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
      const run = repos.runs.findById(request.params.id);
      if (!run) {
        return reply.status(404).send({ error: 'Run not found' });
      }

      const rawLimit = request.query.limit ? parseInt(request.query.limit, 10) : MAX_PAGE_LIMIT;
      const rawOffset = request.query.offset ? parseInt(request.query.offset, 10) : 0;

      if (isNaN(rawLimit) || isNaN(rawOffset) || rawLimit < 0 || rawOffset < 0) {
        return reply.status(400).send({ error: 'Invalid pagination parameters' });
      }

      const limit = Math.min(rawLimit, MAX_PAGE_LIMIT);
      const offset = rawOffset;

      const logs = repos.logs.findByRunId(run.id, { limit, offset });
      const total = repos.logs.countByRunId(run.id);
      return reply.send({ data: { ...run, logs }, pagination: { limit, offset, total } });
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
      const total = repos.runs.countByJobId(request.params.id);
      return reply.send({ data: runs, pagination: { limit, offset, total } });
    },
  );

  // ── GET /undo ─────────────────────────────────────────────────────────
  // Paginated + clamped: the undo table grows one row per overwritten/deleted
  // file across every run, so an unbounded `findAll()` could ship a multi-MB
  // payload and stall the event loop (same Perf-H3 issue fixed for run logs).
  app.get<{ Querystring: PaginationQuery }>(
    '/undo',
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
      const rawLimit = request.query.limit ? parseInt(request.query.limit, 10) : MAX_PAGE_LIMIT;
      const rawOffset = request.query.offset ? parseInt(request.query.offset, 10) : 0;

      if (isNaN(rawLimit) || isNaN(rawOffset) || rawLimit < 0 || rawOffset < 0) {
        return reply.status(400).send({ error: 'Invalid pagination parameters' });
      }

      const limit = Math.min(rawLimit, MAX_PAGE_LIMIT);
      const offset = rawOffset;

      const items = repos.undo.findAll({ limit, offset });
      const total = repos.undo.count();
      return reply.send({ data: items, pagination: { limit, offset, total } });
    },
  );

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
      // Audit A-1: capture the CANONICAL (symlink-dereferenced) paths and use
      // them for every downstream fs op. Using the raw DB values after
      // validation would re-open the SEC-M4 symlink race — an attacker with
      // local FS write could plant a symlink between this check and the
      // rename/copy and redirect the restore outside the allowlist.
      let safeOriginal: string;
      let safeBackup: string;
      try {
        safeOriginal = resolveSafePath(item.originalPath, { allowedRoots });
        safeBackup = resolveSafePath(item.backupPath, { allowedRoots });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Path not allowed';
        app.log.error({ err, item }, 'Undo restore path policy violation');
        return reply.status(403).send({ error: msg });
      }

      // Verify the backup file still exists. If it was manually deleted (or
      // retention cleanup already reclaimed it) there is nothing to restore —
      // drop the stale DB row so the UI is consistent and return 410.
      try {
        await fs.access(safeBackup);
      } catch {
        repos.undo.delete(item.id);
        return reply.status(410).send({ error: 'Backup file no longer exists' });
      }

      // A-2/N1 (audit v0.4.2 re-review): for action='delete' undos, if the
      // user recreated a file at originalPath (e.g. re-downloaded Report.pdf
      // after the sync deleted the old one), silently overwriting it would
      // be exactly the "silent data loss" the product's stability rule
      // forbids. Refuse with 409 so the UI can surface a "target already
      // exists" prompt.
      //
      // For action='overwrite' we intentionally DO overwrite whatever is
      // currently at originalPath — the whole point of that undo is to roll
      // back the sync-overwrite. The backup is the OLD content; the current
      // file is either the NEW sync-written content (wanted rollback) or a
      // post-sync user edit (user made an informed choice by clicking
      // Restore on an overwrite undo item).
      if (item.action === 'delete') {
        try {
          await fs.access(safeOriginal);
          // A-3: do NOT echo the absolute originalPath back — Node paths leak
          // the user's filesystem layout. The `code` is enough for the UI to
          // surface a "target already exists" prompt.
          return reply.status(409).send({
            error: 'A file already exists at the original path',
            code: 'target-exists',
          });
        } catch {
          // Expected path — original slot is empty, continue with restore.
        }
      }

      // Make sure the parent directory of originalPath exists. The original
      // file may have been inside a directory that was itself deleted since.
      try {
        await fs.mkdir(path.dirname(safeOriginal), { recursive: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        app.log.error({ err, item }, 'Undo restore: mkdir parent failed');
        // A-3 (re-review): return only the error code, not the raw message.
        // Node's errno messages include absolute paths and leak the user's
        // filesystem layout. Full detail stays in the server log.
        return reply.status(500).send({
          error: 'Restore failed',
          code: code ?? 'MKDIR_FAILED',
        });
      }

      // Rename the backup back over the original path. Cross-device rename
      // fails with EXDEV on POSIX / `EXDEV`-like on Windows when trash lives
      // on a different volume than the source — fall back to copy + unlink.
      //
      // A-2 (re-review): the EXDEV fallback is not atomic. Treat `copyFile`
      // success as "file restored" regardless of whether `unlink` then
      // succeeds — an orphaned backup is a retention-cleanup problem, not
      // a data-safety problem. Only the DELETE of the DB row must wait for
      // the successful write to originalPath.
      let copyOk = false;
      try {
        await fs.rename(safeBackup, safeOriginal);
        copyOk = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EXDEV') {
          try {
            await fs.copyFile(safeBackup, safeOriginal);
            copyOk = true;
            // unlink is best-effort — if it throws we log + continue.
            // The file is already back in place; the leftover backup will
            // be swept by the normal retention logic.
            try {
              await fs.unlink(safeBackup);
            } catch (unlinkErr) {
              app.log.warn(
                { err: unlinkErr, backup: item.backupPath },
                'Undo restore: unlink of backup copy failed (orphan left behind)',
              );
            }
          } catch (copyErr) {
            const copyCode = (copyErr as NodeJS.ErrnoException).code;
            app.log.error({ err: copyErr, item }, 'Undo restore: cross-device copy failed');
            return reply.status(500).send({
              error: 'Restore failed',
              code: copyCode ?? 'COPY_FAILED',
            });
          }
        } else {
          app.log.error({ err, item }, 'Undo restore: rename failed');
          return reply.status(500).send({
            error: 'Restore failed',
            code: code ?? 'RENAME_FAILED',
          });
        }
      }

      // Only delete the DB row AFTER the filesystem operation succeeded —
      // otherwise a mid-operation crash would leave the file in the trash
      // with no record of where it belonged.
      if (copyOk) repos.undo.delete(item.id);

      return reply.send({ data: { restored: true, item } });
    },
  );
}
