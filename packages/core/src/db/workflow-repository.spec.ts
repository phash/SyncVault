// ---------------------------------------------------------------------------
// SyncVault — WorkflowRepository.delete (0.10.4 §A.5)
// ---------------------------------------------------------------------------
// Deleting a Sicherung takes its run history with it — runs, and their logs
// by cascade — in ONE transaction, the way a job's cascade does. The backup
// ledger stays: it describes archives that still sit in the destination.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from './database.js';
import { WorkflowRepository } from './workflow-repository.js';
import type { DamagedRowInfo } from './repositories/damaged-row.js';
import { DamagedRecordError } from '../models/errors.js';
import { RunRepository } from './repositories/run-repository.js';
import { LogRepository } from './repositories/log-repository.js';
import { JobRepository } from './repositories/job-repository.js';
import { BackupArtifactRepository } from './repositories/backup-artifact-repository.js';
import { ConflictStrategy, JobType, LogLevel, TriggerType } from '../models/types.js';
import type { Trigger } from '../models/types.js';

describe('WorkflowRepository.delete (0.10.4 §A.5)', () => {
  let db: Database.Database;
  let workflows: WorkflowRepository;
  let runs: RunRepository;
  let logs: LogRepository;
  let ledger: BackupArtifactRepository;
  let jobs: JobRepository;

  beforeEach(() => {
    db = createDatabase(':memory:');
    workflows = new WorkflowRepository(db);
    runs = new RunRepository(db);
    logs = new LogRepository(db);
    ledger = new BackupArtifactRepository(db);
    jobs = new JobRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  function makeWorkflow(name: string): string {
    return workflows.create({
      name,
      description: '',
      steps: [],
      edges: [],
      triggers: [],
      enabled: true,
    }).id;
  }

  function logLine(runId: string): void {
    logs.create({ runId, level: LogLevel.Info, message: 'x', filePath: null, timestamp: 1 });
  }

  it('removes the workflow, its runs and their log rows', () => {
    const id = makeWorkflow('Fotos');
    const run = runs.create({ workflowId: id });
    logLine(run.id);

    expect(workflows.delete(id)).toBe(true);

    expect(workflows.findById(id)).toBeNull();
    expect(runs.findById(run.id)).toBeNull();
    expect(logs.countByRunId(run.id)).toBe(0);
  });

  it("leaves the backup ledger, another workflow's runs and job runs alone", () => {
    const id = makeWorkflow('Fotos');
    const other = makeWorkflow('Dokumente');
    const job = jobs.create({
      name: 'Job',
      description: '',
      type: JobType.Backup,
      source: { type: 'local', path: '/src' },
      destination: { type: 'local', path: '/dest' },
      triggers: [{ type: TriggerType.Manual }] as Trigger[],
      filters: { include: ['*'], exclude: [] },
      options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
      enabled: true,
    });
    const otherRun = runs.create({ workflowId: other });
    const jobRun = runs.create({ jobId: job.id });
    ledger.insert({
      id: 'ba-1',
      workflowId: id,
      runId: 'r',
      path: '/d/fotos.7z',
      kind: 'archive',
      namePrefix: 'fotos_',
      destDir: '/d',
      size: 1,
      createdAt: 1,
    });

    workflows.delete(id);

    expect(ledger.listByWorkflow(id)).toHaveLength(1);
    expect(runs.findById(otherRun.id)).not.toBeNull();
    expect(runs.findById(jobRun.id)).not.toBeNull();
  });

  it('removes nothing when the workflow row cannot be deleted (one transaction)', () => {
    const id = makeWorkflow('Fotos');
    const run = runs.create({ workflowId: id });
    db.exec(
      "CREATE TRIGGER refuse_delete BEFORE DELETE ON workflows BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );

    expect(() => workflows.delete(id)).toThrow('refused');
    expect(runs.findById(run.id)).not.toBeNull();
  });

  it('returns false for an unknown id', () => {
    expect(workflows.delete('does-not-exist')).toBe(false);
  });
});

// Review 2026-11-12 #195: a Sicherung whose JSON cannot be parsed stopped
// every other one from being scheduled.
describe('WorkflowRepository — a damaged row', () => {
  it('is skipped by findAll and reported with its id and column', () => {
    const db = createDatabase(':memory:');
    try {
      const damaged: DamagedRowInfo[] = [];
      const repo = new WorkflowRepository(db, { onDamagedRow: (info) => damaged.push(info) });
      const base = { description: '', steps: [], edges: [], triggers: [], enabled: true };
      const good = repo.create({ ...base, name: 'Good' });
      const bad = repo.create({ ...base, name: 'Bad' });
      db.prepare('UPDATE workflows SET steps_json = ? WHERE id = ?').run('[', bad.id);

      expect(repo.findAll().map((w) => w.id)).toEqual([good.id]);
      expect(repo.findAll().map((w) => w.id)).toEqual([good.id]);
      expect(damaged).toEqual([
        { table: 'workflows', id: bad.id, name: 'Bad', column: 'steps_json' },
      ]);
      expect(() => repo.findById(bad.id)).toThrow(DamagedRecordError);
    } finally {
      db.close();
    }
  });
});
