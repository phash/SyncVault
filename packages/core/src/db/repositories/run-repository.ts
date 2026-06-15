import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { RunStatus } from '../../models/types.js';
import type { Run } from '../../models/types.js';

interface RunRow {
  id: string;
  job_id: string;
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
}

function rowToRun(row: RunRow): Run {
  return {
    id: row.id,
    jobId: row.job_id,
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
  };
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

  findByJobId(jobId: string, options?: { limit?: number; offset?: number }): Run[] {
    const limit = options?.limit ?? 100;
    const offset = options?.offset ?? 0;
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ? OFFSET ?')
      .all(jobId, limit, offset) as RunRow[];
    return rows.map(rowToRun);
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
   * cancelled at service startup. Without this sweep, a process crash
   * (OOM, power loss, taskkill) leaves rows stuck in 'running' forever,
   * and the UI shows a ghost active job on the Dashboard + `GET /api/runs`
   * returns a run that never finishes.
   *
   * Returns the number of rows that were swept.
   */
  sweepOrphanRunningRuns(errorMessage = 'Service restarted mid-run'): number {
    const result = this.db
      .prepare(
        "UPDATE runs SET status = 'error', finished_at = ?, error_message = ? WHERE status = 'running'",
      )
      .run(Date.now(), errorMessage);
    return result.changes;
  }

  create(data: { jobId: string }): Run {
    const id = crypto.randomUUID();
    const now = Date.now();

    this.db
      .prepare(
        `
      INSERT INTO runs (id, job_id, status, started_at)
      VALUES (?, ?, ?, ?)
    `,
      )
      .run(id, data.jobId, RunStatus.Running, now);

    return this.findById(id)!;
  }

  createSkipped(data: { jobId: string; reason: string }): Run {
    const id = crypto.randomUUID();
    const now = Date.now();

    this.db
      .prepare(
        `
      INSERT INTO runs (id, job_id, status, started_at, finished_at, error_message)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
      )
      .run(id, data.jobId, RunStatus.Skipped, now, now, data.reason);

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

  markAsFinished(id: string, status: RunStatus, errorMessage?: string): void {
    const now = Date.now();
    // REL-04: idempotent finalize — only a still-active run (running or
    // paused) may transition to a terminal status. A second finalize (e.g.
    // the shutdown-deadline loop racing executeSync's own finalize, or
    // cancelJob racing the executor's abort-return) is a no-op, so a
    // force-cancelled run can never be flipped back to Success. The orphan
    // sweep's `status='running'` targeting is unaffected.
    const activeClause = "status IN ('running', 'paused')";
    if (errorMessage !== undefined) {
      this.db
        .prepare(
          `UPDATE runs SET status = ?, finished_at = ?, error_message = ? WHERE id = ? AND ${activeClause}`,
        )
        .run(status, now, errorMessage, id);
    } else {
      this.db
        .prepare(`UPDATE runs SET status = ?, finished_at = ? WHERE id = ? AND ${activeClause}`)
        .run(status, now, id);
    }
  }

  markAsPaused(id: string, remainingPlan: string): void {
    this.db
      .prepare('UPDATE runs SET status = ?, remaining_plan = ? WHERE id = ?')
      .run(RunStatus.Paused, remainingPlan, id);
  }

  clearRemainingPlan(id: string): void {
    this.db.prepare('UPDATE runs SET remaining_plan = NULL WHERE id = ?').run(id);
  }
}
