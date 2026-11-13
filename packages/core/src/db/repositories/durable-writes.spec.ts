// ---------------------------------------------------------------------------
// Review 2026-11-12 #191: the rows that describe state on disk are committed
// with a WAL fsync (durableWrite) — the backup ledger, the per-file undo row
// (ENG-6) and the final run status. Everything else stays on NORMAL.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { BackupArtifactRepository } from './backup-artifact-repository.js';
import { RunRepository } from './run-repository.js';
import { UndoRepository } from './undo-repository.js';
import { WorkflowRepository } from '../workflow-repository.js';
import { RunStatus } from '../../models/types.js';

describe('durable writes (#191)', () => {
  let db: Database.Database;
  let pragmas: string[];

  beforeEach(() => {
    db = createDatabase(':memory:');
    pragmas = [];
    const real = db.pragma.bind(db);
    vi.spyOn(db, 'pragma').mockImplementation((source, options) => {
      pragmas.push(source);
      return real(source, options);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  const durable = (): boolean =>
    pragmas.includes('synchronous = FULL') && pragmas.at(-1) === 'synchronous = NORMAL';

  function workflowRun(): string {
    const wf = new WorkflowRepository(db).create({
      name: 'W',
      description: '',
      steps: [],
      edges: [],
      triggers: [],
      enabled: true,
    });
    return new RunRepository(db).create({ workflowId: wf.id }).id;
  }

  it('records a ledger row durably, and removes it durably', () => {
    const repo = new BackupArtifactRepository(db);
    const row = {
      id: 'a1',
      workflowId: 'wf1',
      runId: 'r1',
      path: '/d/x.zip',
      kind: 'archive' as const,
      namePrefix: 'x',
      destDir: '/d',
      size: 1,
      createdAt: 1,
      sha256: null,
    };
    repo.insert(row);
    expect(durable()).toBe(true);
    pragmas = [];
    repo.deleteById('a1');
    expect(durable()).toBe(true);
  });

  it('writes the per-file undo row durably', () => {
    const runId = workflowRun();
    pragmas = [];
    new UndoRepository(db).create({
      runId,
      originalPath: '/a',
      backupPath: '/t/a',
      action: 'delete',
      size: 1,
      expiresAt: Date.now() + 1000,
    });
    expect(durable()).toBe(true);
  });

  it('writes the final run status durably', () => {
    const runId = workflowRun();
    pragmas = [];
    new RunRepository(db).markAsFinished(runId, RunStatus.Success);
    expect(durable()).toBe(true);
  });
});
