// ---------------------------------------------------------------------------
// SyncVault — Run & Log Routes
// ---------------------------------------------------------------------------

import { promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Run, UndoFilter, UndoItem } from '@syncvault/core';
import type { PlainFile } from '@syncvault/core';
import {
  LogLevel,
  NotAPlainFileError,
  PERMISSION_BITS,
  openPlainFile,
  PathNotAllowedError,
  PathTraversalError,
  resolveAllowedRootsForSync,
  resolveSafePath,
} from '@syncvault/core';
import { MAX_PAGE_LIMIT } from '../constants.js';
import {
  parsePaginationQuery,
  INVALID_PAGINATION_MESSAGE,
  type PaginationQuery,
} from '../pagination.js';
import { logRouteError, logRouteWarn } from '../logger.js';
import { locateUndoBackup } from '../services/undo-trash-path.js';
import { withShareLease } from './share-lease.js';
import { z } from 'zod';

/** `link` errors that mean "no hard link here", not "something is in the way" (#154). */
const LINK_UNSUPPORTED: ReadonlySet<string> = new Set([
  'EXDEV',
  'EPERM',
  'ENOTSUP',
  'ENOSYS',
  'EISDIR',
  'EMLINK',
]);

// ---------------------------------------------------------------------------
// Param/Query interfaces
// ---------------------------------------------------------------------------

interface IdParams {
  id: string;
}

/** A batch restore: 1..MAX_PAGE_LIMIT undo ids (review 2026-11-12 #81). */
const RestoreBatchBodySchema = z
  .object({
    ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_PAGE_LIMIT),
  })
  .strict();

/** A run as the API answers it. */
type ApiRun = Omit<Run, 'remainingPlan'>;

/**
 * Review 2026-11-12 #85: the paused state of a run (`remainingPlan`) is the
 * engine's own bookkeeping. No client reads it, and a row paused by an older
 * version holds every pending action of the run — tens of MB that every run
 * list sent along, on every refresh, for as long as the job stayed paused.
 */
/** Review 2026-11-12 #59: the levels "Nur Warnungen und Fehler" shows. */
const PROBLEM_LEVELS: readonly LogLevel[] = [LogLevel.Warn, LogLevel.Error];

const LOG_LEVELS: ReadonlySet<string> = new Set(Object.values(LogLevel));

function isLogLevel(value: string): value is LogLevel {
  return LOG_LEVELS.has(value);
}

/**
 * `?level=warn,error` → the levels; absent → undefined (all rows); anything
 * that is not a known level (an empty item included) → null, a 400. No raw
 * value reaches the SQL.
 */
function parseLevelQuery(raw: string | undefined): LogLevel[] | undefined | null {
  if (raw === undefined) return undefined;
  const levels: LogLevel[] = [];
  for (const item of raw.split(',')) {
    const level = item.trim();
    if (!isLogLevel(level)) return null;
    levels.push(level);
  }
  return levels;
}

function toApiRun(run: Run): ApiRun {
  const { remainingPlan, ...rest } = run;
  void remainingPlan; // dropped on purpose
  return rest;
}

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
      const page = parsePaginationQuery(request.query, 20);
      if (!page.ok) {
        return reply.status(400).send({ error: INVALID_PAGINATION_MESSAGE });
      }
      const { limit, offset } = page;

      const runs = repos.runs.findAll({ limit, offset });
      const total = repos.runs.count();
      return reply.send({ data: runs.map(toApiRun), pagination: { limit, offset, total } });
    },
  );

  // ── GET /runs/:id ─────────────────────────────────────────────────────
  // Perf audit (2026-05) H3: the sync engine writes one log row per copied/
  // deleted file, so a large run can hold tens of thousands of rows. This
  // endpoint used to return all of them in a single synchronous query +
  // multi-MB JSON payload, blocking the event loop. Paginate like the list
  // endpoints (clamped to MAX_PAGE_LIMIT) and report the total so the UI can
  // page through.
  app.get<{ Params: IdParams; Querystring: PaginationQuery & { level?: string } }>(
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
            // Review 2026-11-12 #59: a comma list of log levels.
            level: { type: 'string', maxLength: 64 },
          },
        },
      },
    },
    async (request, reply) => {
      const levels = parseLevelQuery(request.query.level);
      if (levels === null) {
        return reply.status(400).send({ error: 'Invalid log level filter', code: 'INVALID_LEVEL' });
      }
      const run = repos.runs.findById(request.params.id);
      if (!run) {
        return reply.status(404).send({ error: 'Run not found' });
      }

      const page = parsePaginationQuery(request.query, MAX_PAGE_LIMIT);
      if (!page.ok) {
        return reply.status(400).send({ error: INVALID_PAGINATION_MESSAGE });
      }
      const { limit, offset } = page;

      const logs = repos.logs.findByRunId(run.id, { limit, offset, levels });
      const total = repos.logs.countByRunId(run.id, levels);
      // #59: the warnings and errors of the whole run, for "Nur Warnungen und
      // Fehler (4)" — whatever the current filter is.
      const problemCount = repos.logs.countByRunId(run.id, PROBLEM_LEVELS);
      return reply.send({
        data: { ...toApiRun(run), logs },
        pagination: { limit, offset, total },
        problemCount,
      });
    },
  );

  // ── GET /runs/latest ──────────────────────────────────────────────────
  // 0.10.4: the LAST RUN of every job and Sicherung, however old — `/runs`
  // is only the newest N overall, and a watcher job pushes a nightly
  // Sicherung's failed run out of it within hours. Index seeks per owner.
  // I-5: a newer `skipped` row (a trigger that found the run busy) never
  // stands in for the run itself — `findLatestByOwner`.
  app.get('/runs/latest', async (_request, reply) => {
    const latest: ApiRun[] = [];
    for (const job of repos.jobs.findAll()) {
      const run = repos.runs.findLatestByOwner({ jobId: job.id });
      if (run) latest.push(toApiRun(run));
    }
    for (const wf of repos.workflows.findAll()) {
      const run = repos.runs.findLatestByOwner({ workflowId: wf.id });
      if (run) latest.push(toApiRun(run));
    }
    return reply.send({ data: latest });
  });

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

      const page = parsePaginationQuery(request.query, 20);
      if (!page.ok) {
        return reply.status(400).send({ error: INVALID_PAGINATION_MESSAGE });
      }
      const { limit, offset } = page;

      const runs = repos.runs.findByJobId(request.params.id, { limit, offset });
      const total = repos.runs.countByJobId(request.params.id);
      return reply.send({ data: runs.map(toApiRun), pagination: { limit, offset, total } });
    },
  );

  // ── GET /workflows/:id/runs ───────────────────────────────────────────
  // 0.10.4: a Sicherung's run history — the mirror of /jobs/:id/runs.
  // Answers "did last night's run fail, and why", which the backup ledger
  // (`/workflows/:id/backups`) cannot: a failed run writes no artifact.
  app.get<{ Params: IdParams; Querystring: PaginationQuery }>(
    '/workflows/:id/runs',
    {
      schema: {
        params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        querystring: {
          type: 'object',
          properties: { limit: { type: 'string' }, offset: { type: 'string' } },
        },
      },
    },
    async (request, reply) => {
      const workflow = repos.workflows.findById(request.params.id);
      if (!workflow) {
        return reply.status(404).send({ error: 'Workflow not found' });
      }

      const page = parsePaginationQuery(request.query, 20);
      if (!page.ok) {
        return reply.status(400).send({ error: INVALID_PAGINATION_MESSAGE });
      }
      const { limit, offset } = page;

      const runs = repos.runs.findByWorkflowId(request.params.id, { limit, offset });
      const total = repos.runs.countByWorkflowId(request.params.id);
      return reply.send({ data: runs.map(toApiRun), pagination: { limit, offset, total } });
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
            // Review 2026-11-12 #57: part of the original path, any case.
            q: { type: 'string', maxLength: 200 },
            // #57: the job or workflow whose runs wrote the entries.
            jobId: { type: 'string', maxLength: 100 },
          },
        },
      },
    },
    async (
      request: FastifyRequest<{ Querystring: PaginationQuery & { q?: string; jobId?: string } }>,
      reply: FastifyReply,
    ) => {
      const page = parsePaginationQuery(request.query, MAX_PAGE_LIMIT);
      if (!page.ok) {
        return reply.status(400).send({ error: INVALID_PAGINATION_MESSAGE });
      }
      const { limit, offset } = page;
      const filter: UndoFilter = {
        ...(request.query.q === undefined ? {} : { q: request.query.q }),
        ...(request.query.jobId === undefined ? {} : { jobId: request.query.jobId }),
      };

      // Review 2026-11-12 #14: newest first, and the size of every matching
      // entry — the page header showed one page's sum. #57 / #55: each row
      // carries its change time, its job and whether the next run takes a
      // restore back.
      const items = repos.undo.findPage({ limit, offset, ...filter });
      const total = repos.undo.countMatching(filter);
      const totalSize = repos.undo.totalSizeMatching(filter);
      return reply.send({ data: items, pagination: { limit, offset, total, totalSize } });
    },
  );

  // ── GET /undo/owners ──────────────────────────────────────────────────
  // Review 2026-11-12 #57: the jobs and workflows the Undo page can filter by.
  app.get('/undo/owners', async (_request, reply) => {
    return reply.send({ data: repos.undo.listOwners() });
  });

  /** The answer to one restore: HTTP status and body (also one batch result). */
  interface RestoreAnswer {
    status: number;
    body: { error?: string; code?: string; data?: unknown };
  }
  const restoreAnswer = (status: number, body: RestoreAnswer['body']): RestoreAnswer => ({
    status,
    body,
  });

  /**
   * Restores one undo entry. Shared by the single route and the batch route
   * (review 2026-11-12 #81), so both keep every guard below.
   */
  /**
   * #154: put a deleted file back only if nothing is at `target` — a hard
   * link claims the name atomically; where links are not possible (another
   * volume, FAT/exFAT, some shares) an exclusive copy does. EEXIST from
   * either is the 409. The backup is removed afterwards, best-effort (an
   * orphan in the trash is retention's to collect; a lost original is not
   * possible here). A failed exclusive copy is not cleaned up by us: libuv
   * removes a destination it created, and anything else there is not ours.
   */
  async function placeExclusive(
    backup: string,
    target: string,
    undoId: string,
  ): Promise<'ok' | RestoreAnswer> {
    const targetExists = (): RestoreAnswer =>
      restoreAnswer(409, {
        error: 'A file already exists at the original path',
        code: 'target-exists',
      });
    try {
      await fs.link(backup, target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return targetExists();
      if (!LINK_UNSUPPORTED.has(code ?? '')) {
        logRouteError(app.log, 'Undo restore: link failed', { err, undoId });
        return restoreAnswer(500, { error: 'Restore failed', code: code ?? 'LINK_FAILED' });
      }
      try {
        await fs.copyFile(backup, target, fsConstants.COPYFILE_EXCL);
      } catch (copyErr) {
        const copyCode = (copyErr as NodeJS.ErrnoException).code;
        if (copyCode === 'EEXIST') return targetExists();
        logRouteError(app.log, 'Undo restore: cross-device copy failed', { err: copyErr, undoId });
        return restoreAnswer(500, { error: 'Restore failed', code: copyCode ?? 'COPY_FAILED' });
      }
    }
    try {
      await fs.unlink(backup);
    } catch (unlinkErr) {
      logRouteWarn(app.log, 'Undo restore: unlink of backup copy failed (orphan left behind)', {
        err: unlinkErr,
        undoId,
      });
    }
    return 'ok';
  }

  async function restoreUndoItem(id: string): Promise<RestoreAnswer> {
    const item = repos.undo.findById(id);
    if (!item) {
      return restoreAnswer(404, { error: 'Undo item not found', code: 'not-found' });
    }

    // Check if the item has expired
    if (item.expiresAt <= Date.now()) {
      // The sweep would remove it at its next tick; do it now (row AND backup
      // file, with the sweep's own guards), so the page — which says the
      // entry was taken off the list — does not list it again after reload.
      await app.syncEngine.applyUndoRetention().catch(() => undefined);
      return restoreAnswer(410, { error: 'Undo item has expired', code: 'expired' });
    }

    // WP10 10d: an original on a network share (a NAS destination) is
    // touched only while its share is connected with its credentials —
    // the same lease a run takes. No password, no connect: the code, and
    // not a single filesystem call there.
    const leased = await withShareLease(app.networkShareConnector, [item.originalPath], () =>
      restoreFoundItem(item),
    );
    return leased.ok ? leased.value : restoreAnswer(leased.refusal.status, leased.refusal.body);
  }

  async function restoreFoundItem(item: UndoItem): Promise<RestoreAnswer> {
    // SEC (review B1): validate both paths before touching the filesystem.
    // An attacker who edits the DB directly (or a corrupted undo row) must
    // not be able to turn a restore into a read or a write elsewhere.
    //
    // The ORIGINAL is where the file goes back to — a user location, so it
    // answers to the user's allowlist. Audit A-1: capture the CANONICAL
    // (symlink-dereferenced) path and use it for every downstream fs op.
    // A-3: neither the policy message nor the paths go into the response.
    const allowedRoots = resolveAllowedRootsForSync(repos.settings.get('file_path_allowed_roots'));
    let safeOriginal: string;
    try {
      safeOriginal = resolveSafePath(item.originalPath, { allowedRoots });
    } catch (err) {
      logRouteError(app.log, 'Undo restore: original path violates policy', {
        err,
        undoId: item.id,
      });
      return restoreAnswer(403, { error: 'Path not allowed', code: 'PATH_POLICY' });
    }

    // The BACKUP answers to the undo-trash, not to the allowlist (SVC-4).
    const backup = await locateUndoBackup(app.undoDir, item.backupPath);
    if (backup.kind === 'refused') {
      logRouteError(app.log, 'Undo restore: backup path is not in the undo-trash', {
        undoId: item.id,
      });
      return restoreAnswer(403, {
        error: 'Backup is not inside the undo directory',
        code: 'BACKUP_OUTSIDE_UNDO_DIR',
      });
    }
    // The backup file is gone (manually deleted, or retention already
    // reclaimed it): nothing to restore — drop the stale row so the UI is
    // consistent and return 410.
    if (backup.kind === 'missing') {
      repos.undo.delete(item.id);
      return restoreAnswer(410, { error: 'Backup file no longer exists', code: 'backup-gone' });
    }
    const safeBackup = backup.path;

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
        return restoreAnswer(409, {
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
      // SEC-18 / A-1: `mkdir -p` resolves through whatever links exist at
      // that moment — one planted between the check above and here would
      // carry the write out of the allowlist. Validate again and write to
      // the path as it resolves NOW.
      safeOriginal = resolveSafePath(safeOriginal, { allowedRoots });
    } catch (err) {
      // A policy refusal carries its own `code` (PATH_NOT_ALLOWED), so the
      // old `code === undefined` test never matched and this was a 500.
      if (err instanceof PathNotAllowedError || err instanceof PathTraversalError) {
        logRouteError(app.log, 'Undo restore: target moved out of policy', {
          err,
          undoId: item.id,
        });
        return restoreAnswer(403, { error: 'Path not allowed', code: 'PATH_POLICY' });
      }
      const code = (err as NodeJS.ErrnoException).code;
      logRouteError(app.log, 'Undo restore: mkdir parent failed', { err, undoId: item.id });
      // A-3 (re-review): return only the error code, not the raw message.
      // Node's errno messages include absolute paths and leak the user's
      // filesystem layout. Full detail stays in the server log.
      return restoreAnswer(500, {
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
    if (item.action === 'delete') {
      // Review 2026-11-12 #154: the pre-check above is only the fast path.
      // A file written at the original path after it (a watcher job,
      // another program) would be replaced by rename/copyFile — so the write
      // itself is exclusive and a taken name is the same 409.
      const placed = await placeExclusive(safeBackup, safeOriginal, item.id);
      if (placed !== 'ok') return placed;
      repos.undo.delete(item.id);
      return restoreAnswer(200, { data: { restored: true, item } });
    }
    try {
      await renameOverReadOnly(safeBackup, safeOriginal);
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
            logRouteWarn(
              app.log,
              'Undo restore: unlink of backup copy failed (orphan left behind)',
              { err: unlinkErr, undoId: item.id, backup: item.backupPath },
            );
          }
        } catch (copyErr) {
          const copyCode = (copyErr as NodeJS.ErrnoException).code;
          logRouteError(app.log, 'Undo restore: cross-device copy failed', {
            err: copyErr,
            undoId: item.id,
          });
          return restoreAnswer(500, {
            error: 'Restore failed',
            code: copyCode ?? 'COPY_FAILED',
          });
        }
      } else {
        logRouteError(app.log, 'Undo restore: rename failed', { err, undoId: item.id });
        return restoreAnswer(500, {
          error: 'Restore failed',
          code: code ?? 'RENAME_FAILED',
        });
      }
    }

    // Only delete the DB row AFTER the filesystem operation succeeded —
    // otherwise a mid-operation crash would leave the file in the trash
    // with no record of where it belonged.
    if (copyOk) repos.undo.delete(item.id);

    return restoreAnswer(200, { data: { restored: true, item } });
  }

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
      const answer = await restoreUndoItem(request.params.id);
      return reply.status(answer.status).send(answer.body);
    },
  );

  // ── POST /undo/restore ────────────────────────────────────────────────
  // Review 2026-11-12 #81: a selection is restored in ONE request. One
  // request per entry ran into the 100/min limit after about 100 entries:
  // the rest was counted as failed without a reason, and the reload after it
  // was refused too. Entries run one at a time, newest first (APP-28): the
  // OLDEST backup of a path, the state before the first undone sync, is
  // what ends up on disk. Each result carries a code, never a path (A-3).
  app.post('/undo/restore', async (request, reply) => {
    const parsed = RestoreBatchBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation failed', code: 'invalid-body' });
    }
    const results: Array<{ id: string; ok: boolean; code?: string }> = [];
    for (const id of repos.undo.sortNewestFirst([...new Set(parsed.data.ids)])) {
      const answer = await restoreUndoItem(id);
      results.push(
        answer.status === 200
          ? { id, ok: true }
          : { id, ok: false, code: answer.body.code ?? `http-${answer.status}` },
      );
    }
    return reply.send({ data: { results } });
  });
}

/**
 * `rename` over `to`, which may be read-only: the sync commits a read-only
 * source's copy read-only, and Windows refuses to rename over such a file
 * (EPERM) — every restore of an overwrite of it failed. The rename is tried
 * first (POSIX does not care); only on EPERM / EACCES is the flag cleared
 * and the rename tried again. On failure the flag is put back.
 *
 * Security follow-up to 93bb481: the mode is never changed BY PATH. A link
 * swapped in between a look at `to` and a `chmod(to)` made the (possibly
 * elevated) service make an outside file writable. `to` is opened without
 * following a link and proved to be a plain file (regular, one hard link,
 * the inode at that name — {@link openPlainFile}); the mode changes through
 * that handle, masked to the permission bits (never setuid/setgid/sticky).
 * The handle is closed before the rename — Windows does not replace a file
 * that is open — and the name is checked again first: anything else there
 * now is refused, the mode is put back, and the restore fails. Putting the
 * mode back opens the name again and acts only on the same inode.
 */
async function renameOverReadOnly(from: string, to: string): Promise<void> {
  let held: PlainFile;
  try {
    await fs.rename(from, to);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES') throw err;
    try {
      held = await openPlainFile(to, fsConstants.O_RDONLY);
    } catch (openErr) {
      if (openErr instanceof NotAPlainFileError) throw openErr;
      throw err;
    }
    if ((Number(held.stat.mode) & 0o200) !== 0) {
      await held.handle.close();
      throw err;
    }
  }
  const mode = Number(held.stat.mode) & PERMISSION_BITS;
  const { dev, ino } = held.stat;
  try {
    await held.handle.chmod(mode | 0o200);
  } finally {
    await held.handle.close();
  }
  try {
    const now = await fs.lstat(to, { bigint: true });
    if (now.isSymbolicLink() || !now.isFile() || now.dev !== dev || now.ino !== ino) {
      throw new NotAPlainFileError(to, 'it was replaced while it was being restored');
    }
    await fs.rename(from, to);
  } catch (err) {
    // The rename's own error is the one reported (and logged by the caller);
    // a flag that cannot be put back leaves the current version writable,
    // which loses nothing.
    await restoreModeOfSameFile(to, dev, ino, mode);
    throw err;
  }
}

/** Put `mode` back on `p` only when `p` is still the plain file `dev`/`ino`. */
async function restoreModeOfSameFile(
  p: string,
  dev: bigint,
  ino: bigint,
  mode: number,
): Promise<void> {
  let again: PlainFile;
  try {
    again = await openPlainFile(p, fsConstants.O_RDONLY);
  } catch {
    return;
  }
  try {
    if (again.stat.dev === dev && again.stat.ino === ino) {
      await again.handle.chmod(mode & PERMISSION_BITS);
    }
  } catch {
    /* best effort, see above */
  } finally {
    await again.handle.close();
  }
}
