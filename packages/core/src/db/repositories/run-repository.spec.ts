import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { RunRepository } from './run-repository.js';
import { JobRepository } from './job-repository.js';
import { LogRepository } from './log-repository.js';
import { RunStatus, JobType, ConflictStrategy, TriggerType, LogLevel } from '../../models/types.js';
import type { Job, Trigger } from '../../models/types.js';
import { PAUSE_AUTO_LIFT_MS, pauseEndsAt } from '../../models/pause.js';

function makeJobInput(): Omit<Job, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    name: 'Test Job',
    description: '',
    type: JobType.Backup,
    source: { type: 'local', path: '/src' },
    destination: { type: 'local', path: '/dest' },
    triggers: [{ type: TriggerType.Manual }] as Trigger[],
    filters: { include: ['*'], exclude: [] },
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      deleteOrphans: false,
    },
    enabled: true,
  };
}

describe('RunRepository', () => {
  let db: Database.Database;
  let runRepo: RunRepository;
  let jobRepo: JobRepository;
  let testJobId: string;

  beforeEach(() => {
    db = createDatabase(':memory:');
    runRepo = new RunRepository(db);
    jobRepo = new JobRepository(db);
    const job = jobRepo.create(makeJobInput());
    testJobId = job.id;
  });

  afterEach(() => {
    db.close();
  });

  describe('create', () => {
    it('should create a run with running status and current timestamp', () => {
      const run = runRepo.create({ jobId: testJobId });

      expect(run.id).toBeDefined();
      expect(run.jobId).toBe(testJobId);
      expect(run.status).toBe(RunStatus.Running);
      expect(run.startedAt).toBeGreaterThan(0);
      expect(run.finishedAt).toBeNull();
      expect(run.filesScanned).toBe(0);
      expect(run.filesCopied).toBe(0);
      expect(run.filesDeleted).toBe(0);
      expect(run.filesSkipped).toBe(0);
      expect(run.bytesTotal).toBe(0);
      expect(run.errorMessage).toBeNull();
    });
  });

  describe('findById', () => {
    it('should return null for non-existent id', () => {
      expect(runRepo.findById('nonexistent')).toBeNull();
    });

    it('should return the run with matching id', () => {
      const created = runRepo.create({ jobId: testJobId });
      const found = runRepo.findById(created.id);

      expect(found).not.toBeNull();
      expect(found!.id).toBe(created.id);
    });
  });

  describe('findAll', () => {
    it('should return empty array when no runs', () => {
      expect(runRepo.findAll()).toEqual([]);
    });

    it('should support pagination with limit and offset', () => {
      // Create 5 runs
      for (let i = 0; i < 5; i++) {
        runRepo.create({ jobId: testJobId });
      }

      const page1 = runRepo.findAll({ limit: 2, offset: 0 });
      expect(page1).toHaveLength(2);

      const page2 = runRepo.findAll({ limit: 2, offset: 2 });
      expect(page2).toHaveLength(2);

      const page3 = runRepo.findAll({ limit: 2, offset: 4 });
      expect(page3).toHaveLength(1);
    });

    it('should use default limit when not specified', () => {
      runRepo.create({ jobId: testJobId });
      const runs = runRepo.findAll();
      expect(runs).toHaveLength(1);
    });
  });

  describe('findByJobId', () => {
    it('should return only runs for the given job', () => {
      const job2 = jobRepo.create({ ...makeJobInput(), name: 'Job 2' });
      runRepo.create({ jobId: testJobId });
      runRepo.create({ jobId: testJobId });
      runRepo.create({ jobId: job2.id });

      const runs = runRepo.findByJobId(testJobId);
      expect(runs).toHaveLength(2);
      for (const run of runs) {
        expect(run.jobId).toBe(testJobId);
      }
    });

    it('should support pagination', () => {
      for (let i = 0; i < 5; i++) {
        runRepo.create({ jobId: testJobId });
      }

      const page = runRepo.findByJobId(testJobId, { limit: 3, offset: 0 });
      expect(page).toHaveLength(3);
    });
  });

  describe('updateStatus', () => {
    it('should update the run status', () => {
      const run = runRepo.create({ jobId: testJobId });
      runRepo.updateStatus(run.id, RunStatus.Success);

      const updated = runRepo.findById(run.id)!;
      expect(updated.status).toBe(RunStatus.Success);
    });

    it('should update status with error message', () => {
      const run = runRepo.create({ jobId: testJobId });
      runRepo.updateStatus(run.id, RunStatus.Error, 'Something went wrong');

      const updated = runRepo.findById(run.id)!;
      expect(updated.status).toBe(RunStatus.Error);
      expect(updated.errorMessage).toBe('Something went wrong');
    });
  });

  describe('updateStats', () => {
    it('should update specific stats', () => {
      const run = runRepo.create({ jobId: testJobId });
      runRepo.updateStats(run.id, {
        filesScanned: 100,
        filesCopied: 50,
        bytesTotal: 1_000_000,
      });

      const updated = runRepo.findById(run.id)!;
      expect(updated.filesScanned).toBe(100);
      expect(updated.filesCopied).toBe(50);
      expect(updated.bytesTotal).toBe(1_000_000);
      // Unchanged fields remain at defaults
      expect(updated.filesDeleted).toBe(0);
      expect(updated.filesSkipped).toBe(0);
    });

    it('stores the bytes behind the run average, NULL until recorded', () => {
      const run = runRepo.create({ jobId: testJobId });
      expect(runRepo.findById(run.id)!.throughputBytes).toBeNull();
      runRepo.updateStats(run.id, { throughputBytes: 42 });
      expect(runRepo.findById(run.id)!.throughputBytes).toBe(42);
    });

    it('should handle empty stats gracefully', () => {
      const run = runRepo.create({ jobId: testJobId });
      runRepo.updateStats(run.id, {});

      const updated = runRepo.findById(run.id)!;
      expect(updated.filesScanned).toBe(0);
    });

    it('should update all stats fields', () => {
      const run = runRepo.create({ jobId: testJobId });
      runRepo.updateStats(run.id, {
        filesScanned: 200,
        filesCopied: 150,
        filesDeleted: 10,
        filesSkipped: 40,
        bytesTotal: 5_000_000,
      });

      const updated = runRepo.findById(run.id)!;
      expect(updated.filesScanned).toBe(200);
      expect(updated.filesCopied).toBe(150);
      expect(updated.filesDeleted).toBe(10);
      expect(updated.filesSkipped).toBe(40);
      expect(updated.bytesTotal).toBe(5_000_000);
    });
  });

  describe('markAsFinished', () => {
    it('should set finishedAt and status', () => {
      const run = runRepo.create({ jobId: testJobId });
      runRepo.markAsFinished(run.id, RunStatus.Success);

      const finished = runRepo.findById(run.id)!;
      expect(finished.status).toBe(RunStatus.Success);
      expect(finished.finishedAt).not.toBeNull();
      expect(finished.finishedAt!).toBeGreaterThan(0);
    });

    it('should set finishedAt with error message', () => {
      const run = runRepo.create({ jobId: testJobId });
      runRepo.markAsFinished(run.id, RunStatus.Error, 'Disk full');

      const finished = runRepo.findById(run.id)!;
      expect(finished.status).toBe(RunStatus.Error);
      expect(finished.errorMessage).toBe('Disk full');
      expect(finished.finishedAt).not.toBeNull();
    });

    it('is idempotent — a second finalize does not overwrite a terminal status (REL-04)', () => {
      const run = runRepo.create({ jobId: testJobId });
      // The shutdown-deadline path force-cancels the run...
      runRepo.markAsFinished(run.id, RunStatus.Cancelled, 'Service shutting down');
      // ...then executeSync's own finalize lands afterwards and must NOT win.
      runRepo.markAsFinished(run.id, RunStatus.Success);

      const finished = runRepo.findById(run.id)!;
      expect(finished.status).toBe(RunStatus.Cancelled);
      expect(finished.errorMessage).toBe('Service shutting down');
    });

    it('still finalizes a paused run (REL-04 active-state guard allows running OR paused)', () => {
      const run = runRepo.create({ jobId: testJobId });
      runRepo.markAsPaused(run.id, '{"toCopy":[],"toDelete":[],"toSkip":[],"conflicts":[]}');
      runRepo.markAsFinished(run.id, RunStatus.Cancelled, 'Cancelled while paused');

      const finished = runRepo.findById(run.id)!;
      expect(finished.status).toBe(RunStatus.Cancelled);
      expect(finished.finishedAt).not.toBeNull();
    });
  });

  describe('createSkipped', () => {
    it('should create a run with skipped status and reason', () => {
      const run = runRepo.createSkipped({ jobId: testJobId }, 'Job läuft bereits');
      expect(run.kind).toBe('job');

      expect(run.id).toBeDefined();
      expect(run.jobId).toBe(testJobId);
      expect(run.status).toBe(RunStatus.Skipped);
      expect(run.startedAt).toBeGreaterThan(0);
      expect(run.finishedAt).toBe(run.startedAt);
      expect(run.errorMessage).toBe('Job läuft bereits');
    });
  });

  describe('markAsPaused', () => {
    it('should set status to paused and store remaining plan', () => {
      const run = runRepo.create({ jobId: testJobId });
      const plan = JSON.stringify({ toCopy: [], toDelete: [], toSkip: [], conflicts: [] });
      runRepo.markAsPaused(run.id, plan);

      const updated = runRepo.findById(run.id)!;
      expect(updated.status).toBe(RunStatus.Paused);
      expect(updated.remainingPlan).toBe(plan);
    });

    // Review 2026-11-12 #15: the pause start is kept, so the pause can lift
    // itself 24 h later and the UI can say until when it holds.
    it('records when the run was paused, and when it lifts', () => {
      const run = runRepo.create({ jobId: testJobId });
      expect(runRepo.findById(run.id)?.pausedAt).toBeNull();
      const before = Date.now();
      runRepo.markAsPaused(run.id, '{}');
      const paused = runRepo.findById(run.id)!;
      expect(paused.pausedAt).toBeGreaterThanOrEqual(before);
      expect(paused.pausedAt).toBeLessThanOrEqual(Date.now());
      expect(pauseEndsAt(paused)).toBe((paused.pausedAt ?? 0) + PAUSE_AUTO_LIFT_MS);
      expect(PAUSE_AUTO_LIFT_MS).toBe(24 * 60 * 60 * 1000);
    });

    it('a run that is not paused has no pause end', () => {
      const run = runRepo.create({ jobId: testJobId });
      expect(pauseEndsAt(runRepo.findById(run.id)!)).toBeNull();
      runRepo.markAsPaused(run.id, '{}');
      runRepo.markAsFinished(run.id, RunStatus.Cancelled);
      expect(pauseEndsAt(runRepo.findById(run.id)!)).toBeNull();
    });
  });

  // S4 (audit v0.4.2 re-review): startup sweep of orphan running rows.
  describe('sweepOrphanRunningRuns', () => {
    it('marks every status=running row as error + sets finished_at', () => {
      const r1 = runRepo.create({ jobId: testJobId });
      const r2 = runRepo.create({ jobId: testJobId });
      // One completed run that must NOT be touched
      const r3 = runRepo.create({ jobId: testJobId });
      runRepo.markAsFinished(r3.id, RunStatus.Success);

      const swept = runRepo.sweepOrphanRunningRuns('Service restarted mid-run');
      expect(swept).toBe(2);

      const u1 = runRepo.findById(r1.id)!;
      const u2 = runRepo.findById(r2.id)!;
      const u3 = runRepo.findById(r3.id)!;
      expect(u1.status).toBe(RunStatus.Error);
      expect(u1.errorMessage).toBe('Service restarted mid-run');
      expect(u1.finishedAt).not.toBeNull();
      expect(u2.status).toBe(RunStatus.Error);
      expect(u3.status).toBe(RunStatus.Success); // untouched
    });

    it('returns 0 when no runs are in status=running', () => {
      const r = runRepo.create({ jobId: testJobId });
      runRepo.markAsFinished(r.id, RunStatus.Success);

      expect(runRepo.sweepOrphanRunningRuns()).toBe(0);
    });
  });

  // Review 2026-11-12 #13: the temp-file sweep needs to know WHICH jobs
  // were interrupted, so it walks only their folders.
  describe('sweepOrphanRunningRunsDetailed', () => {
    it('returns the swept rows with their owners and marks them as error', () => {
      const r1 = runRepo.create({ jobId: testJobId });
      const done = runRepo.create({ jobId: testJobId });
      runRepo.markAsFinished(done.id, RunStatus.Success);

      const swept = runRepo.sweepOrphanRunningRunsDetailed();
      expect(swept).toEqual([{ id: r1.id, jobId: testJobId, workflowId: null }]);
      expect(runRepo.findById(r1.id)!.status).toBe(RunStatus.Error);
      expect(runRepo.findById(done.id)!.status).toBe(RunStatus.Success);
      expect(runRepo.sweepOrphanRunningRunsDetailed()).toEqual([]);
    });
  });

  describe('clearRemainingPlan', () => {
    it('should set remaining_plan to null', () => {
      const run = runRepo.create({ jobId: testJobId });
      const plan = JSON.stringify({ toCopy: [{ type: 'copy' }] });
      runRepo.markAsPaused(run.id, plan);

      runRepo.clearRemainingPlan(run.id);
      const updated = runRepo.findById(run.id)!;
      expect(updated.remainingPlan).toBeNull();
    });
  });

  describe('cascade delete', () => {
    it('should delete runs when the parent job is deleted', () => {
      const run = runRepo.create({ jobId: testJobId });
      jobRepo.delete(testJobId);

      expect(runRepo.findById(run.id)).toBeNull();
    });
  });

  describe('findLatestByJobIdAndStatus', () => {
    it('returns the most recent run with the given status, ignoring later runs of other statuses', () => {
      // Create a paused run, then a skipped run with a later timestamp
      const run1 = runRepo.create({ jobId: testJobId });
      // Force started_at to ascending values via DB update
      db.prepare('UPDATE runs SET started_at = 1000 WHERE id = ?').run(run1.id);
      runRepo.markAsPaused(
        run1.id,
        JSON.stringify({ toCopy: [], toDelete: [], toSkip: [], conflicts: [] }),
      );

      const run2 = runRepo.createSkipped({ jobId: testJobId }, 'already running');
      db.prepare('UPDATE runs SET started_at = 2000, finished_at = 2000 WHERE id = ?').run(run2.id);

      // findByJobId({ limit: 1 }) would return run2 (most recent) — the old bug
      const mostRecent = runRepo.findByJobId(testJobId, { limit: 1 });
      expect(mostRecent[0]?.status).toBe(RunStatus.Skipped); // demonstrates the bug scenario

      // findLatestByJobIdAndStatus should find run1 regardless
      const paused = runRepo.findLatestByJobIdAndStatus(testJobId, RunStatus.Paused);
      expect(paused).not.toBeNull();
      expect(paused?.id).toBe(run1.id);
      expect(paused?.status).toBe(RunStatus.Paused);
    });

    it('returns null when no run with the given status exists', () => {
      expect(runRepo.findLatestByJobIdAndStatus('job-nope', RunStatus.Paused)).toBeNull();
    });

    it('returns null when the job has runs but none with the given status', () => {
      runRepo.create({ jobId: testJobId }); // Running status
      expect(runRepo.findLatestByJobIdAndStatus(testJobId, RunStatus.Paused)).toBeNull();
    });

    it('returns the newest matching run when multiple runs of the same status exist', () => {
      const job2 = jobRepo.create({ ...makeJobInput(), name: 'Job 2' });

      const run1 = runRepo.create({ jobId: job2.id });
      db.prepare('UPDATE runs SET started_at = 1000 WHERE id = ?').run(run1.id);
      runRepo.markAsPaused(
        run1.id,
        JSON.stringify({ toCopy: [], toDelete: [], toSkip: [], conflicts: [] }),
      );

      const run2 = runRepo.create({ jobId: job2.id });
      db.prepare('UPDATE runs SET started_at = 2000 WHERE id = ?').run(run2.id);
      runRepo.markAsPaused(
        run2.id,
        JSON.stringify({ toCopy: [], toDelete: [], toSkip: [], conflicts: [] }),
      );

      const latest = runRepo.findLatestByJobIdAndStatus(job2.id, RunStatus.Paused);
      expect(latest?.id).toBe(run2.id);
      expect(latest?.startedAt).toBe(2000);
    });
  });

  // Final review I-5: a skipped row is written WHILE a run is still going (a
  // trigger that found it busy) and carries a newer started_at. Picked by date
  // alone it showed "Übersprungen" for a Sicherung whose run then failed.
  describe('findLatestByOwner', () => {
    const WF = 'wf-sicherung';
    const at = (id: string, startedAt: number): void => {
      db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(startedAt, id);
    };

    it('a failed workflow run followed by a later skipped one is still the last run', () => {
      const failed = runRepo.create({ workflowId: WF });
      runRepo.markAsFinished(failed.id, RunStatus.Error, 'NAS weg');
      at(failed.id, 1000);
      const skipped = runRepo.createSkipped({ workflowId: WF }, 'Sicherung läuft bereits');
      at(skipped.id, 2000);

      expect(runRepo.findLatestByOwner({ workflowId: WF })).toMatchObject({
        id: failed.id,
        status: RunStatus.Error,
      });
    });

    it('a running run stays the last run while triggers are skipped', () => {
      const running = runRepo.create({ workflowId: WF });
      at(running.id, 1000);
      at(runRepo.createSkipped({ workflowId: WF }, 'busy').id, 2000);
      at(runRepo.createSkipped({ workflowId: WF }, 'busy').id, 3000);
      expect(runRepo.findLatestByOwner({ workflowId: WF })?.status).toBe(RunStatus.Running);
    });

    it('the same rule holds for a job', () => {
      const failed = runRepo.create({ jobId: testJobId });
      runRepo.markAsFinished(failed.id, RunStatus.Error, 'x');
      at(failed.id, 1000);
      at(runRepo.createSkipped({ jobId: testJobId }, 'Job läuft bereits').id, 2000);
      expect(runRepo.findLatestByOwner({ jobId: testJobId })?.id).toBe(failed.id);
    });

    it('a newer real run beats an older one, skipped rows aside', () => {
      const old = runRepo.create({ workflowId: WF });
      at(old.id, 1000);
      const newer = runRepo.create({ workflowId: WF });
      at(newer.id, 3000);
      at(runRepo.createSkipped({ workflowId: WF }, 'busy').id, 2000);
      expect(runRepo.findLatestByOwner({ workflowId: WF })?.id).toBe(newer.id);
    });

    it('falls back to the newest skipped row only when nothing else exists', () => {
      const a = runRepo.createSkipped({ workflowId: WF }, 'busy');
      at(a.id, 1000);
      const b = runRepo.createSkipped({ workflowId: WF }, 'busy');
      at(b.id, 2000);
      expect(runRepo.findLatestByOwner({ workflowId: WF })?.id).toBe(b.id);
    });

    it('is null for an owner without runs', () => {
      expect(runRepo.findLatestByOwner({ workflowId: 'none' })).toBeNull();
      expect(runRepo.findLatestByOwner({ jobId: 'none' })).toBeNull();
    });
  });

  // 0.10.4 §A.2: a run belongs to a job OR a workflow (Sicherung). `jobId`
  // stays the OWNER id — the renderer matches it against jobs and workflows.
  describe('run owners (0.10.4)', () => {
    const WF = 'wf-sicherung';

    it('creates a workflow run with kind "workflow" and the workflow as owner', () => {
      const run = runRepo.create({ workflowId: WF });
      expect(run).toMatchObject({ kind: 'workflow', jobId: WF, status: RunStatus.Running });
      expect(db.prepare('SELECT job_id, workflow_id FROM runs WHERE id = ?').get(run.id)).toEqual({
        job_id: null,
        workflow_id: WF,
      });
    });

    it('still creates a job run with kind "job"', () => {
      expect(runRepo.create({ jobId: testJobId })).toMatchObject({ kind: 'job', jobId: testJobId });
    });

    it('records a skipped workflow run with its reason', () => {
      const run = runRepo.createSkipped({ workflowId: WF }, 'Sicherung läuft bereits');
      expect(run).toMatchObject({
        kind: 'workflow',
        jobId: WF,
        status: RunStatus.Skipped,
        errorMessage: 'Sicherung läuft bereits',
      });
      expect(run.finishedAt).toBe(run.startedAt);
    });

    it("lists a workflow's runs newest first, paginated, and counts them", () => {
      const a = runRepo.create({ workflowId: WF });
      const b = runRepo.create({ workflowId: WF });
      runRepo.create({ workflowId: 'another-workflow' });
      runRepo.create({ jobId: testJobId });
      db.prepare('UPDATE runs SET started_at = 1000 WHERE id = ?').run(a.id);
      db.prepare('UPDATE runs SET started_at = 2000 WHERE id = ?').run(b.id);

      expect(runRepo.findByWorkflowId(WF).map((r) => r.id)).toEqual([b.id, a.id]);
      expect(runRepo.findByWorkflowId(WF, { limit: 1, offset: 1 }).map((r) => r.id)).toEqual([
        a.id,
      ]);
      expect(runRepo.countByWorkflowId(WF)).toBe(2);
    });

    it('keeps job and workflow histories apart', () => {
      runRepo.create({ workflowId: WF });
      expect(runRepo.findByJobId(WF)).toEqual([]);
      expect(runRepo.countByJobId(WF)).toBe(0);
      expect(runRepo.findAll().map((r) => r.kind)).toEqual(['workflow']);
    });

    it("deletes a workflow's runs and, by cascade, their log rows", () => {
      const logRepo = new LogRepository(db);
      const run = runRepo.create({ workflowId: WF });
      const jobRun = runRepo.create({ jobId: testJobId });
      logRepo.create({
        runId: run.id,
        level: LogLevel.Info,
        message: 'x',
        filePath: null,
        timestamp: 1,
      });

      expect(runRepo.deleteByWorkflowId(WF)).toBe(1);
      expect(runRepo.findById(run.id)).toBeNull();
      expect(logRepo.countByRunId(run.id)).toBe(0);
      expect(runRepo.findById(jobRun.id)).not.toBeNull();
    });

    it('refuses a row with no owner or with two (CHECK)', () => {
      expect(() =>
        db.prepare("INSERT INTO runs (id, status, started_at) VALUES ('x', 'running', 1)").run(),
      ).toThrow(/CHECK constraint failed/);
      expect(() =>
        db
          .prepare(
            'INSERT INTO runs (id, job_id, workflow_id, status, started_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('y', testJobId, WF, 'running', 1),
      ).toThrow(/CHECK constraint failed/);
    });

    it('sweeps an orphaned running workflow run like a job run', () => {
      const run = runRepo.create({ workflowId: WF });
      expect(runRepo.sweepOrphanRunningRuns('Service restarted mid-run')).toBe(1);
      expect(runRepo.findById(run.id)).toMatchObject({
        status: RunStatus.Error,
        errorMessage: 'Service restarted mid-run',
      });
    });

    it('does not take a workflow run along when a job is deleted', () => {
      const run = runRepo.create({ workflowId: WF });
      jobRepo.delete(testJobId);
      expect(runRepo.findById(run.id)).not.toBeNull();
    });
  });
});

// Review 2026-11-12 #53: the run's reason as a stable code beside the English
// diagnostic, so the history can say it in the user's language.
describe('RunRepository — reason code (#53)', () => {
  let db: Database.Database;
  let runRepo: RunRepository;
  let jobId: string;

  beforeEach(() => {
    db = createDatabase(':memory:');
    runRepo = new RunRepository(db);
    jobId = new JobRepository(db).create(makeJobInput()).id;
  });

  afterEach(() => {
    db.close();
  });

  it('a new run has no code', () => {
    expect(runRepo.create({ jobId }).errorCode).toBeNull();
  });

  it('markAsFinished stores the code beside the message', () => {
    const run = runRepo.create({ jobId });
    runRepo.markAsFinished(run.id, RunStatus.Cancelled, 'Cancelled by user', 'RUN_CANCELLED');
    const done = runRepo.findById(run.id)!;
    expect(done.errorMessage).toBe('Cancelled by user');
    expect(done.errorCode).toBe('RUN_CANCELLED');
  });

  it('createSkipped stores the code', () => {
    const run = runRepo.createSkipped({ jobId }, 'Job läuft bereits', 'RUN_ALREADY_RUNNING');
    expect(run.errorCode).toBe('RUN_ALREADY_RUNNING');
  });
});
