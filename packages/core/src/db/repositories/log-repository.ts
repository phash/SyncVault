import type Database from 'better-sqlite3';
import type { LogEntry, LogLevel } from '../../models/types.js';

interface LogRow {
  id: number;
  run_id: string;
  level: string;
  message: string;
  file_path: string | null;
  timestamp: number;
}

function rowToLogEntry(row: LogRow): LogEntry {
  return {
    id: row.id,
    runId: row.run_id,
    level: row.level as LogLevel,
    message: row.message,
    filePath: row.file_path,
    timestamp: row.timestamp,
  };
}

export class LogRepository {
  constructor(private db: Database.Database) {}

  findByRunId(runId: string): LogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM logs WHERE run_id = ? ORDER BY timestamp ASC, id ASC')
      .all(runId) as LogRow[];
    return rows.map(rowToLogEntry);
  }

  create(data: Omit<LogEntry, 'id'>): LogEntry {
    const result = this.db.prepare(`
      INSERT INTO logs (run_id, level, message, file_path, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `).run(data.runId, data.level, data.message, data.filePath, data.timestamp);

    const id = Number(result.lastInsertRowid);
    return {
      id,
      ...data,
    };
  }

  createMany(entries: Omit<LogEntry, 'id'>[]): void {
    const insert = this.db.prepare(`
      INSERT INTO logs (run_id, level, message, file_path, timestamp)
      VALUES (?, ?, ?, ?, ?)
    `);

    this.db.transaction(() => {
      for (const entry of entries) {
        insert.run(entry.runId, entry.level, entry.message, entry.filePath, entry.timestamp);
      }
    })();
  }

  deleteByRunId(runId: string): void {
    this.db.prepare('DELETE FROM logs WHERE run_id = ?').run(runId);
  }
}
