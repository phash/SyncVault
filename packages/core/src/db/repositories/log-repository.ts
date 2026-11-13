import type Database from 'better-sqlite3';
import type { LogEntry, LogLevel, LogParams } from '../../models/types.js';

interface LogRow {
  id: number;
  run_id: string;
  level: string;
  message: string;
  file_path: string | null;
  timestamp: number;
  /** V13 (#53). */
  code: string | null;
  /** V17 (#58): JSON object of flat values. */
  params: string | null;
}

/** #58: a stored params value, or null when it is missing or not flat. */
function parseParams(raw: string | null): LogParams | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, v] of Object.entries(value)) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return null;
    out[key] = v;
  }
  return out;
}

function serializeParams(params: LogParams | null | undefined): string | null {
  return params === undefined || params === null ? null : JSON.stringify(params);
}

/**
 * DB-03 (v0.5.x): hard ceiling for the "all logs" (no limit/offset) branch so
 * a run with tens of thousands of per-file log rows cannot block the event
 * loop or materialise a multi-MB array in one synchronous `.all()`. The API
 * layer paginates with explicit limit/offset; this is purely a backstop.
 */
const UNPAGINATED_SAFETY_CAP = 1000;

function rowToLogEntry(row: LogRow): LogEntry {
  return {
    id: row.id,
    runId: row.run_id,
    level: row.level as LogLevel,
    message: row.message,
    filePath: row.file_path,
    timestamp: row.timestamp,
    code: row.code ?? null,
    params: parseParams(row.params ?? null),
  };
}

/** `AND level IN (?, …)` for a non-empty level list, else nothing. */
function levelFilter(levels: readonly LogLevel[] | undefined): {
  clause: string;
  params: string[];
} {
  if (!levels || levels.length === 0) return { clause: '', params: [] };
  return {
    clause: ` AND level IN (${levels.map(() => '?').join(', ')})`,
    params: [...levels],
  };
}

export class LogRepository {
  constructor(private db: Database.Database) {}

  /**
   * Perf audit (2026-05) H3: paginate the run-detail log query. The sync
   * engine writes one log row per copied/deleted file, so a large run can
   * produce tens of thousands of rows; returning them all in one response
   * blocked the event loop (synchronous better-sqlite3 `.all()`) and shipped
   * a multi-MB payload. The `idx_logs_run_id_ts` covering index (V7) serves
   * both the filter and the `ORDER BY` directly. `limit`/`offset` are optional
   * so existing callers keep the all-logs behaviour.
   */
  findByRunId(
    runId: string,
    options?: { limit?: number; offset?: number; levels?: readonly LogLevel[] },
  ): LogEntry[] {
    // Review 2026-11-12 #59: only these levels ("Nur Warnungen und Fehler").
    // One placeholder per level, never the value in the SQL text.
    const { clause, params } = levelFilter(options?.levels);
    if (options?.limit === undefined && options?.offset === undefined) {
      // DB-03: bounded backstop even on the "all logs" path.
      const rows = this.db
        .prepare(
          `SELECT * FROM logs WHERE run_id = ?${clause} ORDER BY timestamp ASC, id ASC LIMIT ?`,
        )
        .all(runId, ...params, UNPAGINATED_SAFETY_CAP) as LogRow[];
      return rows.map(rowToLogEntry);
    }

    const limit = options?.limit ?? 200;
    const offset = options?.offset ?? 0;
    const rows = this.db
      .prepare(
        `SELECT * FROM logs WHERE run_id = ?${clause} ORDER BY timestamp ASC, id ASC LIMIT ? OFFSET ?`,
      )
      .all(runId, ...params, limit, offset) as LogRow[];
    return rows.map(rowToLogEntry);
  }

  /** The run's log rows, or only those of `levels` when given (#59). */
  countByRunId(runId: string, levels?: readonly LogLevel[]): number {
    const { clause, params } = levelFilter(levels);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM logs WHERE run_id = ?${clause}`)
      .get(runId, ...params) as { c: number };
    return row.c;
  }

  create(data: Omit<LogEntry, 'id'>): LogEntry {
    const result = this.db
      .prepare(
        `
      INSERT INTO logs (run_id, level, message, file_path, timestamp, code, params)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        data.runId,
        data.level,
        data.message,
        data.filePath,
        data.timestamp,
        data.code ?? null,
        serializeParams(data.params),
      );

    const id = Number(result.lastInsertRowid);
    return {
      id,
      ...data,
      code: data.code ?? null,
      params: data.params ?? null,
    };
  }

  createMany(entries: Omit<LogEntry, 'id'>[]): void {
    const insert = this.db.prepare(`
      INSERT INTO logs (run_id, level, message, file_path, timestamp, code, params)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    this.db.transaction(() => {
      for (const entry of entries) {
        insert.run(
          entry.runId,
          entry.level,
          entry.message,
          entry.filePath,
          entry.timestamp,
          entry.code ?? null,
          serializeParams(entry.params),
        );
      }
    })();
  }

  deleteByRunId(runId: string): void {
    this.db.prepare('DELETE FROM logs WHERE run_id = ?').run(runId);
  }
}
