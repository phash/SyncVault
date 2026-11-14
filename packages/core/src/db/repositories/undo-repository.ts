import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { durableWrite } from '../database.js';
import type { UndoFilter, UndoItem, UndoListItem, UndoOwner } from '../../models/types.js';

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

/**
 * Age of an undo entry: when it was written (`created_at`, schema v14). Rows
 * from before v14 got their run's start once, in the V15 migration — not the
 * run start alone at query time: a resumed run keeps its first start, so what
 * its resumed pass wrote today read as days old. Review 2026-11-12 #14: no
 * join and no expression, so `idx_undo_created` serves the age sweep and the
 * newest-first page (an index carries the rowid, so the tie-break is free).
 * A row without a write time sorts as the oldest and is never purged by age.
 */
const NEWEST_ORDER = 'ORDER BY u.created_at DESC, u.rowid DESC';
const OLDEST_FIRST = 'ORDER BY u.created_at ASC, u.rowid ASC';

interface UndoListRow extends UndoRow {
  created_at: number | null;
  owner_name: string | null;
  reversed: number;
}

/**
 * Review 2026-11-12 #57 / #55: the page row's owner and the "next run takes
 * a restore back" flag. One-way jobs (`backup`, `sync-one`) replace an
 * overwritten file with the newer source version again, and with
 * `deleteOrphans` delete a restored deleted file again. A two-way job copies
 * a restored file back, and a workflow run's entries are not judged.
 */
const LIST_SELECT = `
  SELECT u.*,
    COALESCE(j.name, w.name) AS owner_name,
    CASE WHEN j.type IN ('backup', 'sync-one')
          AND (u.action = 'overwrite' OR json_extract(j.options, '$.deleteOrphans') = 1)
      THEN 1 ELSE 0 END AS reversed
  FROM undo_items u
  LEFT JOIN runs r ON r.id = u.run_id
  LEFT JOIN jobs j ON j.id = r.job_id
  LEFT JOIN workflows w ON w.id = r.workflow_id`;

/** `q` as a LIKE pattern that matches `%`, `_` and `\` literally. */
function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** WHERE clause and parameters of a page filter. */
function filterClause(filter: UndoFilter): { where: string; params: string[] } {
  const conditions: string[] = [];
  const params: string[] = [];
  const q = filter.q?.trim() ?? '';
  if (q !== '') {
    // SQLite's LIKE folds ASCII only: "ärzte" missed "Ärzte" (#57).
    // `sv_lower` is JavaScript's Unicode lower-casing, registered below.
    conditions.push("sv_lower(u.original_path) LIKE ? ESCAPE '\\'");
    params.push(likePattern(q.toLowerCase()));
  }
  if (filter.jobId !== undefined && filter.jobId !== '') {
    // #57: a job's or a workflow's entries. A subquery, not a join, so the
    // count and the sum stay single-table statements.
    conditions.push('u.run_id IN (SELECT id FROM runs WHERE job_id = ? OR workflow_id = ?)');
    params.push(filter.jobId, filter.jobId);
  }
  return conditions.length === 0
    ? { where: '', params }
    : { where: `WHERE ${conditions.join(' AND ')}`, params };
}

function rowToUndoListItem(row: UndoListRow): UndoListItem {
  return {
    ...rowToUndoItem(row),
    changedAt: row.created_at,
    ownerName: row.owner_name,
    reversedByNextRun: row.reversed === 1,
  };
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
  private insert: Database.Statement | undefined;

  constructor(private db: Database.Database) {
    db.function('sv_lower', { deterministic: true }, (value: unknown) =>
      typeof value === 'string' ? value.toLowerCase() : value,
    );
  }

  private insertStatement(): Database.Statement {
    this.insert ??= this.db.prepare(`
      INSERT INTO undo_items
        (id, run_id, original_path, backup_path, action, size, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    return this.insert;
  }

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
   * at all. "Newest" is the start of the entry's run, then write order
   * (`rowid`): since #13 the expiry follows a setting that can change, so it
   * no longer orders entries by age.
   */
  findAll(options?: { limit?: number; offset?: number }): UndoItem[] {
    if (options?.limit === undefined && options?.offset === undefined) {
      // DB-03: bounded backstop even on the "all items" path.
      const rows = this.db
        .prepare(`SELECT u.* FROM undo_items u ${NEWEST_ORDER} LIMIT ?`)
        .all(UNPAGINATED_SAFETY_CAP) as UndoRow[];
      return rows.map(rowToUndoItem);
    }

    const limit = options?.limit ?? 200;
    const offset = options?.offset ?? 0;
    const rows = this.db
      .prepare(`SELECT u.* FROM undo_items u ${NEWEST_ORDER} LIMIT ? OFFSET ?`)
      .all(limit, offset) as UndoRow[];
    return rows.map(rowToUndoItem);
  }

  /**
   * Review 2026-11-12 #57: one page of the Undo page — newest first, with
   * the change time, the owner and the next-run flag, optionally only the
   * entries whose original path contains `q` (any case).
   */
  findPage(options: { limit: number; offset: number } & UndoFilter): UndoListItem[] {
    const { where, params } = filterClause(options);
    const rows = this.db
      .prepare(`${LIST_SELECT} ${where} ${NEWEST_ORDER} LIMIT ? OFFSET ?`)
      .all(...params, options.limit, options.offset) as UndoListRow[];
    return rows.map(rowToUndoListItem);
  }

  /** How many entries match the page filter. */
  countMatching(filter: UndoFilter): number {
    const { where, params } = filterClause(filter);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS c FROM undo_items u ${where}`)
      .get(...params) as { c: number };
    return row.c;
  }

  /** Bytes held by the entries that match the page filter. */
  totalSizeMatching(filter: UndoFilter): number {
    const { where, params } = filterClause(filter);
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(u.size), 0) AS s FROM undo_items u ${where}`)
      .get(...params) as { s: number };
    return row.s;
  }

  /**
   * Review 2026-11-12 #57: the jobs and workflows that own undo entries, by
   * name, for the Undo page's owner filter. An owner that was deleted has no
   * name left to pick and is not listed.
   */
  listOwners(): UndoOwner[] {
    return this.db
      .prepare(
        `SELECT COALESCE(r.job_id, r.workflow_id) AS id,
                COALESCE(j.name, w.name) AS name,
                COUNT(*) AS count
           FROM undo_items u
           JOIN runs r ON r.id = u.run_id
           LEFT JOIN jobs j ON j.id = r.job_id
           LEFT JOIN workflows w ON w.id = r.workflow_id
          WHERE COALESCE(j.name, w.name) IS NOT NULL
          GROUP BY COALESCE(r.job_id, r.workflow_id)
          ORDER BY sv_lower(COALESCE(j.name, w.name)), 1`,
      )
      .all() as UndoOwner[];
  }

  /**
   * `ids` in age order, newest first — the order of {@link findAll}. Ids
   * without a row follow in the order given. Review 2026-11-12 #81: a batch
   * restore runs newest first (APP-28), decided here, not by the window.
   */
  sortNewestFirst(ids: readonly string[]): string[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const known = (
      this.db
        .prepare(`SELECT u.id FROM undo_items u WHERE u.id IN (${placeholders}) ${NEWEST_ORDER}`)
        .all(...ids) as { id: string }[]
    ).map((r) => r.id);
    const seen = new Set(known);
    return [...known, ...ids.filter((id) => !seen.has(id))];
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
    // Review 2026-11-12 #136: one call per file sent to the undo trash. The
    // statement is compiled once, and the row is not read back — every field
    // of it is in hand. Still one autocommit per call: the row exists the
    // moment its file is in the trash (ENG-6), and durably (#191): a power
    // cut must not leave a trashed file without its row.
    const insert = this.insertStatement();
    durableWrite(this.db, () =>
      insert.run(
        id,
        data.runId,
        data.originalPath,
        data.backupPath,
        data.action,
        data.size,
        data.expiresAt,
        Date.now(),
      ),
    );
    return {
      id,
      runId: data.runId,
      originalPath: data.originalPath,
      backupPath: data.backupPath,
      action: data.action,
      size: data.size,
      expiresAt: data.expiresAt,
    };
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

    const insert = this.insertStatement();

    const now = Date.now();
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
          now,
        );
      }
    })();
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM undo_items WHERE id = ?').run(id);
  }

  /**
   * #46 follow-up: detach the rows of `runIds` from their runs (run_id NULL),
   * so deleting the runs does not cascade into them. Used when a builder
   * save changes an entity's kind (APP-10): the previous versions stay
   * restorable on the Undo page (it joins runs with LEFT JOIN). One
   * transaction; returns the number of rows detached.
   */
  detachFromRuns(runIds: readonly string[]): number {
    const stmt = this.db.prepare('UPDATE undo_items SET run_id = NULL WHERE run_id = ?');
    let changed = 0;
    this.db.transaction(() => {
      for (const id of runIds) changed += stmt.run(id).changes;
    })();
    return changed;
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
  /**
   * Review 2026-11-12 #13: the Undo page's "Maximalalter". Removes every entry
   * written at or before `cutoffMs` and returns the backup paths to unlink.
   * Applies a LOWERED age to entries written under the old one (their
   * `expires_at` still carries it). An entry from before schema v14 carries
   * its run start (V15 migration), so such an entry may go up to one run's
   * duration early.
   */
  purgeOlderThan(cutoffMs: number): string[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare('SELECT u.id, u.backup_path FROM undo_items u WHERE u.created_at <= ?')
        .all(cutoffMs) as { id: string; backup_path: string }[];
      const del = this.db.prepare('DELETE FROM undo_items WHERE id = ?');
      for (const row of rows) del.run(row.id);
      return rows.map((r) => r.backup_path);
    })();
  }

  /**
   * Review 2026-11-12 #13: the Undo page's "Maximalgröße". Removes the oldest
   * entries until the rest holds at most `maxBytes`, in one transaction, and
   * returns their backup paths to unlink.
   */
  purgeOldestUntilUnder(maxBytes: number): string[] {
    return this.db.transaction(() => {
      let excess = this.totalSize() - maxBytes;
      if (excess <= 0) return [];
      const rows = this.db
        .prepare(`SELECT u.id, u.backup_path, u.size FROM undo_items u ${OLDEST_FIRST}`)
        .iterate() as IterableIterator<{ id: string; backup_path: string; size: number | null }>;
      const victims: { id: string; backup_path: string }[] = [];
      for (const row of rows) {
        if (excess <= 0) break;
        victims.push(row);
        excess -= row.size ?? 0;
      }
      const del = this.db.prepare('DELETE FROM undo_items WHERE id = ?');
      for (const v of victims) del.run(v.id);
      return victims.map((v) => v.backup_path);
    })();
  }

  /**
   * Review 2026-11-12 #173: the rows the three purges above would remove —
   * expired by their own `expires_at`, written at or before `olderThan`, then
   * the oldest of the rest until it holds at most `maxBytes` — WITHOUT
   * deleting anything. The retention sweep removes each file first and then
   * deletes only the rows whose file is gone ({@link deleteByIds}): a file
   * that could not be removed keeps its row and is tried again.
   */
  retentionCandidates(limits: {
    olderThan: number;
    maxBytes: number | null;
    now?: number;
  }): Array<{ id: string; backupPath: string }> {
    const now = limits.now ?? Date.now();
    return this.db.transaction(() => {
      const picked = new Map<string, string>();
      const expired = this.db
        .prepare('SELECT id, backup_path FROM undo_items WHERE expires_at <= ?')
        .all(now) as { id: string; backup_path: string }[];
      const aged = this.db
        .prepare('SELECT u.id, u.backup_path FROM undo_items u WHERE u.created_at <= ?')
        .all(limits.olderThan) as { id: string; backup_path: string }[];
      for (const row of [...expired, ...aged]) picked.set(row.id, row.backup_path);
      if (limits.maxBytes !== null) {
        let excess = this.totalSize() - limits.maxBytes;
        const sizes = this.db.prepare('SELECT size FROM undo_items WHERE id = ?');
        for (const id of picked.keys()) {
          const row = sizes.get(id) as { size: number | null } | undefined;
          excess -= row?.size ?? 0;
        }
        if (excess > 0) {
          const rows = this.db
            .prepare(`SELECT u.id, u.backup_path, u.size FROM undo_items u ${OLDEST_FIRST}`)
            .iterate() as IterableIterator<{
            id: string;
            backup_path: string;
            size: number | null;
          }>;
          for (const row of rows) {
            if (excess <= 0) break;
            if (picked.has(row.id)) continue;
            picked.set(row.id, row.backup_path);
            excess -= row.size ?? 0;
          }
        }
      }
      return [...picked].map(([id, backupPath]) => ({ id, backupPath }));
    })();
  }

  /** #173: delete the given rows (the sweep removed their files), in one transaction. */
  deleteByIds(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const del = this.db.prepare('DELETE FROM undo_items WHERE id = ?');
    this.db.transaction(() => {
      for (const id of ids) del.run(id);
    })();
  }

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
