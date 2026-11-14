import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { LogRepository } from './log-repository.js';
import { RunRepository } from './run-repository.js';
import { JobRepository } from './job-repository.js';
import { LogLevel, JobType, ConflictStrategy, TriggerType } from '../../models/types.js';
import type { Job, LogEntry, Trigger } from '../../models/types.js';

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

describe('LogRepository', () => {
  let db: Database.Database;
  let logRepo: LogRepository;
  let runId: string;

  beforeEach(() => {
    db = createDatabase(':memory:');
    logRepo = new LogRepository(db);
    const jobRepo = new JobRepository(db);
    const runRepo = new RunRepository(db);
    const job = jobRepo.create(makeJobInput());
    const run = runRepo.create({ jobId: job.id });
    runId = run.id;
  });

  afterEach(() => {
    db.close();
  });

  describe('create', () => {
    it('should create a log entry with auto-incremented id', () => {
      const entry = logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'File copied successfully',
        filePath: '/src/file.txt',
        timestamp: Date.now(),
      });

      expect(entry.id).toBeGreaterThan(0);
      expect(entry.runId).toBe(runId);
      expect(entry.level).toBe(LogLevel.Info);
      expect(entry.message).toBe('File copied successfully');
      expect(entry.filePath).toBe('/src/file.txt');
    });

    it('should handle null filePath', () => {
      const entry = logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'General info',
        filePath: null,
        timestamp: Date.now(),
      });

      expect(entry.filePath).toBeNull();
    });

    it('should auto-increment ids', () => {
      const entry1 = logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'First',
        filePath: null,
        timestamp: Date.now(),
      });
      const entry2 = logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'Second',
        filePath: null,
        timestamp: Date.now(),
      });

      expect(entry2.id).toBeGreaterThan(entry1.id);
    });
  });

  describe('findByRunId', () => {
    it('should return empty array when no logs exist', () => {
      expect(logRepo.findByRunId(runId)).toEqual([]);
    });

    it('should return all logs for a given run ordered by timestamp', () => {
      const now = Date.now();
      logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'Second',
        filePath: null,
        timestamp: now + 1,
      });
      logRepo.create({
        runId,
        level: LogLevel.Debug,
        message: 'First',
        filePath: null,
        timestamp: now,
      });
      logRepo.create({
        runId,
        level: LogLevel.Error,
        message: 'Third',
        filePath: null,
        timestamp: now + 2,
      });

      const logs = logRepo.findByRunId(runId);
      expect(logs).toHaveLength(3);
      expect(logs[0]!.message).toBe('First');
      expect(logs[1]!.message).toBe('Second');
      expect(logs[2]!.message).toBe('Third');
    });

    it('should only return logs for the specified run', () => {
      const jobRepo = new JobRepository(db);
      const runRepo = new RunRepository(db);
      const job2 = jobRepo.create({ ...makeJobInput(), name: 'Job 2' });
      const run2 = runRepo.create({ jobId: job2.id });

      logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'Run 1 log',
        filePath: null,
        timestamp: Date.now(),
      });
      logRepo.create({
        runId: run2.id,
        level: LogLevel.Info,
        message: 'Run 2 log',
        filePath: null,
        timestamp: Date.now(),
      });

      const logs = logRepo.findByRunId(runId);
      expect(logs).toHaveLength(1);
      expect(logs[0]!.message).toBe('Run 1 log');
    });

    // Perf audit (2026-05) H3: the run-detail endpoint previously returned
    // every log row for a run unbounded (one row per copied/deleted file).
    // findByRunId now takes limit/offset so the route can paginate.
    describe('pagination (H3)', () => {
      function seed(n: number): void {
        const base = Date.now();
        for (let i = 0; i < n; i++) {
          logRepo.create({
            runId,
            level: LogLevel.Info,
            message: `log-${i}`,
            filePath: null,
            timestamp: base + i,
          });
        }
      }

      it('honours limit and returns the oldest-first page', () => {
        seed(10);
        const page = logRepo.findByRunId(runId, { limit: 3, offset: 0 });
        expect(page.map((l) => l.message)).toEqual(['log-0', 'log-1', 'log-2']);
      });

      it('honours offset for subsequent pages', () => {
        seed(10);
        const page = logRepo.findByRunId(runId, { limit: 3, offset: 3 });
        expect(page.map((l) => l.message)).toEqual(['log-3', 'log-4', 'log-5']);
      });

      it('preserves the all-logs default for callers that pass no options', () => {
        seed(5);
        expect(logRepo.findByRunId(runId)).toHaveLength(5);
      });
    });
  });

  describe('countByRunId (H3)', () => {
    it('returns the total number of log rows for a run', () => {
      const base = Date.now();
      for (let i = 0; i < 7; i++) {
        logRepo.create({
          runId,
          level: LogLevel.Info,
          message: `m${i}`,
          filePath: null,
          timestamp: base + i,
        });
      }
      expect(logRepo.countByRunId(runId)).toBe(7);
    });

    it('returns 0 for a run with no logs', () => {
      expect(logRepo.countByRunId(runId)).toBe(0);
    });
  });

  describe('createMany', () => {
    it('should insert multiple entries in a single transaction', () => {
      const now = Date.now();
      const entries: Omit<LogEntry, 'id'>[] = [
        { runId, level: LogLevel.Info, message: 'Msg 1', filePath: null, timestamp: now },
        { runId, level: LogLevel.Warn, message: 'Msg 2', filePath: '/a.txt', timestamp: now + 1 },
        { runId, level: LogLevel.Error, message: 'Msg 3', filePath: '/b.txt', timestamp: now + 2 },
      ];

      logRepo.createMany(entries);

      const logs = logRepo.findByRunId(runId);
      expect(logs).toHaveLength(3);
      expect(logs[0]!.message).toBe('Msg 1');
      expect(logs[1]!.message).toBe('Msg 2');
      expect(logs[2]!.message).toBe('Msg 3');
    });

    it('should handle empty array', () => {
      logRepo.createMany([]);
      expect(logRepo.findByRunId(runId)).toEqual([]);
    });
  });

  describe('deleteByRunId', () => {
    it('should delete all logs for a run', () => {
      logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'Log 1',
        filePath: null,
        timestamp: Date.now(),
      });
      logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'Log 2',
        filePath: null,
        timestamp: Date.now(),
      });

      logRepo.deleteByRunId(runId);

      expect(logRepo.findByRunId(runId)).toEqual([]);
    });

    it('should not affect logs from other runs', () => {
      const jobRepo = new JobRepository(db);
      const runRepo = new RunRepository(db);
      const job2 = jobRepo.create({ ...makeJobInput(), name: 'Job 2' });
      const run2 = runRepo.create({ jobId: job2.id });

      logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'Run 1',
        filePath: null,
        timestamp: Date.now(),
      });
      logRepo.create({
        runId: run2.id,
        level: LogLevel.Info,
        message: 'Run 2',
        filePath: null,
        timestamp: Date.now(),
      });

      logRepo.deleteByRunId(runId);

      expect(logRepo.findByRunId(runId)).toEqual([]);
      expect(logRepo.findByRunId(run2.id)).toHaveLength(1);
    });
  });

  describe('cascade delete', () => {
    it('should delete logs when parent run is deleted via job cascade', () => {
      logRepo.create({
        runId,
        level: LogLevel.Info,
        message: 'Test',
        filePath: null,
        timestamp: Date.now(),
      });

      // Deleting the job should cascade to runs, then to logs
      const jobRepo = new JobRepository(db);
      const jobs = jobRepo.findAll();
      jobRepo.delete(jobs[0]!.id);

      expect(logRepo.findByRunId(runId)).toEqual([]);
    });
  });
});

// Review 2026-11-12 #53: a workflow log line's stable code (SEVENZIP_NOT_FOUND
// …) was dropped on persist, so the history could not translate it.
describe('LogRepository — line code (#53)', () => {
  let db: Database.Database;
  let logRepo: LogRepository;
  let runId: string;

  beforeEach(() => {
    db = createDatabase(':memory:');
    logRepo = new LogRepository(db);
    const job = new JobRepository(db).create(makeJobInput());
    runId = new RunRepository(db).create({ jobId: job.id }).id;
  });

  afterEach(() => {
    db.close();
  });

  it('round-trips the code through create and createMany', () => {
    logRepo.create({
      runId,
      level: LogLevel.Error,
      message: '7-Zip binary not found',
      filePath: null,
      timestamp: 1,
      code: 'SEVENZIP_NOT_FOUND',
    });
    logRepo.createMany([
      { runId, level: LogLevel.Info, message: 'plain', filePath: null, timestamp: 2 },
      {
        runId,
        level: LogLevel.Warn,
        message: 'w',
        filePath: null,
        timestamp: 3,
        code: 'BACKUP_PARTIAL',
      },
    ]);
    const rows = logRepo.findByRunId(runId);
    expect(rows.map((r) => r.code)).toEqual(['SEVENZIP_NOT_FOUND', null, 'BACKUP_PARTIAL']);
  });

  // Review 2026-11-12 #58: the values a coded line is told with in the
  // user's language ("Schritt 2/3 fertig") are stored beside the code.
  it('round-trips params through create and createMany', () => {
    logRepo.create({
      runId,
      level: LogLevel.Info,
      message: 'Step 1/2 started: source',
      filePath: null,
      timestamp: 1,
      code: 'WF_STEP_STARTED',
      params: { position: 1, total: 2, type: 'source' },
    });
    logRepo.createMany([
      { runId, level: LogLevel.Info, message: 'plain', filePath: null, timestamp: 2 },
      {
        runId,
        level: LogLevel.Info,
        message: 'Step 2/2 finished',
        filePath: null,
        timestamp: 3,
        code: 'WF_STEP_FINISHED',
        params: { position: 2, total: 2, type: 'backup', packed: false, durationMs: 1200 },
      },
    ]);
    expect(logRepo.findByRunId(runId).map((r) => r.params)).toEqual([
      { position: 1, total: 2, type: 'source' },
      null,
      { position: 2, total: 2, type: 'backup', packed: false, durationMs: 1200 },
    ]);
  });

  it('reads damaged or foreign params as none', () => {
    const insert = db.prepare(
      'INSERT INTO logs (run_id, level, message, file_path, timestamp, params) VALUES (?, ?, ?, NULL, ?, ?)',
    );
    insert.run(runId, 'info', 'a', 1, '{not json');
    insert.run(runId, 'info', 'b', 2, '[1,2]');
    insert.run(runId, 'info', 'c', 3, '{"nested":{"x":1}}');
    expect(logRepo.findByRunId(runId).map((r) => r.params)).toEqual([null, null, null]);
  });

  // Review 2026-11-12 #59: the run log can show only its problems — the 4
  // error rows of a 6,000-file run sat behind 30 pages of info rows.
  describe('level filter (#59)', () => {
    beforeEach(() => {
      const rows: Array<Omit<LogEntry, 'id'>> = [];
      for (let i = 0; i < 300; i++) {
        rows.push({ runId, level: LogLevel.Info, message: `i${i}`, filePath: null, timestamp: i });
      }
      rows.push({ runId, level: LogLevel.Warn, message: 'w1', filePath: null, timestamp: 400 });
      rows.push({ runId, level: LogLevel.Error, message: 'e1', filePath: null, timestamp: 401 });
      rows.push({ runId, level: LogLevel.Warn, message: 'w2', filePath: null, timestamp: 402 });
      rows.push({ runId, level: LogLevel.Error, message: 'e2', filePath: null, timestamp: 403 });
      rows.push({ runId, level: LogLevel.Error, message: 'e3', filePath: null, timestamp: 404 });
      for (const r of rows) logRepo.create(r);
    });

    it('finds and counts only the given levels, oldest first', () => {
      const levels = [LogLevel.Warn, LogLevel.Error];
      const found = logRepo.findByRunId(runId, { levels, limit: 200 });
      expect(found.map((r) => r.message)).toEqual(['w1', 'e1', 'w2', 'e2', 'e3']);
      expect(logRepo.countByRunId(runId, levels)).toBe(5);
      expect(
        logRepo.findByRunId(runId, { levels, limit: 2, offset: 2 }).map((r) => r.message),
      ).toEqual(['w2', 'e2']);
    });

    it('without levels counts and pages everything as before', () => {
      expect(logRepo.countByRunId(runId)).toBe(305);
      expect(logRepo.findByRunId(runId, { limit: 200 })).toHaveLength(200);
      expect(logRepo.countByRunId(runId, [])).toBe(305);
    });
  });
});
