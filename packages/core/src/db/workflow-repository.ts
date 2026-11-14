// ---------------------------------------------------------------------------
// SyncVault — Workflow Repository
// ---------------------------------------------------------------------------
// SQLite CRUD for Workflow entities (parallel to the Job model).
// ---------------------------------------------------------------------------

import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Workflow, WorkflowStep, WorkflowEdge } from '../workflow/workflow-types.js';
import type { Trigger } from '../models/types.js';
import { RunRepository } from './repositories/run-repository.js';
import { logDamagedRow, mapSkippingDamaged, parseColumn } from './repositories/damaged-row.js';
import type { DamagedRowInfo, DamagedRowOptions } from './repositories/damaged-row.js';

interface WorkflowRow {
  id: string;
  name: string;
  description: string | null;
  steps_json: string;
  edges_json: string;
  triggers_json: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

function rowToWorkflow(row: WorkflowRow): Workflow {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    steps: parseColumn('workflows', row.id, 'steps_json', row.steps_json) as WorkflowStep[],
    edges: parseColumn('workflows', row.id, 'edges_json', row.edges_json) as WorkflowEdge[],
    triggers: parseColumn('workflows', row.id, 'triggers_json', row.triggers_json) as Trigger[],
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type CreateWorkflowData = Omit<Workflow, 'id' | 'createdAt' | 'updatedAt'>;
export type UpdateWorkflowData = Partial<CreateWorkflowData>;

export class WorkflowRepository {
  private readonly runs: RunRepository;
  private readonly reportDamaged: (info: DamagedRowInfo) => void;
  private readonly damagedSeen = new Set<string>();

  constructor(
    private db: Database.Database,
    opts: DamagedRowOptions = {},
  ) {
    this.runs = new RunRepository(db);
    this.reportDamaged = opts.onDamagedRow ?? logDamagedRow;
  }

  /** #195: a row whose JSON cannot be read is left out and reported. */
  findAll(): Workflow[] {
    const rows = this.db
      .prepare('SELECT * FROM workflows ORDER BY created_at DESC')
      .all() as WorkflowRow[];
    return mapSkippingDamaged(rows, rowToWorkflow, this.reportDamaged, this.damagedSeen);
  }

  findById(id: string): Workflow | null {
    const row = this.db.prepare('SELECT * FROM workflows WHERE id = ?').get(id) as
      | WorkflowRow
      | undefined;
    return row ? rowToWorkflow(row) : null;
  }

  create(data: CreateWorkflowData): Workflow {
    const id = crypto.randomUUID();
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO workflows
          (id, name, description, steps_json, edges_json, triggers_json, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        data.name,
        data.description || null,
        JSON.stringify(data.steps),
        JSON.stringify(data.edges),
        JSON.stringify(data.triggers),
        data.enabled ? 1 : 0,
        now,
        now,
      );

    return this.findById(id)!;
  }

  update(id: string, data: UpdateWorkflowData): Workflow {
    const existing = this.findById(id);
    if (!existing) {
      throw new Error(`Workflow not found: ${id}`);
    }

    const now = Date.now();
    const setClauses: string[] = ['updated_at = ?'];
    const values: unknown[] = [now];

    if (data.name !== undefined) {
      setClauses.push('name = ?');
      values.push(data.name);
    }
    if (data.description !== undefined) {
      setClauses.push('description = ?');
      values.push(data.description || null);
    }
    if (data.steps !== undefined) {
      setClauses.push('steps_json = ?');
      values.push(JSON.stringify(data.steps));
    }
    if (data.edges !== undefined) {
      setClauses.push('edges_json = ?');
      values.push(JSON.stringify(data.edges));
    }
    if (data.triggers !== undefined) {
      setClauses.push('triggers_json = ?');
      values.push(JSON.stringify(data.triggers));
    }
    if (data.enabled !== undefined) {
      setClauses.push('enabled = ?');
      values.push(data.enabled ? 1 : 0);
    }

    values.push(id);
    this.db.prepare(`UPDATE workflows SET ${setClauses.join(', ')} WHERE id = ?`).run(...values);

    return this.findById(id)!;
  }

  /**
   * Delete a workflow AND its run history in one transaction (0.10.4 §A.5),
   * the way a job's runs go with the job (ON DELETE CASCADE). The runs' log
   * rows follow through `logs.run_id ON DELETE CASCADE`. `runs.workflow_id`
   * has no foreign key on purpose — like `backup_artifacts.workflow_id` — so
   * this is the only path that removes workflow runs. The artifact ledger is
   * deliberately NOT touched: it describes archives still on disk.
   */
  delete(id: string): boolean {
    return this.db.transaction(() => {
      this.runs.deleteByWorkflowId(id);
      return this.db.prepare('DELETE FROM workflows WHERE id = ?').run(id).changes > 0;
    })();
  }
}
