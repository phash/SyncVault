// ---------------------------------------------------------------------------
// SyncVault — Work folder for archives (0.10.4 §C.1)
// GET /api/settings/backup-staging — { stored, effective, defaultPath }
// PUT /api/settings/backup-staging — { path: string } sets, { path: null } resets
// ---------------------------------------------------------------------------
// A dedicated route, not the generic `PUT /api/settings` (the key is in
// DEDICATED_ROUTE_KEYS): every packed backup's content sits in this folder in
// plaintext for the length of a run, so it gets checks only this route
// applies — absolute, no UNC/device path, not on the OS denylist, not inside a
// folder a job or Sicherung reads or writes, and writable by this process.
// A missing folder is created for the check and removed again (review
// 2026-11-12 #116 — before, the probe file went into the first EXISTING
// ancestor, up to the drive root, a folder the user never named); the first
// packed run creates it for good.
// ---------------------------------------------------------------------------

import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isNetworkSharePath, resolveSafePath } from '@syncvault/core';
import { MAX_PATH_LEN } from '../constants.js';
import { BACKUP_STAGING_SETTING, findStagingConflicts } from '../backup-staging-root.js';
import { accessOf, probeFolder, type ProbeLogger } from './path-policy-routes.js';

const PutStagingBodySchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(MAX_PATH_LEN, { error: `Path too long (max ${MAX_PATH_LEN} chars)` })
      .nullable(),
  })
  .strict();

type PutStagingBody = z.infer<typeof PutStagingBodySchema>;

/** Canonical form when the policy accepts `input` (structure + denylist), else null. */
function canonicalStagingPath(input: string): string | null {
  try {
    return resolveSafePath(input);
  } catch {
    return null;
  }
}

const NO_ACCESS_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EEXIST']);

/**
 * Whether this process can create files in the work folder `canonical`
 * (#116). An existing folder is probed in place. A missing one is created
 * (only the path the user named), re-validated (A-1: `mkdir` may have resolved
 * through a link planted on the way), probed, and every folder `mkdir`
 * created is removed again. A missing drive stays acceptable, as before: the
 * run re-validates the folder and creates it.
 */
async function probeStagingFolder(
  canonical: string,
  log: ProbeLogger,
): Promise<'ok' | 'no-access' | 'missing' | 'changed'> {
  const isDir = await fs.stat(canonical).then(
    (st) => st.isDirectory(),
    () => false,
  );
  if (isDir) return accessOf(await probeFolder(canonical, log));
  let created: string | undefined;
  try {
    created = await fs.mkdir(canonical, { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    return NO_ACCESS_CODES.has(code) ? 'no-access' : 'missing';
  }
  try {
    if (canonicalStagingPath(canonical) !== canonical) return 'changed';
    return accessOf(await probeFolder(canonical, log));
  } finally {
    if (created !== undefined) {
      // From the named folder up to the first one `mkdir` created; `rmdir`
      // removes only empty folders, so nothing else can go with them.
      for (let dir = canonical; ; dir = path.dirname(dir)) {
        await fs.rmdir(dir).catch((err: unknown) => {
          log.warn(
            { code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' },
            'Work folder check: a folder created for the check could not be removed',
          );
        });
        if (dir === created || path.dirname(dir) === dir) break;
      }
    }
  }
}

export default function backupStagingRoutes(app: FastifyInstance): void {
  app.get('/settings/backup-staging', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({
      data: {
        stored: app.repos.settings.get(BACKUP_STAGING_SETTING),
        effective: app.syncEngine.effectiveStagingRoot(),
        defaultPath: app.syncEngine.defaultStagingRoot(),
      },
    });
  });

  app.put(
    '/settings/backup-staging',
    async (request: FastifyRequest<{ Body: PutStagingBody }>, reply: FastifyReply) => {
      const parsed = PutStagingBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
      }
      const input = parsed.data.path;
      if (input === null) {
        app.repos.settings.delete(BACKUP_STAGING_SETTING);
        return reply.status(204).send();
      }
      // Never on a share, and refused before any filesystem call (SEC-7).
      if (isNetworkSharePath(input)) {
        return reply.status(400).send({
          error: 'The work folder cannot be on a network share',
          code: 'staging-not-usable',
          reason: 'network-path',
        });
      }
      if (!path.isAbsolute(input)) {
        return reply.status(400).send({
          error: 'The work folder must be an absolute path',
          code: 'staging-not-absolute',
        });
      }
      const canonical = canonicalStagingPath(input);
      if (canonical === null) {
        return reply.status(400).send({
          error:
            'This folder cannot be used as the work folder (network path, device path or protected system folder)',
          code: 'staging-not-usable',
        });
      }
      const conflicts = findStagingConflicts(app.repos, canonical);
      if (conflicts.length > 0) {
        return reply.status(400).send({
          error:
            'The work folder must not lie inside a folder a job or backup reads from or writes to',
          code: 'staging-inside-job-folder',
          details: conflicts,
        });
      }
      // SEC-6 analogue: the policy may accept a folder this process cannot
      // write — in service mode the virtual account reaches only granted folders.
      const access = await probeStagingFolder(canonical, request.log);
      if (access === 'changed') {
        return reply.status(400).send({
          error:
            'This folder cannot be used as the work folder (network path, device path or protected system folder)',
          code: 'staging-not-usable',
        });
      }
      if (access === 'no-access') {
        return reply.status(400).send({
          error: 'The service cannot create files in this folder',
          code: 'staging-no-access',
        });
      }
      // Audit A-1: the canonical form is what is stored and later used.
      app.repos.settings.set(BACKUP_STAGING_SETTING, canonical);
      return reply.status(204).send();
    },
  );
}
