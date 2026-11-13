// ---------------------------------------------------------------------------
// SyncVault — BackupArtifactRepository
// ---------------------------------------------------------------------------
// The ledger of artifacts a Sicherung job produced. It is the ONLY authority
// the retention step consults before deleting anything — see
// `workflow/operations/retention.ts` for the five guards built on top of it.
// ---------------------------------------------------------------------------

import type Database from 'better-sqlite3';
import { durableWrite } from '../database.js';

export interface BackupArtifact {
  id: string;
  workflowId: string;
  runId: string;
  /** Absolute path of the archive file or the run folder. */
  path: string;
  kind: 'archive' | 'directory';
  /** Literal part of the name template — the retention prefix guard. */
  namePrefix: string;
  /** Destination folder as configured at creation time. */
  destDir: string;
  size: number;
  createdAt: number;
  /**
   * SHA-256 (hex) of the archive as read back from the destination (V11,
   * 0.10.4 §C). NULL for rows written before V11 and for unpacked backups.
   */
  sha256: string | null;
}

/** What `insert` takes: the hash is optional, everything else required. */
export type NewBackupArtifact = Omit<BackupArtifact, 'sha256'> & { sha256?: string | null };

interface BackupArtifactRow {
  id: string;
  workflow_id: string;
  run_id: string;
  path: string;
  kind: string;
  name_prefix: string;
  dest_dir: string;
  size: number;
  created_at: number;
  sha256: string | null;
}

function rowToArtifact(row: BackupArtifactRow): BackupArtifact {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    runId: row.run_id,
    path: row.path,
    // The CHECK constraint restricts the column to these two values, so the
    // narrowing is sound for any row the schema accepted.
    kind: row.kind === 'directory' ? 'directory' : 'archive',
    namePrefix: row.name_prefix,
    destDir: row.dest_dir,
    size: row.size,
    createdAt: row.created_at,
    sha256: row.sha256,
  };
}

export class BackupArtifactRepository {
  constructor(private readonly db: Database.Database) {}

  /** #191: durable — the archive this row describes is already on disk. */
  insert(a: NewBackupArtifact): void {
    const stmt = this.db.prepare(
      `INSERT INTO backup_artifacts
           (id, workflow_id, run_id, path, kind, name_prefix, dest_dir, size, created_at, sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    durableWrite(this.db, () =>
      stmt.run(
        a.id,
        a.workflowId,
        a.runId,
        a.path,
        a.kind,
        a.namePrefix,
        a.destDir,
        a.size,
        a.createdAt,
        a.sha256 ?? null,
      ),
    );
  }

  /** Newest first — the order the retention planner expects. */
  listByWorkflow(workflowId: string, limit?: number, offset = 0): BackupArtifact[] {
    const sql =
      `SELECT * FROM backup_artifacts WHERE workflow_id = ? ORDER BY created_at DESC, id ASC` +
      (limit === undefined ? '' : ' LIMIT ? OFFSET ?');
    const rows = (
      limit === undefined
        ? this.db.prepare(sql).all(workflowId)
        : this.db.prepare(sql).all(workflowId, limit, offset)
    ) as BackupArtifactRow[];
    return rows.map(rowToArtifact);
  }

  findById(id: string): BackupArtifact | null {
    const row = this.db.prepare('SELECT * FROM backup_artifacts WHERE id = ?').get(id) as
      | BackupArtifactRow
      | undefined;
    return row ? rowToArtifact(row) : null;
  }

  findByPath(p: string): BackupArtifact | null {
    const row = this.db.prepare('SELECT * FROM backup_artifacts WHERE path = ?').get(p) as
      | BackupArtifactRow
      | undefined;
    return row ? rowToArtifact(row) : null;
  }

  /** #191: durable — retention calls this after the archive was deleted. */
  deleteById(id: string): void {
    const stmt = this.db.prepare('DELETE FROM backup_artifacts WHERE id = ?');
    durableWrite(this.db, () => stmt.run(id));
  }

  /** Not called by the job-delete path on purpose — see the V9 migration note. */
  deleteByWorkflowId(workflowId: string): number {
    return this.db.prepare('DELETE FROM backup_artifacts WHERE workflow_id = ?').run(workflowId)
      .changes;
  }
}
