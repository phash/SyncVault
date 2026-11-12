// ---------------------------------------------------------------------------
// SyncVault — Path Policy Routes (SEC-C2)
// GET  /api/settings/allowed-roots        — retrieve the current allowlist
// PUT  /api/settings/allowed-roots        — update the allowlist
// POST /api/settings/allowed-roots/check  — classify one path
// GET  /api/settings/allowed-roots/usage  — which jobs reference each root
// ---------------------------------------------------------------------------

import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  resolveAllowedRootsForSync,
  resolveSafePath,
  isPathWithinRoot,
  collectJobLocalPaths,
  collectWorkflowLocalPaths,
  isNetworkSharePath,
} from '@syncvault/core';
import { MAX_PATH_LEN } from '../constants.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** How many roots the allowlist holds at most. */
export const MAX_ALLOWED_ROOTS = 32;

const UpdateAllowedRootsBodySchema = z.object({
  roots: z
    .array(
      z
        .string()
        .min(1)
        .max(MAX_PATH_LEN, { message: `Path too long (max ${MAX_PATH_LEN} chars)` })
        .refine((p) => path.isAbsolute(p), {
          message: 'Path must be absolute',
        }),
    )
    .max(MAX_ALLOWED_ROOTS, { message: `Too many roots (max ${MAX_ALLOWED_ROOTS})` })
    .refine((arr) => new Set(arr).size === arr.length, {
      message: 'Duplicate paths are not allowed',
    }),
});

type UpdateAllowedRootsBody = z.infer<typeof UpdateAllowedRootsBodySchema>;

const CheckPathBodySchema = z.object({
  path: z.string().min(1).max(MAX_PATH_LEN),
});

type CheckPathBody = z.infer<typeof CheckPathBodySchema>;

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * How a path stands relative to the policy.
 *
 * - `allowed`     — usable right now.
 * - `not-allowed` — structurally fine, merely outside the allowlist. Adding it
 *                   as a root makes it usable; the UI offers that.
 * - `denied`      — rejected by the structural checks or the OS denylist.
 *                   Adding it as a root changes NOTHING, because the denylist
 *                   runs before the allowlist in `resolveSafePath`. The UI
 *                   must not offer a button that would silently do nothing.
 */
export type PathCheckStatus = 'allowed' | 'not-allowed' | 'denied';

/**
 * Classifies `input` by asking `resolveSafePath` twice: once without an
 * allowlist (structural checks + OS denylist only), once with it.
 *
 * Deliberately not implemented by inspecting the thrown error's type or
 * message — `PathNotAllowedError` covers both "OS-protected" and "outside the
 * allowlist", and message sniffing would break the first time a message is
 * reworded.
 */
export function classifyPath(input: string, allowedRoots: string[]): PathCheckStatus {
  try {
    resolveSafePath(input);
  } catch {
    return 'denied';
  }
  try {
    resolveSafePath(input, { allowedRoots });
    return 'allowed';
  } catch {
    return 'not-allowed';
  }
}

/**
 * Whether THIS process can read and write `input` (SEC-6). The policy may say
 * `allowed` while the filesystem says no — in service mode the service runs
 * as NT SERVICE\syncvault.exe, which reaches only folders it was granted. The
 * UI then offers "grant access" instead of letting a job fail at 3 a.m.
 *
 * - `ok`        — this process can list it and create a file in it.
 * - `no-access` — exists, but the OS refuses one of the two.
 * - `missing`   — does not exist (yet); a destination may be created later.
 */
export type PathAccess = 'ok' | 'no-access' | 'missing';

/**
 * What THIS process can do with a folder, read and write apart (review
 * 2026-11-12 #78): a one-way job only reads its source, so a listable but
 * read-only source works, while the same answer for a destination does not.
 */
export interface FolderProbe {
  exists: boolean;
  /** This process can list it. */
  readable: boolean;
  /** This process can create a file in it. */
  writable: boolean;
}

export async function probeFolder(input: string): Promise<FolderProbe> {
  // `fs.access` cannot answer this on Windows: libuv reads file ATTRIBUTES
  // there, never the ACL, so a folder always looks writable (service-mode
  // review 2026-10-03). Ask the filesystem for real: list it, then create
  // and remove a probe file — exactly what a job will do.
  let dir: Awaited<ReturnType<typeof fs.opendir>>;
  try {
    dir = await fs.opendir(input);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const exists = !(code === 'ENOENT' || code === 'ENOTDIR');
    return { exists, readable: false, writable: false };
  }
  await dir.close().catch(() => undefined);
  const probe = path.join(input, `.syncvault-access-probe-${randomUUID()}`);
  try {
    const handle = await fs.open(probe, 'wx');
    await handle.close();
  } catch {
    return { exists: true, readable: true, writable: false };
  }
  await fs.unlink(probe).catch(() => undefined);
  return { exists: true, readable: true, writable: true };
}

/** The probe folded into one verdict (see `PathAccess`). */
export function accessOf(probe: FolderProbe): PathAccess {
  if (!probe.exists) return 'missing';
  return probe.readable && probe.writable ? 'ok' : 'no-access';
}

export async function probeAccess(input: string): Promise<PathAccess> {
  return accessOf(await probeFolder(input));
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function pathPolicyRoutes(app: FastifyInstance): void {
  const repos = app.repos;

  const storedRoots = (): string[] =>
    resolveAllowedRootsForSync(repos.settings.get('file_path_allowed_roots'));

  // ── GET /settings/allowed-roots ──────────────────────────────────────────
  app.get('/settings/allowed-roots', async (_request: FastifyRequest, reply: FastifyReply) => {
    // FILE-POLICY-H1 (v0.2.2): `resolveAllowedRootsForSync` returns the stored
    // allowlist when set, falls back to `getDefaultAllowedRoots()` otherwise.
    // Same helper is used by the sync engine — GET and the engine now return
    // the same answer, which was NOT the case before v0.2.2 (the UI hinted
    // defaults but the engine silently skipped the allowlist).
    return reply.send({ data: storedRoots() });
  });

  // ── PUT /settings/allowed-roots ──────────────────────────────────────────
  app.put(
    '/settings/allowed-roots',
    async (request: FastifyRequest<{ Body: UpdateAllowedRootsBody }>, reply: FastifyReply) => {
      const parsed = UpdateAllowedRootsBodySchema.safeParse(request.body);
      if (!parsed.success) {
        // Review 2026-11-12 #107: a full list is the one refusal the user can
        // fix themselves (remove an unused folder) — name it.
        const full = parsed.error.issues.some(
          (issue) =>
            issue.code === 'too_big' && issue.path.length === 1 && issue.path[0] === 'roots',
        );
        return reply.status(400).send({
          error: 'Validation failed',
          ...(full ? { code: 'too-many-roots', max: MAX_ALLOWED_ROOTS } : {}),
          details: parsed.error.issues,
        });
      }

      // Reject roots the denylist would override anyway. Storing one is
      // accepted-but-inert: it shows up in the settings list as though it
      // granted access while `resolveSafePath` keeps refusing every path
      // under it. Nothing is written when any entry fails, so a rejected
      // PUT leaves the previous allowlist intact.
      const inert = parsed.data.roots.filter((root) => {
        try {
          resolveSafePath(root);
          return false;
        } catch {
          return true;
        }
      });
      if (inert.length > 0) {
        return reply.status(400).send({
          error: 'Validation failed',
          code: 'root-not-usable',
          details: inert.map((root) => ({
            path: root,
            message: 'This folder is protected by the system and cannot be granted',
          })),
        });
      }

      repos.settings.set('file_path_allowed_roots', JSON.stringify(parsed.data.roots));

      return reply.status(204).send();
    },
  );

  // ── POST /settings/allowed-roots/check ───────────────────────────────────
  // The renderer asks rather than deciding for itself: case folding, symlink
  // dereferencing and Windows drive letters live in `resolveSafePath`, and a
  // second copy of that logic in the UI would drift from the engine's answer.
  app.post(
    '/settings/allowed-roots/check',
    async (request: FastifyRequest<{ Body: CheckPathBody }>, reply: FastifyReply) => {
      const parsed = CheckPathBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
      }

      const status = classifyPath(parsed.data.path, storedRoots());
      // Only probe what the policy lets through — never touch a denied path.
      // One probe per check: it creates and removes a file in the folder.
      const probe = status === 'denied' ? undefined : await probeFolder(parsed.data.path);
      const access = probe === undefined ? undefined : accessOf(probe);
      // Review 2026-11-12 #52: why a path is denied. A share needs a drive
      // letter, a system folder cannot be used at all — the UI says which.
      // The same predicate the policy refuses UNC paths with, not a message.
      const reason =
        status === 'denied'
          ? isNetworkSharePath(parsed.data.path)
            ? 'network-path'
            : 'protected'
          : undefined;
      return reply.send({
        data: {
          status,
          ...(access === undefined ? {} : { access }),
          // Review 2026-11-12 #78: which half failed, for a folder that exists.
          ...(probe?.exists === true ? { readable: probe.readable, writable: probe.writable } : {}),
          ...(reason === undefined ? {} : { reason }),
        },
      });
    },
  );

  // ── GET /settings/allowed-roots/usage ────────────────────────────────────
  // Per root, the jobs and workflows referencing a local path inside it. The
  // settings UI shows these names before removing a root, so that removing
  // one is an informed decision rather than a silent break at the next run.
  app.get(
    '/settings/allowed-roots/usage',
    async (_request: FastifyRequest, reply: FastifyReply) => {
      const entities = [
        ...repos.jobs.findAll().map((job) => ({
          id: job.id,
          name: job.name,
          kind: 'job' as const,
          paths: collectJobLocalPaths(job),
        })),
        ...repos.workflows.findAll().map((workflow) => ({
          id: workflow.id,
          name: workflow.name,
          kind: 'workflow' as const,
          paths: collectWorkflowLocalPaths(workflow),
        })),
      ];

      const data = storedRoots().map((root) => ({
        root,
        entities: entities
          .filter((entity) => entity.paths.some((p) => isPathWithinRoot(p, root)))
          .map(({ id, name, kind }) => ({ id, name, kind })),
      }));

      return reply.send({ data });
    },
  );
}
