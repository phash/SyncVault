// ---------------------------------------------------------------------------
// SyncVault — Config Backup Routes
// ---------------------------------------------------------------------------

import path from 'node:path';
import os from 'node:os';
import { promises as fs } from 'node:fs';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConfigBackupService,
  createConsoleLogger,
  findSevenZip,
  resolveAllowedRootsForSync,
  resolveSafePath,
  sha256File,
} from '@syncvault/core';
import type { BackupManifest, BackupResult } from '@syncvault/core';
import { RATE_LIMIT_BACKUP_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';
import { SENSITIVE_KEYS } from '../settings-keys.js';
import { logRouteError } from '../logger.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const CreateBackupBody = z.object({
  reason: z.string().min(1).max(40).default('manual'),
  destDir: z.string().min(1).optional(),
});

const DEFAULT_KEEP = 10;

/** What the manifest tells a reader about the credentials that are missing. */
const SECRETS_NOTE =
  'Credentials (service token, SMTP password, licence and API-key markers) are removed from ' +
  'this copy. After a restore the service issues a new token; re-enter the SMTP password.';

/**
 * Remove every sensitive settings row from a snapshot copy and rewrite the
 * file so the old pages are gone too.
 *
 * `DELETE` alone leaves the values readable in the freelist; `VACUUM`
 * rebuilds the file from live rows only. `journal_mode = DELETE` first, so
 * the copy is one self-contained file with no `-wal` beside it to carry the
 * old pages along.
 */
async function scrubSnapshot(dbFile: string): Promise<void> {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(dbFile);
  try {
    db.pragma('journal_mode = DELETE');
    const del = db.prepare('DELETE FROM settings WHERE key = ?');
    db.transaction(() => {
      for (const key of SENSITIVE_KEYS) del.run(key);
    })();
    db.exec('VACUUM');
  } finally {
    db.close();
  }
}

/** Move a directory, falling back to copy + remove across volumes. */
async function moveDir(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await fs.rm(from, { recursive: true, force: true });
  }
}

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

      // SEC-14 (review 2026-10-03): the snapshot used to be written straight
      // into the target — a full copy of the live DB, bearer token and SMTP
      // password included, in a folder the user (or, in service mode, SYSTEM
      // on the user's behalf) chose. Snapshot into a private staging folder
      // next to the live DB instead (in service mode that directory is
      // locked to SYSTEM + Administrators), strip the credentials there, and
      // only then move the result to where it was asked for.
      let staging: string | undefined;
      let result: BackupResult;
      try {
        staging = await fs.mkdtemp(path.join(app.dataDir || os.tmpdir(), '.backup-staging-'));
        const svc = new ConfigBackupService(app.db, logger);
        const staged = await svc.createBackup({
          destDir: staging,
          reason,
          appVersion: app.appVersion,
        });

        const stagedDb = path.join(staged.backupDir, staged.manifest.dbFileName);
        await scrubSnapshot(stagedDb);
        // #193: streamed — never the whole database in memory.
        const scrubbed = await sha256File(stagedDb);
        const manifest: BackupManifest & { secretsNote: string } = {
          ...staged.manifest,
          sha256: scrubbed.sha256,
          secretsNote: SECRETS_NOTE,
        };
        await fs.writeFile(
          path.join(staged.backupDir, 'manifest.json'),
          JSON.stringify(manifest, null, 2),
          'utf-8',
        );

        await fs.mkdir(targetDir, { recursive: true });
        if (destDir) {
          // A-1: `mkdir -p` may have walked through a freshly planted link.
          const allowedRoots = resolveAllowedRootsForSync(
            app.repos.settings.get('file_path_allowed_roots'),
          );
          targetDir = resolveSafePath(targetDir, { allowedRoots });
        }
        const finalDir = path.join(targetDir, path.basename(staged.backupDir));
        await moveDir(staged.backupDir, finalDir);

        svc.pruneBackups(targetDir, DEFAULT_KEEP);
        result = { backupDir: finalDir, manifest, sizeBytes: scrubbed.sizeBytes };
      } catch (err: unknown) {
        logRouteError(app.log, 'Backup creation failed', { err });
        const code = (err as { code?: string }).code ?? 'BACKUP_FAILED';
        return reply.status(500).send({ error: 'Backup failed', code });
      } finally {
        // Before the response: nothing of the unscrubbed snapshot may outlive
        // the request, even on a failure path.
        if (staging !== undefined) {
          await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      return reply.status(200).send({ data: result });
    },
  );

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
    const dir = app.dataDir
      ? path.join(app.dataDir, 'backups')
      : path.join(process.cwd(), 'backups');
    const svc = new ConfigBackupService(app.db, logger);
    return reply.status(200).send({ data: svc.listBackups(dir) });
  });
}
