import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { durableWrite, reclaimFreePages } from '../database.js';
import { RunStatus } from '../../models/types.js';
import type { Run, RunKind, RunOwner } from '../../models/types.js';

interface RunRow {
  id: string;
  /** NULL for a workflow run (V11). */
  job_id: string | null;
  /** NULL for a job run (V11). The table CHECK keeps exactly one of the two set. */
  workflow_id: string | null;
  status: string;
  started_at: number;
  finished_at: number | null;
  files_scanned: number;
  files_copied: number;
  files_deleted: number;
  files_skipped: number;
  bytes_total: number;
  error_message: string | null;
  remaining_plan: string | null;
  /** NULL for a run recorded before V12. */
  throughput_bytes: number | null;
  /** V13 (#53). */
  error_code: string | null;
  /** V16 (#15): when the run was paused; NULL for a run never paused. */
  paused_at: number | null;
}

function rowToRun(row: RunRow): Run {
  const kind: RunKind = row.workflow_id !== null ? 'workflow' : 'job';
  return {
    id: row.id,
    // The owner's id, whichever kind (0.10.4 §A.2). The V11 CHECK makes
    // exactly one column non-NULL, so the '' fallback is unreachable for any
    // row the schema accepted.
    jobId: row.workflow_id ?? row.job_id ?? '',
    kind,
    status: row.status as RunStatus,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    filesScanned: row.files_scanned,
    filesCopied: row.files_copied,
    filesDeleted: row.files_deleted,
    filesSkipped: row.files_skipped,
    bytesTotal: row.bytes_total,
    errorMessage: row.error_message,
    remainingPlan: row.remaining_plan,
    throughputBytes: row.throughput_bytes ?? null,
    errorCode: row.error_code ?? null,
    pausedAt: row.paused_at ?? null,
  };
}

/** The owner columns of an INSERT — exactly one of them is set. */
function ownerColumns(owner: RunOwner): { jobId: string | null; workflowId: string | null } {
  return 'workflowId' in owner
    ? { jobId: null, workflowId: owner.workflowId }
    : { jobId: owner.jobId, workflowId: null };
}

export class RunRepository {
  constructor(private db: Database.Database) {}

  findAll(options?: { limit?: number; offset?: number }): Run[] {
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;
    const rows = this.db
      .prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as RunRow[];
    return rows.map(rowToRun);
  }

  findById(id: string): Run | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /** Total run count — lets list endpoints report `pagination.total`. */
  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM runs').get() as { c: number };
    return row.c;
  }

  /** Run count for one job — `pagination.total` on `GET /jobs/:id/runs`. */
  countByJobId(jobId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM runs WHERE job_id = ?').get(jobId) as {
      c: number;
    };
    return row.c;
  }

  /** Run count for one workflow — `pagination.total` on `GET /workflows/:id/runs`. */
  countByWorkflowId(workflowId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM runs WHERE workflow_id = ?')
      .get(workflowId) as { c: number };
    return row.c;
  }

  /** Runs of a JOB, newest first. A workflow's runs: {@link findByWorkflowId}. */
  findByJobId(jobId: string, options?: { limit?: number; offset?: number }): Run[] {
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?')
      .all(jobId, limit, offset) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * Runs of one workflow (a Sicherung), newest first — served by
   * `idx_runs_workflow_started` (V11).
   */
  findByWorkflowId(workflowId: string, options?: { limit?: number; offset?: number }): Run[] {
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE workflow_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?')
      .all(workflowId, limit, offset) as RunRow[];
    return rows.map(rowToRun);
  }

  /**
   * The run that stands for an owner's LAST RUN — on the job card, the
   * dashboard row and the mobile list (final review I-5): the newest run that
   * is not `skipped`, and the newest skipped one only when there is nothing
   * else.
   *
   * A skipped row is written WHILE a run is still going (a cron tick, a
   * watcher or an API start that found it busy) and carries a newer
   * `started_at`. Picked by date alone it hid the real run: a Sicherung whose
   * first multi-hour NAS backup failed showed "Übersprungen" instead of
   * "Fehler", and "Jetzt ausführen" was offered again mid-run.
   *
   * Two index seeks (`idx_runs_job_started` / `idx_runs_workflow_started`);
   * the column comes from a fixed pair, never from input.
   */
  findLatestByOwner(owner: RunOwner): Run | null {
    const [column, id] =
      'workflowId' in owner ? ['workflow_id', owner.workflowId] : ['job_id', owner.jobId];
    const real = this.db
      .prepare(
        `SELECT * FROM runs WHERE ${column} = ? AND status <> ? ORDER BY started_at DESC LIMIT 1`,
      )
      .get(id, RunStatus.Skipped) as RunRow | undefined;
    if (real) return rowToRun(real);
    const skipped = this.db
      .prepare(`SELECT * FROM runs WHERE ${column} = ? ORDER BY started_at DESC LIMIT 1`)
      .get(id) as RunRow | undefined;
    return skipped ? rowToRun(skipped) : null;
  }

  findLatestByJobIdAndStatus(jobId: string, status: RunStatus): Run | null {
    const row = this.db
      .prepare(
        'SELECT * FROM runs WHERE job_id = ? AND status = ? ORDER BY started_at DESC LIMIT 1',
      )
      .get(jobId, status) as RunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /**
   * S4 (audit v0.4.2 re-review): mark every `status='running'` row as
   * error at service startup. Without this sweep, a process crash
   * (OOM, power loss, taskkill) leaves rows stuck in 'running' forever,
   * and the UI shows a ghost active job on the Dashboard + `GET /api/runs`
   * returns a run that never finishes. Covers job AND workflow runs —
   * a Sicherung killed mid-archive is closed the same way (0.10.4).
   *
   * Returns the number of rows that were swept.
   */
  sweepOrphanRunningRuns(errorMessage = 'Service restarted mid-run'): number {
    return this.sweepOrphanRunningRunsDetailed(errorMessage).length;
  }

  /**
   * As {@link sweepOrphanRunningRuns}, returning the swept rows with their
   * owner (review 2026-11-12 #13: the temp-file sweep walks only the folders
   * of jobs that were interrupted). Read and update in one transaction, so a
   * row is reported exactly when it is swept.
   */
  sweepOrphanRunningRunsDetailed(
    errorMessage = 'Service restarted mid-run',
  ): Array<{ id: string; jobId: string | null; workflowId: string | null }> {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare("SELECT id, job_id, workflow_id FROM runs WHERE status = 'running'")
        .all() as Array<{ id: string; job_id: string | null; workflow_id: string | null }>;
      this.db
        .prepare(
          "UPDATE runs SET status = 'error', finished_at = ?, error_message = ? WHERE status = 'running'",
        )
        .run(Date.now(), errorMessage);
      return rows.map((r) => ({ id: r.id, jobId: r.job_id, workflowId: r.workflow_id }));
    })();
  }

  /**
   * Start a run for a job or (0.10.4) a workflow. The owner decides which
   * column is written; the V11 CHECK refuses a row with both or neither.
   */
  create(owner: RunOwner): Run {
    const id = crypto.randomUUID();
    const { jobId, workflowId } = ownerColumns(owner);

    this.db
      .prepare(
        'INSERT INTO runs (id, job_id, workflow_id, status, started_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, jobId, workflowId, RunStatus.Running, Date.now());

    return this.findById(id)!;
  }

  /** A run that did not happen (already running) — recorded with its reason. */
  createSkipped(owner: RunOwner, reason: string, errorCode: string | null = null): Run {
    const id = crypto.randomUUID();
    const now = Date.now();
    const { jobId, workflowId } = ownerColumns(owner);

    this.db
      .prepare(
        `INSERT INTO runs (id, job_id, workflow_id, status, started_at, finished_at, error_message, error_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, jobId, workflowId, RunStatus.Skipped, now, now, reason, errorCode);

    return this.findById(id)!;
  }

  updateStatus(id: string, status: RunStatus, errorMessage?: string): void {
    if (errorMessage !== undefined) {
      this.db
        .prepare('UPDATE runs SET status = ?, error_message = ? WHERE id = ?')
        .run(status, errorMessage, id);
    } else {
      this.db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, id);
    }
  }

  updateStats(
    id: string,
    stats: {
      filesScanned?: number;
      filesCopied?: number;
      filesDeleted?: number;
      filesSkipped?: number;
      bytesTotal?: number;
      throughputBytes?: number;
    },
  ): void {
    const setClauses: string[] = [];
    const params: unknown[] = [];

    if (stats.filesScanned !== undefined) {
      setClauses.push('files_scanned = ?');
      params.push(stats.filesScanned);
    }
    if (stats.filesCopied !== undefined) {
      setClauses.push('files_copied = ?');
      params.push(stats.filesCopied);
    }
    if (stats.filesDeleted !== undefined) {
      setClauses.push('files_deleted = ?');
      params.push(stats.filesDeleted);
    }
    if (stats.filesSkipped !== undefined) {
      setClauses.push('files_skipped = ?');
      params.push(stats.filesSkipped);
    }
    if (stats.throughputBytes !== undefined) {
      setClauses.push('throughput_bytes = ?');
      params.push(stats.throughputBytes);
    }
    if (stats.bytesTotal !== undefined) {
      setClauses.push('bytes_total = ?');
      params.push(stats.bytesTotal);
    }

    if (setClauses.length === 0) {
      return;
    }

    params.push(id);
    this.db.prepare(`UPDATE runs SET ${setClauses.join(', ')} WHERE id = ?`).run(...params);
  }

  /** `errorCode` (#53): the reason's stable code, stored beside the message. */
  markAsFinished(id: string, status: RunStatus, errorMessage?: string, errorCode?: string): void {
    const now = Date.now();
    // REL-04: idempotent finalize — only a still-active run (running or
    // paused) may transition to a terminal status. A second finalize (e.g.
    // the shutdown-deadline loop racing executeSync's own finalize, or
    // cancelJob racing the executor's abort-return) is a no-op, so a
    // force-cancelled run can never be flipped back to Success. The orphan
    // sweep's `status='running'` targeting is unaffected.
    const activeClause = "status IN ('running', 'paused')";
    // #191: durable — the outcome of the run, and with it every row the run
    // wrote before, survives a power cut.
    if (errorMessage !== undefined) {
      const stmt = this.db.prepare(
        `UPDATE runs SET status = ?, finished_at = ?, error_message = ?, error_code = ? WHERE id = ? AND ${activeClause}`,
      );
      durableWrite(this.db, () => stmt.run(status, now, errorMessage, errorCode ?? null, id));
    } else {
      const stmt = this.db.prepare(
        `UPDATE runs SET status = ?, finished_at = ? WHERE id = ? AND ${activeClause}`,
      );
      durableWrite(this.db, () => stmt.run(status, now, id));
    }
  }

  markAsPaused(id: string, remainingPlan: string): void {
    this.db
      .prepare('UPDATE runs SET status = ?, remaining_plan = ?, paused_at = ? WHERE id = ?')
      .run(RunStatus.Paused, remainingPlan, Date.now(), id);
  }

  clearRemainingPlan(id: string): void {
    this.db.prepare('UPDATE runs SET remaining_plan = NULL WHERE id = ?').run(id);
  }

  /**
   * Review 2026-11-12 #37: one bounded step of pruning the run history.
   *
   * Candidates are finished runs (success, warning, error, cancelled,
   * skipped) that ended before `cutoff` — never a running or paused run
   * (resume and the orphan sweep need them), never one that still has undo
   * entries (the cascade would drop restorable files from the Undo page),
   * and never the newest run of its job or Sicherung ("last run" keeps
   * working). Up to `maxRuns` of them are taken, oldest first. Their log rows
   * go first, at most `maxLogs` per call; the runs themselves only once
   * their logs are gone, so no single statement deletes an unbounded number
   * of rows. `more` says another call may find work. `backup_artifacts` is
   * never touched: the retention ledger does not depend on runs.
   *
   * When `RunStatus` gains a state, decide here whether it is "finished".
   */
  /**
   * Review 2026-11-12 #74: give up to `maxPages` of the pages a prune freed
   * back to the file system; returns how many are still free.
   */
  reclaimFreePages(maxPages: number): number {
    return reclaimFreePages(this.db, maxPages);
  }

  pruneHistoryChunk(opts: { cutoff: number; maxRuns: number; maxLogs: number }): {
    runsDeleted: number;
    logsDeleted: number;
    more: boolean;
  } {
    return this.db.transaction(() => {
      const ids = (
        this.db
          .prepare(
            `SELECT r.id FROM runs r
              WHERE r.status IN ('success', 'warning', 'error', 'cancelled', 'skipped')
                AND COALESCE(r.finished_at, r.started_at) < ?
                AND NOT EXISTS (SELECT 1 FROM undo_items u WHERE u.run_id = r.id)
                AND r.started_at < CASE
                      WHEN r.job_id IS NOT NULL
                        THEN (SELECT MAX(x.started_at) FROM runs x WHERE x.job_id = r.job_id)
                      ELSE (SELECT MAX(x.started_at) FROM runs x WHERE x.workflow_id = r.workflow_id)
                    END
              ORDER BY r.started_at
              LIMIT ?`,
          )
          .all(opts.cutoff, opts.maxRuns) as { id: string }[]
      ).map((r) => r.id);
      if (ids.length === 0) return { runsDeleted: 0, logsDeleted: 0, more: false };

      const list = ids.map(() => '?').join(', ');
      const logsDeleted = this.db
        .prepare(
          `DELETE FROM logs WHERE id IN (SELECT id FROM logs WHERE run_id IN (${list}) LIMIT ?)`,
        )
        .run(...ids, opts.maxLogs).changes;
      if (logsDeleted >= opts.maxLogs) return { runsDeleted: 0, logsDeleted, more: true };

      const runsDeleted = this.db
        .prepare(`DELETE FROM runs WHERE id IN (${list})`)
        .run(...ids).changes;
      return { runsDeleted, logsDeleted, more: ids.length >= opts.maxRuns };
    })();
  }

  /**
   * Delete every run of a workflow; their `logs` rows follow by cascade.
   * Called by `WorkflowRepository.delete` inside its transaction (0.10.4
   * §A.5) — `workflow_id` has no foreign key, so this is the only path that
   * removes workflow runs. Returns the number of runs deleted.
   */
  deleteByWorkflowId(workflowId: string): number {
    return this.db.prepare('DELETE FROM runs WHERE workflow_id = ?').run(workflowId).changes;
  }
}
