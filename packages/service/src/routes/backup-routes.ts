// ---------------------------------------------------------------------------
// SyncVault — Config Backup Routes
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConfigBackupService,
  findSevenZip,
  resolveAllowedRootsForSync,
  resolveSafePath,
} from '@syncvault/core';
import type { BackupResult, StructuredLogger } from '@syncvault/core';
import { RATE_LIMIT_BACKUP_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';
import { createPreUpdateBackup, createScrubbedBackup } from '../scrubbed-backup.js';
import { getFileLogger, logRouteError } from '../logger.js';
import { withShareLease } from './share-lease.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const DeleteBackupBody = z.object({ backupDir: z.string().min(1).max(4096) }).strict();

const CreateBackupBody = z.object({
  reason: z.string().min(1).max(40).default('manual'),
  destDir: z.string().min(1).optional(),
  /** #150: the version a pre-update snapshot is taken for. */
  targetVersion: z.string().min(1).max(40).optional(),
});

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function backupRoutes(app: FastifyInstance): void {
  // Review 2026-11-12 #76: the service's file log (app-*.log), not a console
  // that goes nowhere in the packaged app. Paths and reasons only.
  const logger: StructuredLogger = {
    info: (msg, meta) => getFileLogger().info(msg, meta),
    warn: (msg, meta) => getFileLogger().warn(msg, meta),
    error: (msg, meta) => getFileLogger().error(msg, meta),
  };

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
      const { reason, destDir, targetVersion } = parsed.data;
      // WP10 10d: a destination on a network share is touched only while the
      // share is connected with its credentials (the run's lease).
      const leased = await withShareLease(
        app.networkShareConnector,
        destDir === undefined ? [] : [destDir],
        () => createBackup(reply, reason, destDir, targetVersion),
      );
      return leased.ok
        ? leased.value
        : reply.status(leased.refusal.status).send(leased.refusal.body);
    },
  );

  async function createBackup(
    reply: FastifyReply,
    reason: string,
    destDir: string | undefined,
    targetVersion: string | undefined,
  ): Promise<FastifyReply> {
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

    // SEC-14 (review 2026-10-03): the snapshot used to be written straight
    // into the target — a full copy of the live DB, bearer token and SMTP
    // password included, in a folder the user (or, in service mode, SYSTEM
    // on the user's behalf) chose. Snapshot into a private staging folder
    // next to the live DB instead (in service mode that directory is
    // locked to SYSTEM + Administrators), strip the credentials there, and
    // only then move the result to where it was asked for.
    let result: BackupResult;
    try {
      // Review 2026-11-12 #150: the app asks the service for the snapshot
      // before an update in service mode. Like the embedded one, only the
      // newest pre-update snapshots in the default folder are kept.
      if (reason === 'pre-update' && !destDir) {
        result = await createPreUpdateBackup({
          db: app.db,
          dataDir: app.dataDir,
          destDir: targetDir,
          appVersion: app.appVersion,
          ...(targetVersion === undefined ? {} : { targetVersion }),
          logger,
        });
        return reply.status(200).send({ data: result });
      }
      result = await createScrubbedBackup({
        db: app.db,
        dataDir: app.dataDir,
        destDir: targetDir,
        reason,
        appVersion: app.appVersion,
        logger,
        // A-1: `mkdir -p` may have walked through a freshly planted link.
        ...(destDir
          ? {
              afterMkdir: (dir: string): string =>
                resolveSafePath(dir, {
                  allowedRoots: resolveAllowedRootsForSync(
                    app.repos.settings.get('file_path_allowed_roots'),
                  ),
                }),
            }
          : {}),
      });
      // Review 2026-11-12 #122: manual snapshots are never pruned
      // automatically — before, every one past ten deleted the oldest, the
      // pre-update rollback snapshots in the same folder included.
    } catch (err: unknown) {
      logRouteError(app.log, 'Backup creation failed', { err });
      const code = (err as { code?: string }).code ?? 'BACKUP_FAILED';
      return reply.status(500).send({ error: 'Backup failed', code });
    }
    return reply.status(200).send({ data: result });
  }

  // ── GET /backup/capabilities ──────────────────────────────────────────────
  // Review 2026-11-12 (2) #164: whether a packed Sicherung can be written as
  // 7z on this machine — the same lookup the run makes. The job builder uses
  // it to choose ZIP as the default and to say why 7z is not offered. A
  // yes/no only: the binary's path is never sent.
  app.get('/backup/capabilities', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.status(200).send({ data: { sevenZip: findSevenZip() !== null } });
  });

  // ── GET /backup ───────────────────────────────────────────────────────────
  // Lists backup entries under the default backups dir (next to the DB),
  // newest first. Only lists the default dir — use POST with a destDir to
  // write outside it.
  app.get('/backup', async (_request: FastifyRequest, reply: FastifyReply) => {
    const svc = new ConfigBackupService(app.db, logger);
    return reply.status(200).send({ data: svc.listBackups(defaultBackupsDir()) });
  });

  // ── DELETE /backup ────────────────────────────────────────────────────────
  // Review 2026-11-12 #151: manual snapshots are never pruned, so the user
  // deletes one from the list. Only a folder GET /backup lists — a direct
  // child of the default dir that is one of our own, never a link — is
  // removed; core decides by canonical path, never by the raw input.
  app.delete('/backup', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = DeleteBackupBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
    }
    const svc = new ConfigBackupService(app.db, logger);
    if (!svc.deleteBackup(defaultBackupsDir(), parsed.data.backupDir)) {
      return reply.status(404).send({ error: 'Backup not found', code: 'BACKUP_NOT_FOUND' });
    }
    return reply.status(200).send({ data: { deleted: true } });
  });

  function defaultBackupsDir(): string {
    return app.dataDir ? path.join(app.dataDir, 'backups') : path.join(process.cwd(), 'backups');
  }
}
