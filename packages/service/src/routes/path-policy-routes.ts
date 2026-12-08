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
  parseAllowedRootsFromSettings,
  resolveSafePath,
  isPathWithinRoot,
  collectJobLocalPaths,
  collectWorkflowLocalPaths,
  isNetworkSharePath,
  findShareFor,
  ACCESS_PROBE_PREFIX,
} from '@syncvault/core';
import { MAX_PATH_LEN } from '../constants.js';
import { onSilentDrive, probePolicyDrives, rootUnreachableBody } from './policy-drives.js';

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
        .max(MAX_PATH_LEN, { error: `Path too long (max ${MAX_PATH_LEN} chars)` })
        .refine((p) => path.isAbsolute(p), {
          error: 'Path must be absolute',
        }),
    )
    .max(MAX_ALLOWED_ROOTS, { error: `Too many roots (max ${MAX_ALLOWED_ROOTS})` })
    .refine((arr) => new Set(arr).size === arr.length, {
      error: 'Duplicate paths are not allowed',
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
  return classifyPathCanonical(input, allowedRoots).status;
}

/**
 * {@link classifyPath} plus the canonical path the policy returned (review
 * 2026-11-12 #153, A-1): every filesystem look at the folder uses THAT, never
 * the client's string. None for `denied`.
 */
export function classifyPathCanonical(
  input: string,
  allowedRoots: string[],
  options: { uncLexical?: boolean } = {},
): { status: PathCheckStatus; canonical?: string } {
  let structural: string;
  try {
    // Structural only; a share path outside a registered share is refused
    // before this (register-share), and no I/O follows on this result.
    structural = resolveSafePath(input, { allowUnc: true });
  } catch {
    return { status: 'denied' };
  }
  try {
    return {
      status: 'allowed',
      canonical: resolveSafePath(input, {
        allowedRoots,
        ...(options.uncLexical === true ? { uncLexical: true } : {}),
      }),
    };
  } catch {
    return { status: 'not-allowed', canonical: structural };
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

/**
 * The read half of the probe only: list the folder, write nothing (#153 —
 * used for a folder outside the allowlist, which the user never granted).
 */
export async function inspectFolder(
  input: string,
): Promise<{ exists: boolean; readable: boolean }> {
  let dir: Awaited<ReturnType<typeof fs.opendir>>;
  try {
    dir = await fs.opendir(input);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { exists: !(code === 'ENOENT' || code === 'ENOTDIR'), readable: false };
  }
  await dir.close().catch(() => undefined);
  return { exists: true, readable: true };
}

/** Where a probe file that could not be removed is reported (#153). */
export interface ProbeLogger {
  warn: (obj: object, msg: string) => void;
}

export async function probeFolder(input: string, logger?: ProbeLogger): Promise<FolderProbe> {
  // `fs.access` cannot answer this on Windows: libuv reads file ATTRIBUTES
  // there, never the ACL, so a folder always looks writable (service-mode
  // review 2026-10-03). Ask the filesystem for real: list it, then create
  // and remove a probe file — exactly what a job will do.
  const read = await inspectFolder(input);
  if (!read.readable) return { ...read, writable: false };
  // The name core's scanner, Sicherung walk and watchers skip should the
  // removal below fail (#115).
  const probe = path.join(input, `${ACCESS_PROBE_PREFIX}${randomUUID()}`);
  try {
    const handle = await fs.open(probe, 'wx');
    await handle.close();
  } catch {
    return { exists: true, readable: true, writable: false };
  }
  await fs.unlink(probe).catch((err: unknown) => {
    // Never silent: the file stays in the user's folder (#153). The code
    // only — no path.
    logger?.warn(
      { code: (err as NodeJS.ErrnoException).code ?? 'UNKNOWN' },
      'Folder check: the access probe file could not be removed',
    );
  });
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

  /**
   * WP10: a network path counts only on a REGISTERED share — registering is
   * the consent (and stores the credentials). Any other UNC path is refused
   * here with the hint to register its share, before the policy or the drive
   * probe ever see it.
   */
  const unregisteredShare = (p: string): boolean =>
    isNetworkSharePath(p) && findShareFor(p, repos.networkShares.findAll()) === undefined;

  // ── GET /settings/allowed-roots ──────────────────────────────────────────
  app.get('/settings/allowed-roots', async (_request: FastifyRequest, reply: FastifyReply) => {
    // FILE-POLICY-H1 (v0.2.2): `resolveAllowedRootsForSync` returns the stored
    // allowlist when set, falls back to `getDefaultAllowedRoots()` otherwise.
    // Same helper is used by the sync engine — GET and the engine now return
    // the same answer, which was NOT the case before v0.2.2 (the UI hinted
    // defaults but the engine silently skipped the allowlist).
    // `stored`: whether a list was saved (WP5b, `syncvault allow --list`) —
    // until then the answer is the computed default, and the first PUT
    // freezes whatever it receives.
    const stored =
      parseAllowedRootsFromSettings(repos.settings.get('file_path_allowed_roots')) !== undefined;
    return reply.send({ data: storedRoots(), stored });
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

      // WP10: a UNC root only on a registered share (registering grants it).
      const unregistered = parsed.data.roots.filter(unregisteredShare);
      if (unregistered.length > 0) {
        return reply.status(400).send({
          error: 'Validation failed',
          code: 'root-not-usable',
          details: unregistered.map((root) => ({
            path: root,
            message: 'Register this network share first (Settings › Folders & access)',
            reason: 'network-path',
            hint: 'register-share',
          })),
        });
      }

      // Review 2026-11-12 #0: the drives first — the policy call below
      // dereferences every root synchronously. A NEW root on a drive that
      // does not reply is refused; one already stored passed this check when
      // it was stored and must not block re-saving the list (every grant
      // sends the full list).
      // Only the NEW roots are required (full timeout); stored ones go through
      // the short optional probe and its negative cache — one sleeping NAS
      // root must not make every one-click grant wait the full timeout.
      const previous = new Set(storedRoots());
      const drives = await probePolicyDrives(
        app,
        parsed.data.roots.filter((root) => !previous.has(root)),
        parsed.data.roots.filter((root) => previous.has(root)),
      );
      const silentNew = parsed.data.roots.filter(
        (root) => onSilentDrive(drives, root) && !previous.has(root),
      );
      if (silentNew.length > 0) {
        return reply.status(409).send({
          ...rootUnreachableBody('folder'),
          details: silentNew.map((root) => ({ path: root })),
        });
      }

      // Reject roots the denylist would override anyway. Storing one is
      // accepted-but-inert: it shows up in the settings list as though it
      // granted access while `resolveSafePath` keeps refusing every path
      // under it. Nothing is written when any entry fails, so a rejected
      // PUT leaves the previous allowlist intact.
      const inert = parsed.data.roots.filter((root) => {
        if (onSilentDrive(drives, root)) return false;
        try {
          // A registered share's root is a valid entry (checked above).
          resolveSafePath(root, { allowUnc: true });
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

      // WP10: a share nobody registered is never looked at.
      if (unregisteredShare(parsed.data.path)) {
        return reply.send({
          data: { status: 'denied', reason: 'network-path', hint: 'register-share' },
        });
      }

      // Review 2026-11-12 #0: ask the drives on the thread pool before the
      // synchronous policy. A folder on a drive that does not reply is not
      // touched at all; an allowed folder on such a drive is left out, which
      // only narrows the allowlist.
      const roots = storedRoots();
      // WP10 10c: a folder on a registered share is judged LEXICALLY and never
      // looked at — no SMB connection exists outside a run, and any listing
      // would log on as this computer. "Verbindung testen" on the share asks
      // the real question (as the engine's account).
      const onShare = isNetworkSharePath(parsed.data.path);
      if (onShare) {
        const { status } = classifyPathCanonical(parsed.data.path, roots, { uncLexical: true });
        return reply.send({
          data: {
            status,
            onShare: true,
            ...(status === 'denied' ? { reason: 'network-path' } : {}),
          },
        });
      }
      const drives = await probePolicyDrives(app, [parsed.data.path], roots);
      if (onSilentDrive(drives, parsed.data.path)) {
        return reply.send({ data: { status: 'unreachable' } });
      }
      const { status, canonical } = classifyPathCanonical(
        parsed.data.path,
        roots.filter((root) => !onSilentDrive(drives, root)),
      );
      // Never touch a denied path. Review 2026-11-12 #153: the write probe
      // (create and remove a file) runs only in an ALLOWED folder; a folder
      // outside the allowlist is only listed — the user never granted it.
      // Both use the canonical path the policy returned (A-1).
      let probe: { exists: boolean; readable: boolean; writable?: boolean } | undefined;
      if (status === 'allowed' && canonical !== undefined) {
        probe = await probeFolder(canonical, request.log);
      } else if (status === 'not-allowed' && canonical !== undefined) {
        probe = await inspectFolder(canonical);
      }
      // A listed-only folder has no write half, so no access verdict — except
      // `missing`, which the job builder's notices need (#78).
      let access: PathAccess | undefined;
      if (probe !== undefined && !probe.exists) access = 'missing';
      else if (probe?.writable !== undefined) {
        access = accessOf({ ...probe, writable: probe.writable });
      }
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
          ...(probe?.exists === true
            ? {
                readable: probe.readable,
                ...(probe.writable === undefined ? {} : { writable: probe.writable }),
              }
            : {}),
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
