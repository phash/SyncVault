// ---------------------------------------------------------------------------
// SyncVault — Photo-Sync Routes
// ---------------------------------------------------------------------------

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { PhotoOrganizer, resolveAllowedRootsForSync, resolveSafePath } from '@syncvault/core';
import { copyIntoAllowedFolder } from './verified-copy.js';
import { withShareLease } from './share-lease.js';
import {
  MAX_BATCH_MOVES,
  PHOTO_EXECUTE_BODY_LIMIT,
  RATE_LIMIT_PHOTO_EXECUTE_MAX,
  RATE_LIMIT_WINDOW_MS,
} from '../constants.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const PlanBodySchema = z.object({
  sourceDir: z.string().min(1),
  pattern: z.string().min(1),
  // Review 2026-11-12 #73: required. Without it the plan held relative
  // targets that /execute resolved against the process's working folder.
  destDir: z.string().trim().min(1),
});

// FS2 (audit v0.4.2): execute a previously-computed OrganizePlan on disk.
// The client sends the `moves[]` it just received from /plan; the server
// copies each file to its destination (creating parent dirs as needed).
// Safer than "move" — the client can retry or undo by keeping the source.
// Secret-free: every path is re-validated against FilePathPolicy here,
// regardless of what the client sent.
const ExecuteBodySchema = z.object({
  moves: z
    .array(
      z.object({
        from: z.string().min(1),
        to: z.string().min(1),
      }),
    )
    .min(1)
    .max(MAX_BATCH_MOVES), // guard against accidental runaway requests
  // Review 2026-11-12 #148: never overwrite. The planner already picks a
  // free name for a target that exists at scan time; overwriting could only
  // destroy a file that appeared after the scan, with no undo copy. `false`
  // is still accepted from older clients.
  overwrite: z.literal(false).optional(),
});

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function photoRoutes(app: FastifyInstance): void {
  // ── POST /photo-sync/plan ─────────────────────────────────────────────────
  // Scans sourceDir and returns an OrganizePlan describing proposed moves,
  // duplicates, and files without EXIF date information.
  app.post('/photo-sync/plan', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = PlanBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
    }

    const { sourceDir, pattern, destDir } = parsed.data;
    // WP10 10d: folders on a network share are touched only while their
    // shares are connected with their credentials (the run's lease).
    const leased = await withShareLease(app.networkShareConnector, [sourceDir, destDir], () =>
      planPhotos(reply, sourceDir, pattern, destDir),
    );
    return leased.ok ? leased.value : reply.status(leased.refusal.status).send(leased.refusal.body);
  });

  async function planPhotos(
    reply: FastifyReply,
    sourceDir: string,
    pattern: string,
    destDir: string,
  ): Promise<FastifyReply> {
    // SEC (audit v0.4.2): validate paths against the allowlist at request
    // time, same as the sync engine does.
    const allowedRoots = resolveAllowedRootsForSync(
      app.repos.settings.get('file_path_allowed_roots'),
    );
    // A-1 / SVC-20: keep the CANONICAL paths and scan those. Validating the
    // raw strings and then handing the raw strings to the organizer let a
    // link swapped in between point the scan somewhere the policy never saw.
    let safeSource: string;
    let safeDest: string;
    try {
      safeSource = resolveSafePath(sourceDir, { allowedRoots });
      safeDest = resolveSafePath(destDir, { allowedRoots });
    } catch (err) {
      // PHOTO-PLAN-PATH-LEAK: the policy message embeds the attempted path;
      // keep it server-side and return only a generic code, matching the
      // /execute + scan branches in this file (CLEAN-05 envelope convention).
      app.log.warn({ err }, 'Photo plan path rejected by policy');
      return reply.status(403).send({ error: 'Path not allowed', code: 'PATH_POLICY' });
    }

    const organizer = new PhotoOrganizer();

    try {
      const plan = await organizer.organize(safeSource, pattern, safeDest);
      return reply.status(200).send({ data: plan });
    } catch (err: unknown) {
      // Don't interpolate err.message — the organizer scans the filesystem so
      // its errno messages embed absolute paths. Match the /execute loop in
      // this file (returns code only). Full detail stays server-side.
      app.log.error({ err }, 'Photo scan failed');
      const code = (err as NodeJS.ErrnoException).code;
      return reply.status(500).send({ error: 'Photo scan failed', code });
    }
  }

  // ── POST /photo-sync/execute ──────────────────────────────────────────────
  // FS2 (audit v0.4.2): apply the moves produced by /plan. Each file is
  // copied (not moved) so the source stays intact and the user can redo or
  // abort without data loss. Every path is re-validated against the
  // runtime allowlist — the client is not trusted.
  //
  // Returns per-file results so the UI can show a success/failure breakdown.
  app.post(
    '/photo-sync/execute',
    {
      bodyLimit: PHOTO_EXECUTE_BODY_LIMIT,
      config: {
        rateLimit: { max: RATE_LIMIT_PHOTO_EXECUTE_MAX, timeWindow: RATE_LIMIT_WINDOW_MS },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = ExecuteBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
      }
      const { moves } = parsed.data;

      // Review 2026-11-12 #73: a relative path would be resolved against the
      // process's working folder (System32 for the service) — refuse it
      // before anything is checked or written, with its own code so the UI
      // does not tell the user to grant a folder.
      if (moves.some(({ from, to }) => !path.isAbsolute(from) || !path.isAbsolute(to))) {
        return reply.status(400).send({ error: 'Relative path', code: 'PATH_RELATIVE' });
      }

      // WP10 10d: as for /plan — the shares of every source and target are
      // connected for the whole batch, then let go.
      const leased = await withShareLease(
        app.networkShareConnector,
        moves.flatMap(({ from, to }) => [from, to]),
        () => executeMoves(reply, moves),
      );
      return leased.ok
        ? leased.value
        : reply.status(leased.refusal.status).send(leased.refusal.body);
    },
  );

  async function executeMoves(
    reply: FastifyReply,
    moves: ReadonlyArray<{ from: string; to: string }>,
  ): Promise<FastifyReply> {
    const allowedRoots = resolveAllowedRootsForSync(
      app.repos.settings.get('file_path_allowed_roots'),
    );

    // A-1 (audit v0.4.2 re-review): validate + canonicalise each path and
    // use the CANONICAL value for every downstream fs operation. The pre-
    // review version discarded resolveSafePath's return and called copyFile
    // on raw client input — a symlink in an intermediate dir could redirect
    // the write outside the allowlist (SEC-M4-style TOCTOU). Re-validating
    // per-iteration also prevents the "batch of 10k while allowlist shrinks
    // mid-request" race; the canonicalised path is captured now and the
    // downstream fs ops refer only to it.
    type Resolved = { from: string; to: string; safeFrom: string; safeTo: string };
    const resolved: Resolved[] = [];
    for (const { from, to } of moves) {
      try {
        const safeFrom = resolveSafePath(from, { allowedRoots });
        const safeTo = resolveSafePath(to, { allowedRoots });
        resolved.push({ from, to, safeFrom, safeTo });
      } catch (err) {
        // SVC-20: the policy message and the attempted paths stay in the
        // server log — same envelope as /plan (CLEAN-05).
        app.log.warn({ err }, 'Photo execute path rejected by policy');
        return reply.status(403).send({ error: 'Path not allowed', code: 'PATH_POLICY' });
      }
    }

    type ExecResult = { from: string; to: string; ok: boolean; error?: string };
    const results: ExecResult[] = [];
    let copied = 0;
    let skipped = 0;
    let failed = 0;

    for (const { from, to, safeFrom, safeTo: preflightTo } of resolved) {
      // Rebound after the mkdir below; the catch logs whichever was last.
      let safeTo = preflightTo;
      try {
        await fs.mkdir(path.dirname(safeTo), { recursive: true });
        // A-1: re-validate destination parent AFTER mkdir — `recursive:true`
        // may have resolved through a symlink newly planted by an attacker
        // between pre-flight and this line. Throwing here surfaces as a
        // per-file failure rather than a silent cross-allowlist write.
        // L-3: and the copy goes to the path as it resolves NOW (like the
        // undo restore in run-routes.ts), not to the pre-flight answer.
        safeTo = resolveSafePath(safeTo, { allowedRoots });
        // Refuse to clobber — and let the COPY do
        // the refusing (SVC-20). A separate `access()` check followed by a
        // plain copy overwrote any file that appeared in between.
        // Existing destination + overwrite=false is not a hard error: it is
        // a skip with a reason, so the UI can say "already there".
        //
        // Review 2026-11-12 #1: the write itself still goes by path, and a
        // parent swapped for a link after the check above would carry it
        // elsewhere. copyIntoAllowedFolder writes an exclusive temp file,
        // checks where it really landed, and only then puts it in place.
        const outcome = await copyIntoAllowedFolder(safeFrom, safeTo, {
          allowedRoots,
          overwrite: false,
        });
        if (outcome === 'exists') {
          results.push({ from, to, ok: true, error: 'destination exists (skipped)' });
          skipped++;
          continue;
        }
        results.push({ from, to, ok: true });
        copied++;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        app.log.warn({ err, safeFrom, safeTo }, 'photo-sync: copy failed');
        // A-3 (audit v0.4.2 re-review): return only the error code, not
        // the raw message — Node's FS error messages include absolute
        // paths which leak the user's filesystem layout.
        results.push({ from, to, ok: false, error: code ?? 'COPY_FAILED' });
        failed++;
      }
    }

    return reply.status(200).send({
      data: {
        total: moves.length,
        copied,
        skipped,
        failed,
        results,
      },
    });
  }
}
