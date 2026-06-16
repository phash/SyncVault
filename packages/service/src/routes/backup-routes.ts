// ---------------------------------------------------------------------------
// SyncVault — Config Backup Routes
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConfigBackupService,
  createConsoleLogger,
  resolveAllowedRootsForSync,
  resolveSafePath,
} from '@syncvault/core';
import { RATE_LIMIT_BACKUP_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const CreateBackupBody = z.object({
  reason: z.string().min(1).max(40).default('manual'),
  destDir: z.string().min(1).optional(),
});

const DEFAULT_KEEP = 10;

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function backupRoutes(app: FastifyInstance): void {
  const logger = createConsoleLogger('backup-routes');

  // ── POST /backup ──────────────────────────────────────────────────────────
  // Creates a consistent hot snapshot of the operational SQLite DB (jobs,
  // runs, settings, undo) into a timestamped folder under the default
  // backups dir (next to the DB) or a caller-supplied `destDir`.
  // A-1 (audit pattern): capture the canonical path from resolveSafePath and
  // use THAT value downstream — never the raw client-supplied string.
  app.post(
    '/backup',
    { config: { rateLimit: { max: RATE_LIMIT_BACKUP_MAX, timeWindow: RATE_LIMIT_WINDOW_MS } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = CreateBackupBody.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
      }
      const { reason, destDir } = parsed.data;

      const fallbackDir = app.dataDir
        ? path.join(app.dataDir, 'backups')
        : path.join(process.cwd(), 'backups');
      let targetDir = fallbackDir;

      if (destDir) {
        const allowedRoots = resolveAllowedRootsForSync(
          app.repos.settings.get('file_path_allowed_roots'),
        );
        try {
          // A-1: capture the CANONICAL path and use it for all downstream ops.
          targetDir = resolveSafePath(destDir, { allowedRoots });
        } catch {
          app.log.warn({ destDir }, 'Backup destDir rejected by policy');
          return reply.status(403).send({ error: 'Path not allowed', code: 'PATH_POLICY' });
        }
      }

      try {
        const svc = new ConfigBackupService(app.db, logger);
        const result = await svc.createBackup({
          destDir: targetDir,
          reason,
          appVersion: app.appVersion,
        });
        svc.pruneBackups(targetDir, DEFAULT_KEEP);
        return reply.status(200).send({ data: result });
      } catch (err: unknown) {
        app.log.error({ err }, 'Backup creation failed');
        const code = (err as { code?: string }).code ?? 'BACKUP_FAILED';
        return reply.status(500).send({ error: 'Backup failed', code });
      }
    },
  );

  // ── GET /backup ───────────────────────────────────────────────────────────
  // Lists backup entries under the default backups dir (next to the DB),
  // newest first. Only lists the default dir — use POST with a destDir to
  // write outside it.
  app.get('/backup', async (_request: FastifyRequest, reply: FastifyReply) => {
    const dir = app.dataDir
      ? path.join(app.dataDir, 'backups')
      : path.join(process.cwd(), 'backups');
    const svc = new ConfigBackupService(app.db, logger);
    return reply.status(200).send({ data: svc.listBackups(dir) });
  });
}
