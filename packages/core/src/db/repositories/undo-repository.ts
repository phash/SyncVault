import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { UndoItem } from '../../models/types.js';

interface UndoRow {
  id: string;
  run_id: string;
  original_path: string;
  backup_path: string;
  action: string;
  size: number | null;
  expires_at: number;
}

function rowToUndoItem(row: UndoRow): UndoItem {
  return {
    id: row.id,
    runId: row.run_id,
    originalPath: row.original_path,
    backupPath: row.backup_path,
    action: row.action as 'overwrite' | 'delete',
    size: row.size ?? 0,
    expiresAt: row.expires_at,
  };
}

export class UndoRepository {
  constructor(private db: Database.Database) {}

  findAll(): UndoItem[] {
    const rows = this.db.prepare('SELECT * FROM undo_items ORDER BY expires_at ASC').all() as UndoRow[];
    return rows.map(rowToUndoItem);
  }

  findById(id: string): UndoItem | null {
    const row = this.db.prepare('SELECT * FROM undo_items WHERE id = ?').get(id) as UndoRow | undefined;
    return row ? rowToUndoItem(row) : null;
  }

  findByRunId(runId: string): UndoItem[] {
    const rows = this.db
      .prepare('SELECT * FROM undo_items WHERE run_id = ? ORDER BY expires_at ASC')
      .all(runId) as UndoRow[];
    return rows.map(rowToUndoItem);
  }

  create(data: Omit<UndoItem, 'id'>): UndoItem {
    const id = crypto.randomUUID();

    this.db.prepare(`
      INSERT INTO undo_items (id, run_id, original_path, backup_path, action, size, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, data.runId, data.originalPath, data.backupPath, data.action, data.size, data.expiresAt);

    return this.findById(id)!;
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM undo_items WHERE id = ?').run(id);
  }

  deleteExpired(): number {
    const now = Date.now();
    const result = this.db.prepare('DELETE FROM undo_items WHERE expires_at <= ?').run(now);
    return result.changes;
  }
}
