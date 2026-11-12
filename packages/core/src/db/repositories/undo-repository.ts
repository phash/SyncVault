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

/**
 * DB-03 (v0.5.x): hard ceiling for the "all items" (no limit/offset) branch
 * so a runaway table cannot block the event loop or materialise a multi-MB
 * array in one synchronous `.all()`. The API layer paginates with explicit
 * limit/offset; this is purely a backstop. Generous enough for any realistic
 * single-view set.
 */
const UNPAGINATED_SAFETY_CAP = 1000;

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

  /**
   * SEC/Perf (v0.4.2 audit): paginate. Undo rows accrue one per
   * overwritten/deleted file across every run, so the table is unbounded —
   * returning all of them in one synchronous `.all()` blocks the event loop
   * and ships a multi-MB payload (the same Perf-H3 problem already fixed for
   * run logs). `limit`/`offset` are optional so existing callers keep the
   * all-items behaviour.
   *
   * Review 2026-11-12 #14: newest first. The list used to be ordered by
   * `expires_at ASC`, so with more than one page of entries the files of the
   * most recent run — the ones a user opens this page for — were on no page
   * at all. `rowid` breaks ties in write order (one batch shares an expiry).
   */
  findAll(options?: { limit?: number; offset?: number }): UndoItem[] {
    if (options?.limit === undefined && options?.offset === undefined) {
      // DB-03: bounded backstop even on the "all items" path.
      const rows = this.db
        .prepare('SELECT * FROM undo_items ORDER BY expires_at DESC, rowid DESC LIMIT ?')
        .all(UNPAGINATED_SAFETY_CAP) as UndoRow[];
      return rows.map(rowToUndoItem);
    }

    const limit = options?.limit ?? 200;
    const offset = options?.offset ?? 0;
    const rows = this.db
      .prepare('SELECT * FROM undo_items ORDER BY expires_at DESC, rowid DESC LIMIT ? OFFSET ?')
      .all(limit, offset) as UndoRow[];
    return rows.map(rowToUndoItem);
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM undo_items').get() as { c: number };
    return row.c;
  }

  /** Bytes held by every undo entry — the real total, not one page's. */
  totalSize(): number {
    const row = this.db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM undo_items').get() as {
      s: number;
    };
    return row.s;
  }

  findById(id: string): UndoItem | null {
    const row = this.db.prepare('SELECT * FROM undo_items WHERE id = ?').get(id) as
      | UndoRow
      | undefined;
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

    this.db
      .prepare(
        `
      INSERT INTO undo_items (id, run_id, original_path, backup_path, action, size, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        id,
        data.runId,
        data.originalPath,
        data.backupPath,
        data.action,
        data.size,
        data.expiresAt,
      );

    return this.findById(id)!;
  }

  /**
   * Perf audit (2026-05) H2: batch-insert undo items in a single transaction.
   * The sync executor emits one undo-backup event per overwritten/deleted
   * file; running each through `create()` meant ~1 WAL fsync per file, which
   * throttled delete/overwrite-heavy syncs. Prepare-once + one transaction,
   * mirroring LogRepository.createMany. A generated id is assigned per row.
   */
  createMany(items: Omit<UndoItem, 'id'>[]): void {
    if (items.length === 0) return;

    const insert = this.db.prepare(`
      INSERT INTO undo_items (id, run_id, original_path, backup_path, action, size, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    this.db.transaction(() => {
      for (const item of items) {
        insert.run(
          crypto.randomUUID(),
          item.runId,
          item.originalPath,
          item.backupPath,
          item.action,
          item.size,
          item.expiresAt,
        );
      }
    })();
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM undo_items WHERE id = ?').run(id);
  }

  deleteExpired(): number {
    const now = Date.now();
    const result = this.db.prepare('DELETE FROM undo_items WHERE expires_at <= ?').run(now);
    return result.changes;
  }

  /**
   * UNDO-RETENTION-1: atomically delete every expired undo row and return the
   * backup file paths that were removed, so the caller can unlink the physical
   * backup files from disk. Without a scheduled caller for this, the documented
   * 30-day retention was never enforced and both the table and the on-disk
   * undo-trash grew without bound. Select + delete run in one transaction so an
   * item cannot expire between the two statements and leave an orphan file.
   */
  purgeExpired(): string[] {
    const now = Date.now();
    return this.db.transaction(() => {
      const rows = this.db
        .prepare('SELECT backup_path FROM undo_items WHERE expires_at <= ?')
        .all(now) as { backup_path: string }[];
      this.db.prepare('DELETE FROM undo_items WHERE expires_at <= ?').run(now);
      return rows.map((r) => r.backup_path);
    })();
  }
}
