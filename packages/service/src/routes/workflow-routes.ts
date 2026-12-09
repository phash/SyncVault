// ---------------------------------------------------------------------------
// SyncVault — Workflow Routes
// ---------------------------------------------------------------------------
// REST API for the DAG-based Workflow model (parallel to Job routes).
// ---------------------------------------------------------------------------

import { promises as fs } from 'node:fs';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  TriggerSchema,
  WorkflowStepSchema,
  VALID_WORKFLOW_STEP_TYPES,
  findNestedBackupPaths,
  findWorkflowCycle,
  findWorkflowShapeProblem,
  resolveAllowedRootsForSync,
  uncAccessPermitted,
  isNetworkPath,
  sourceStepPath,
} from '@syncvault/core';
import type { Workflow } from '@syncvault/core';
import {
  BACKUP_HISTORY_MAX_LIMIT,
  MAX_WORKFLOW_EDGES,
  MAX_WORKFLOW_STEPS,
  BACKUP_HISTORY_STAT_CONCURRENCY,
  BACKUP_HISTORY_STAT_TIMEOUT_MS,
  RATE_LIMIT_BACKUP_HISTORY_MAX,
  RATE_LIMIT_RUN_MAX,
  RATE_LIMIT_VERIFY_MAX,
  RATE_LIMIT_WINDOW_MS,
} from '../constants.js';
import {
  parsePaginationQuery,
  INVALID_PAGINATION_MESSAGE,
  type PaginationQuery,
} from '../pagination.js';
import { createGate } from '../concurrency.js';
import { JobStateError, JobStateErrorCode } from '../services/job-state-error.js';
import { logRouteError } from '../logger.js';
import { verifyBackupArtifact } from '../services/backup-artifact-verify.js';
import { withShareLease } from './share-lease.js';
import { keepUndoRequested } from './keep-undo.js';
import {
  onSilentDrive,
  probePolicyDrives,
  rawWorkflowLocalPaths,
  rootUnreachableBody,
} from './policy-drives.js';
import { workflowWatchOnShareRefusal } from './watch-on-share.js';

/**
 * M4: the backup-history `exists` probes, bounded across the WHOLE process.
 *
 * Module scope on purpose. `mapWithConcurrency` bounds one request, and the
 * route's own 30/min allows thirty of them inside a single second — thirty
 * per-request bounds were never a bound on the four-thread libuv pool that
 * every other async `fs`, `dns` and `crypto` operation in the service shares.
 */
const backupStatGate = createGate(BACKUP_HISTORY_STAT_CONCURRENCY);

/**
 * #98: one archive re-hash at a time, process-wide. A hash reads the whole
 * archive; several at once against one NAS only make each slower and keep
 * the disk busy while a Sicherung may be writing to it.
 */
const backupVerifyGate = createGate(1);

/**
 * Does this artifact still exist, and how big is it? `null` when the answer
 * did not arrive in time.
 *
 * `fs.promises.stat` accepts no `AbortSignal`, so the losing stat keeps its
 * pool thread until the OS gives up — the timeout bounds the RESPONSE, not
 * the pool, and the gate above is what bounds the pool. Reporting `false` on
 * a timeout would tell a user their backup is gone because a share was slow;
 * `null` says "could not check", which the UI renders as its own state.
 */
async function probeArtifact(
  artifactPath: string,
): Promise<{ exists: boolean; size?: number } | null> {
  // The deadline covers the WAIT FOR THE GATE as well as the stat. Putting it
  // inside the gate would have every row after the first two inherit the full
  // stall of a dead share while queueing, which is the very thing the
  // deadline exists to stop. The gate slot is still held until the stat
  // really settles — that is what keeps the pool bounded.
  // Review 2026-11-12 #98: a stat, not an access check — its size is
  // compared with the ledger's, at no extra cost.
  const probe = backupStatGate.run(() =>
    fs.stat(artifactPath).then(
      (st) => ({ exists: true, size: st.size }),
      () => ({ exists: false }),
    ),
  );
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), BACKUP_HISTORY_STAT_TIMEOUT_MS);
    // Never keep the process alive for a probe nobody is waiting on.
    timer.unref();
  });
  try {
    return await Promise.race([probe, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// N3 (audit v0.4.2 re-review): a workflow read from the DB may still carry
// steps with legacy types — `compare`/`encrypt`/`version-backup`/`email`,
// removed by B4. Those steps can no longer be saved (Zod rejects them) and
// the executor default-branch errors at runtime. Surface that state in GET
// responses so the UI can warn.
//
// The valid set is DERIVED from `WorkflowStepSchema` (see
// `VALID_WORKFLOW_STEP_TYPES` in core) and is deliberately not maintained
// here. The hand-written copy that used to live at this spot went stale the
// moment the union grew: `backup` and `retention` were reported as removed
// types, so a working Sicherung workflow greeted its owner with a "these step
// types were removed" banner. Same anti-pattern, and same fix, as
// `SENSITIVE_KEYS` in CLAUDE.md — derive, never duplicate.
function legacyStepTypesIn(workflow: Workflow): string[] {
  const found = new Set<string>();
  for (const step of workflow.steps) {
    if (!VALID_WORKFLOW_STEP_TYPES.has(step.type)) {
      found.add(step.type);
    }
  }
  return [...found];
}

const WorkflowEdgeSchema = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  condition: z.enum(['always', 'on-success', 'on-failure']).default('always'),
  trigger: z
    .object({
      type: z.string(),
      cron: z.string().optional(),
      debounceMs: z.number().int().min(0).optional(),
    })
    .optional(),
});

const CreateWorkflowBodySchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  steps: z.array(WorkflowStepSchema).min(1).max(MAX_WORKFLOW_STEPS),
  edges: z.array(WorkflowEdgeSchema).max(MAX_WORKFLOW_EDGES).default([]),
  triggers: z.array(TriggerSchema).default([]),
  enabled: z.boolean().default(true),
});

const UpdateWorkflowBodySchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  // `.min(1)` like the create schema (review 2026-11-12 #204): an empty list
  // turned a Sicherung into a green run that backed up nothing.
  steps: z.array(WorkflowStepSchema).min(1).max(MAX_WORKFLOW_STEPS).optional(),
  edges: z.array(WorkflowEdgeSchema).max(MAX_WORKFLOW_EDGES).optional(),
  triggers: z.array(TriggerSchema).optional(),
  enabled: z.boolean().optional(),
});

interface IdParams {
  id: string;
}

type GraphStep = { id: string; type: string; config: Record<string, unknown> };
type GraphEdge = { from: string; to: string };

/**
 * Structural problems the step schemas cannot see, because they span steps.
 * Returns a client-facing message (no filesystem paths) or null.
 *
 * - CORE-10: a cycle. The executor starts only steps without incoming edges,
 *   so every step on a cycle silently never ran — and a fully cyclic workflow
 *   was a green no-op.
 * - CORE-20: a backup whose destination lies inside (or is) one of the
 *   sources feeding it. Each run would pack the previous archives again, and
 *   the backup grows without bound.
 * - The same for a copy / move / destination step: with the source tree
 *   preserved, `Data -> Data/copy` copies `copy/` into `copy/copy/` on the
 *   next run, and so on until the disk is full. Lexical here; the executor
 *   repeats the check on canonical paths at run time.
 */
function workflowGraphProblem(
  steps: readonly GraphStep[],
  edges: readonly GraphEdge[],
): { error: string; code: string } | null {
  const cycle = findWorkflowCycle(steps, edges);
  if (cycle !== null) {
    return {
      error: `The workflow contains a cycle (${cycle.join(' -> ')}); steps on it would never run`,
      code: 'WORKFLOW_CYCLE',
    };
  }

  const byId = new Map(steps.map((st) => [st.id, st]));
  const upstreamSources = (stepId: string): string[] => {
    const seen = new Set<string>([stepId]);
    const stack = [stepId];
    const paths: string[] = [];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      for (const e of edges) {
        if (e.to !== current || seen.has(e.from)) continue;
        seen.add(e.from);
        stack.push(e.from);
        const st = byId.get(e.from);
        // Round 3, T8: `path ?? localPath`, exactly as the executor reads it.
        if (st?.type === 'source') {
          const p = sourceStepPath(st.config);
          if (p !== '') paths.push(p);
        }
      }
    }
    return paths;
  };

  for (const st of steps) {
    if (st.type !== 'backup') continue;
    const destDir = st.config['destDir'];
    if (typeof destDir !== 'string') continue;
    if (findNestedBackupPaths(upstreamSources(st.id), destDir).length > 0) {
      return {
        error: `Backup step "${st.id}" writes into a folder it backs up; choose a destination outside the source`,
        code: 'BACKUP_DEST_INSIDE_SOURCE',
      };
    }
  }

  // Review 2026-11-12 #11 / #69: a copy / move / pack step without its
  // destination right after it, or a delete fed by a step's own output.
  const shape = findWorkflowShapeProblem(steps, edges);
  if (shape !== null) {
    return {
      error:
        shape.code === 'STEP_NO_DESTINATION'
          ? `Step "${shape.stepId}" needs a destination connected directly after it`
          : `Step "${shape.stepId}" would delete files an earlier step just wrote`,
      code: shape.code,
    };
  }

  for (const st of steps) {
    if (st.type !== 'copy' && st.type !== 'move' && st.type !== 'destination') continue;
    const target = st.type === 'destination' ? st.config['path'] : st.config['destPath'];
    if (typeof target !== 'string' || target === '') continue;
    if (findNestedBackupPaths(upstreamSources(st.id), target).length > 0) {
      return {
        error: `Step "${st.id}" writes into a folder it reads from; choose a target outside the source`,
        code: 'COPY_DEST_INSIDE_SOURCE',
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function workflowRoutes(app: FastifyInstance): void {
  /**
   * Review 2026-11-12 #0: the step schemas canonicalise every folder
   * synchronously. Whether a step folder of the body lies on a drive that
   * does not reply — asked on the thread pool before the parse. (Returns no
   * reply: a Fastify reply is thenable, awaiting one yields undefined.)
   */
  const onSilentWorkflowDrive = async (body: unknown): Promise<boolean> => {
    const paths = rawWorkflowLocalPaths(body);
    if (paths.length === 0) return false;
    const drives = await probePolicyDrives(app, paths);
    return paths.some((p) => onSilentDrive(drives, p));
  };

  // ── GET /workflows ──────────────────────────────────────────────────────
  app.get('/workflows', async (_req: FastifyRequest, reply: FastifyReply) => {
    const workflows = app.repos.workflows.findAll();
    // N3: annotate each workflow with its legacy step types (if any) so the
    // UI can render a "this pipeline contains removed steps" banner.
    const annotated = workflows.map((w) => ({
      ...w,
      legacyStepTypes: legacyStepTypesIn(w),
    }));
    return reply.send({ data: annotated });
  });

  // ── POST /workflows ─────────────────────────────────────────────────────
  app.post('/workflows', async (request: FastifyRequest, reply: FastifyReply) => {
    if (await onSilentWorkflowDrive(request.body)) {
      return reply.status(409).send(rootUnreachableBody('workflow'));
    }
    // Review C1/D1: a watcher is never put on a share — say so at save.
    const watchOnShare = await workflowWatchOnShareRefusal(request.body);
    if (watchOnShare !== undefined) return reply.status(400).send(watchOnShare);
    const parsed = CreateWorkflowBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: 'Invalid workflow data', details: parsed.error.issues });
    }
    const problem = workflowGraphProblem(parsed.data.steps, parsed.data.edges);
    if (problem) return reply.status(400).send(problem);
    const workflow = app.repos.workflows.create(parsed.data);
    app.syncEngine.addWorkflowToScheduler(workflow);
    return reply.status(201).send({ data: workflow });
  });

  // ── GET /workflows/:id ──────────────────────────────────────────────────
  app.get('/workflows/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as IdParams;
    const workflow = app.repos.workflows.findById(id);
    if (!workflow) {
      return reply.status(404).send({ error: 'Workflow not found' });
    }
    return reply.send({
      data: { ...workflow, legacyStepTypes: legacyStepTypesIn(workflow) },
    });
  });

  // ── GET /workflows/:id/backups ──────────────────────────────────────────
  // The backup history. Workflow runs do write a `runs` row (see
  // `finishWorkflowRun`), but that row describes a RUN; the ledger
  // (`backup_artifacts`) is where "which backups do I have?" gets answered —
  // an artifact outlives the run that made it. See the Sicherung design spec. `exists` is resolved per request so a backup someone
  // deleted by hand shows as gone instead of as a phantom entry.
  //
  // Fix round 1: a Sicherung's `destDir` is plausibly a NAS/UNC share — the
  // exact kind of path this product's users point backups at. The
  // synchronous `fs.existsSync` this used to call blocks Fastify's single
  // thread for the full network-stat timeout, for every one of up to
  // `MAX_PAGE_LIMIT` rows, in sequence — an offline share would stall the
  // ENTIRE service (every route, every running job), not just this one
  // request. `fs.promises.access` never blocks the event loop.
  //
  // M4: async was necessary but not sufficient. `fs.promises.access` runs on
  // the LIBUV THREADPOOL — four threads by default, and nothing in this repo
  // raises `UV_THREADPOOL_SIZE` — so `Promise.all(rows.map(…))` fired up to
  // `MAX_PAGE_LIMIT` (200) concurrent stats, and against an offline share
  // four of them are enough to stall every other async `fs`, `dns` and
  // `crypto` operation in the process, a Sicherung mid-copy included. Three
  // bounds now apply: a small fixed fan-out, a page ceiling well below 200,
  // and a per-route rate limit (this route does filesystem work per row; the
  // global 100/min allowed 20 000 queued stats a minute).
  app.get(
    '/workflows/:id/backups',
    {
      config: {
        rateLimit: { max: RATE_LIMIT_BACKUP_HISTORY_MAX, timeWindow: RATE_LIMIT_WINDOW_MS },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as IdParams;
      const page = parsePaginationQuery(request.query as PaginationQuery, BACKUP_HISTORY_MAX_LIMIT);
      if (!page.ok) {
        return reply.status(400).send({ error: INVALID_PAGINATION_MESSAGE });
      }
      // The shared clamp caps at `MAX_PAGE_LIMIT`; this route needs a much
      // lower ceiling, and it has to apply to an explicit `?limit=200` and
      // not only to the default.
      const limit = Math.min(page.limit, BACKUP_HISTORY_MAX_LIMIT);

      const rows = app.repos.backupArtifacts.listByWorkflow(id, limit, page.offset);
      // Every row's deadline starts NOW, and `backupStatGate` is what limits
      // how many stats are actually in flight. Draining the rows through a
      // per-request width instead would make each wave wait out the previous
      // one's deadline — a 25-row page against a dead share would take
      // ceil(25 / width) × the timeout to answer, which is the stall this is
      // supposed to remove.
      // WP10 10d: rows on a network share are asked only while their shares
      // are connected (the run's lease); a share that cannot be connected —
      // or that no registration covers — is "could not check" (null), never
      // a lookup as the process identity.
      type Row = (typeof rows)[number];
      type CheckedRow = Row & { exists: boolean | null; sizeMismatch?: boolean };
      const probeRow = async (a: Row): Promise<CheckedRow> => {
        if (!uncAccessPermitted(a.path)) return { ...a, exists: null };
        const probe = await probeArtifact(a.path);
        // #98: an archive whose size differs from the ledger is damaged or
        // replaced. A folder's ledger size is a sum over its files — not
        // compared. Nothing is decided here; the row only says so.
        const sizeMismatch =
          a.kind === 'archive' && probe?.size !== undefined ? probe.size !== a.size : undefined;
        return {
          ...a,
          exists: probe === null ? null : probe.exists,
          ...(sizeMismatch === undefined ? {} : { sizeMismatch }),
        };
      };
      const probeRows = (): Promise<CheckedRow[]> => Promise.all(rows.map((a) => probeRow(a)));
      const leased = await withShareLease(
        app.networkShareConnector,
        rows.map((a) => a.path),
        probeRows,
      );
      // Not connected: local rows are still checked, EVERY share row is null
      // (review A9) — this request holds no share, even when another run
      // happens to hold one.
      const data = leased.ok
        ? leased.value
        : await Promise.all(
            rows.map((a) =>
              isNetworkPath(a.path)
                ? Promise.resolve<CheckedRow>({ ...a, exists: null })
                : probeRow(a),
            ),
          );
      return reply.send({ data });
    },
  );

  // ── POST /workflows/:id/backups/:artifactId/verify ─────────────────────
  // Review 2026-11-12 #98: re-hash one recorded archive and compare it with
  // the SHA-256 the ledger stored when it was written. Read-only; it decides
  // nothing about retention. The guards live in `verifyBackupArtifact`.
  app.post(
    '/workflows/:id/backups/:artifactId/verify',
    { config: { rateLimit: { max: RATE_LIMIT_VERIFY_MAX, timeWindow: RATE_LIMIT_WINDOW_MS } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id, artifactId } = request.params as { id: string; artifactId: string };
      // Follow-up of #98: the path policy below realpaths SYNCHRONOUSLY, and
      // a dead share would block the event loop there. Ask the destination
      // folder first — async, through the history probes' gate and deadline
      // — and never enter the verify gate for a share that does not answer.
      const row = app.repos.backupArtifacts.findById(artifactId);
      const verifyRow = async (): Promise<FastifyReply> => {
        // A share no registration covers: never asked (10c).
        if (row !== null && row.workflowId === id && !uncAccessPermitted(row.destDir)) {
          return reply
            .status(409)
            .send({ error: 'The network share is not registered', code: 'share-not-registered' });
        }
        if (row !== null && row.workflowId === id && (await probeArtifact(row.destDir)) === null) {
          return reply
            .status(503)
            .send({ error: 'The destination did not answer', code: 'unreachable' });
        }
        const abort = new AbortController();
        // The client went away: stop reading at the next chunk.
        reply.raw.once('close', () => {
          if (!reply.raw.writableFinished) abort.abort();
        });
        try {
          const outcome = await backupVerifyGate.run(() =>
            verifyBackupArtifact(
              row,
              id,
              resolveAllowedRootsForSync(app.repos.settings.get('file_path_allowed_roots')),
              abort.signal,
            ),
          );
          if (outcome.kind === 'refused') {
            const error =
              outcome.status === 404
                ? 'Backup not found'
                : outcome.status === 503
                  ? 'The destination did not answer'
                  : 'Not verifiable';
            return reply.status(outcome.status).send({ error, code: outcome.code });
          }
          return reply.send({ data: { result: outcome.result } });
        } catch (err) {
          if (abort.signal.aborted) return reply;
          // No err.message: an errno message carries the archive's full path.
          logRouteError(app.log, 'Backup verification failed', { err, workflowId: id, artifactId });
          const code = (err as NodeJS.ErrnoException | null)?.code;
          return reply
            .status(500)
            .send({ error: 'Verification failed', ...(typeof code === 'string' ? { code } : {}) });
        }
      };
      // WP10 10d: an archive on a network share is read only while the share
      // is connected with its credentials (the run's lease).
      const leased = await withShareLease(
        app.networkShareConnector,
        row !== null && row.workflowId === id ? [row.destDir, row.path] : [],
        verifyRow,
      );
      return leased.ok
        ? leased.value
        : reply.status(leased.refusal.status).send(leased.refusal.body);
    },
  );

  // ── PATCH /workflows/:id ────────────────────────────────────────────────
  app.patch('/workflows/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as IdParams;

    const existing = app.repos.workflows.findById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Workflow not found' });
    }

    if (await onSilentWorkflowDrive(request.body)) {
      return reply.status(409).send(rootUnreachableBody('workflow'));
    }
    const watchOnShare = await workflowWatchOnShareRefusal(request.body, existing);
    if (watchOnShare !== undefined) return reply.status(400).send(watchOnShare);
    const parsed = UpdateWorkflowBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: 'Invalid workflow data', details: parsed.error.issues });
    }

    // Judged on the graph as it will be stored: a PATCH may send only the
    // steps or only the edges. Only when it touches the graph at all — a
    // stored legacy workflow with a cycle must still be disableable and
    // reschedulable (regression review 2026-10-03).
    if (parsed.data.steps !== undefined || parsed.data.edges !== undefined) {
      const problem = workflowGraphProblem(
        parsed.data.steps ?? existing.steps,
        parsed.data.edges ?? existing.edges,
      );
      if (problem) return reply.status(400).send(problem);
    }

    const updated = app.repos.workflows.update(id, parsed.data);
    // Re-register cron triggers with updated config
    // #158: an edit that leaves it enabled keeps a planned follow-up.
    app.syncEngine.removeWorkflowFromScheduler(id, { keepFollowUp: updated.enabled });
    app.syncEngine.addWorkflowToScheduler(updated);
    app.syncEngine.notifyOwnerUpdated(id, 'workflow', updated.enabled);
    return reply.send({ data: updated });
  });

  // ── DELETE /workflows/:id ───────────────────────────────────────────────
  // 0.10.4: a running Sicherung is stopped first (like SVC-10 for jobs), then
  // the workflow goes with its run history in one transaction. The backup
  // ledger stays — it describes archives that are still on disk.
  app.delete('/workflows/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as IdParams;
    // #46 follow-up: a builder save that changes the kind (APP-10) keeps the
    // previous versions in the undo trash restorable.
    const outcome = await app.syncEngine.deleteWorkflow(id, undefined, {
      keepUndo: keepUndoRequested(request.query),
    });
    if (outcome === 'not-found') {
      return reply.status(404).send({ error: 'Workflow not found' });
    }
    if (outcome === 'still-running') {
      return reply.status(409).send({
        error: 'The workflow is still stopping — try again in a moment',
        code: JobStateErrorCode.AlreadyRunning,
      });
    }
    return reply.status(204).send();
  });

  // ── POST /workflows/:id/run ─────────────────────────────────────────────
  // Rate-limited like POST /jobs/:id/run — workflow steps (pack/copy/delete)
  // can exhaust disk/CPU, so an unthrottled trigger is a DoS vector.
  app.post(
    '/workflows/:id/run',
    { config: { rateLimit: { max: RATE_LIMIT_RUN_MAX, timeWindow: RATE_LIMIT_WINDOW_MS } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as IdParams;
      const workflow = app.repos.workflows.findById(id);
      if (!workflow) {
        return reply.status(404).send({ error: 'Workflow not found' });
      }

      try {
        // Delegate to the SyncEngine which creates a DB run entry and manages execution
        const runId = await app.syncEngine.runWorkflow(id);
        // The engine skips (and returns '') when this workflow is already
        // running. SVC-8: say so, like POST /jobs/:id/run does, instead of
        // reporting a run that was never started as accepted.
        if (!runId) {
          return reply
            .status(409)
            .send({ error: 'Workflow is already running', code: 'ALREADY_RUNNING' });
        }
        return reply.status(202).send({ data: { runId } });
      } catch (err: unknown) {
        // A precondition, not a crash: the engine is stopping, or the run
        // the user just cancelled has not let go yet (review 2026-11-12 #47).
        // The message holds only the client-supplied id.
        if (err instanceof JobStateError) {
          return reply.status(409).send({ error: err.message, code: err.code });
        }
        // Do NOT echo err.message — a path-policy / fs error embeds absolute
        // paths (Node ErrnoException.message). Full detail stays server-side.
        logRouteError(app.log, 'Workflow run failed', { err, workflowId: id });
        const code = (err as NodeJS.ErrnoException).code;
        return reply.status(500).send({ error: 'Workflow execution failed', code });
      }
    },
  );
}
