import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { JobRepository } from './job-repository.js';
import type { DamagedRowInfo } from './damaged-row.js';
import { DamagedRecordError } from '../../models/errors.js';
import { JobType, ConflictStrategy, TriggerType } from '../../models/types.js';
import type { Job, Location, Trigger, FileFilter, JobOptions } from '../../models/types.js';

function makeJobInput(): Omit<Job, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    name: 'Test Backup',
    description: 'A test backup job',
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

describe('JobRepository', () => {
  let db: Database.Database;
  let repo: JobRepository;

  beforeEach(() => {
    db = createDatabase(':memory:');
    repo = new JobRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  describe('create', () => {
    it('should create a job with generated id and timestamps', () => {
      const input = makeJobInput();
      const job = repo.create(input);

      expect(job.id).toBeDefined();
      expect(job.id.length).toBeGreaterThan(0);
      expect(job.name).toBe('Test Backup');
      expect(job.description).toBe('A test backup job');
      expect(job.type).toBe(JobType.Backup);
      expect(job.enabled).toBe(true);
      expect(job.createdAt).toBeGreaterThan(0);
      expect(job.updatedAt).toBeGreaterThan(0);
    });

    it('should handle null description', () => {
      const input = makeJobInput();
      input.description = '';
      const job = repo.create(input);

      // Empty string stored as null in DB, returned as empty string
      expect(job.description).toBe('');
    });
  });

  describe('findAll', () => {
    it('should return empty array when no jobs exist', () => {
      expect(repo.findAll()).toEqual([]);
    });

    it('should return all jobs ordered by created_at DESC', () => {
      const job1 = repo.create(makeJobInput());
      // Manually set created_at for the second job to be later
      db.prepare('UPDATE jobs SET created_at = ? WHERE id = ?').run(job1.createdAt + 1000, job1.id);

      const job2 = repo.create({ ...makeJobInput(), name: 'Second Job' });
      db.prepare('UPDATE jobs SET created_at = ? WHERE id = ?').run(job1.createdAt + 2000, job2.id);

      const jobs = repo.findAll();
      expect(jobs).toHaveLength(2);
      // Most recently created first
      expect(jobs[0]!.name).toBe('Second Job');
      expect(jobs[1]!.name).toBe('Test Backup');
    });
  });

  describe('findById', () => {
    it('should return null for non-existent id', () => {
      expect(repo.findById('nonexistent')).toBeNull();
    });

    it('should return the job with matching id', () => {
      const created = repo.create(makeJobInput());
      const found = repo.findById(created.id);

      expect(found).not.toBeNull();
      expect(found!.id).toBe(created.id);
      expect(found!.name).toBe(created.name);
    });
  });

  describe('update', () => {
    it('should throw when updating a non-existent job', () => {
      expect(() => repo.update('nonexistent', { name: 'New Name' })).toThrow('Job not found');
    });

    it('should update specified fields only', () => {
      const created = repo.create(makeJobInput());
      const updated = repo.update(created.id, { name: 'Updated Name' });

      expect(updated.name).toBe('Updated Name');
      expect(updated.description).toBe(created.description);
      expect(updated.type).toBe(created.type);
    });

    it('should update the updatedAt timestamp', () => {
      const created = repo.create(makeJobInput());
      const updated = repo.update(created.id, { name: 'Updated Name' });

      expect(updated.updatedAt).toBeGreaterThanOrEqual(created.updatedAt);
    });

    it('should update enabled field', () => {
      const created = repo.create(makeJobInput());
      const updated = repo.update(created.id, { enabled: false });

      expect(updated.enabled).toBe(false);
    });

    it('should return existing job when no fields are provided', () => {
      const created = repo.create(makeJobInput());
      const updated = repo.update(created.id, {});

      expect(updated.name).toBe(created.name);
    });

    it('should update JSON fields correctly', () => {
      const created = repo.create(makeJobInput());
      const newSource: Location = { type: 'local', path: '/new-src' };
      const updated = repo.update(created.id, { source: newSource });

      expect(updated.source).toEqual(newSource);
    });
  });

  describe('delete', () => {
    it('should delete the job', () => {
      const created = repo.create(makeJobInput());
      repo.delete(created.id);

      expect(repo.findById(created.id)).toBeNull();
    });

    it('should not throw when deleting non-existent id', () => {
      expect(() => repo.delete('nonexistent')).not.toThrow();
    });
  });

  describe('findEnabled', () => {
    it('should return only enabled jobs', () => {
      repo.create(makeJobInput());
      repo.create({ ...makeJobInput(), name: 'Disabled Job', enabled: false });

      const enabled = repo.findEnabled();
      expect(enabled).toHaveLength(1);
      expect(enabled[0]!.name).toBe('Test Backup');
    });
  });

  describe('JSON serialization round-trip', () => {
    it('should correctly round-trip Location objects', () => {
      const source: Location = {
        type: 'sftp',
        host: 'example.com',
        port: 22,
        username: 'user',
        path: '/remote',
      };
      const input = { ...makeJobInput(), source };
      const job = repo.create(input);
      const found = repo.findById(job.id)!;

      expect(found.source).toEqual(source);
    });

    it('should correctly round-trip Trigger arrays', () => {
      const triggers: Trigger[] = [
        { type: TriggerType.Schedule, cron: '0 * * * *' },
        { type: TriggerType.Manual },
      ];
      const input = { ...makeJobInput(), triggers };
      const job = repo.create(input);
      const found = repo.findById(job.id)!;

      expect(found.triggers).toEqual(triggers);
    });

    it('should correctly round-trip FileFilter objects', () => {
      const filters: FileFilter = {
        include: ['*.ts', '*.js'],
        exclude: ['node_modules/**'],
        minSize: 100,
        maxSize: 1_000_000,
        includeHidden: false,
      };
      const input = { ...makeJobInput(), filters };
      const job = repo.create(input);
      const found = repo.findById(job.id)!;

      expect(found.filters).toEqual(filters);
    });

    it('should correctly round-trip JobOptions objects', () => {
      const options: JobOptions = {
        conflictStrategy: ConflictStrategy.SourceWins,
        deleteOrphans: true,
      };
      const input = { ...makeJobInput(), options };
      const job = repo.create(input);
      const found = repo.findById(job.id)!;

      expect(found.options).toEqual(options);
    });

    // Rows written before the dead job-level retryCount / retryDelayMs /
    // versionBackup options were removed still carry them in the JSON
    // column. Reading such a row must keep working and must not hand the
    // dead keys back out (e.g. through GET /api/jobs).
    it('drops the removed legacy option keys when reading an old row', () => {
      const job = repo.create(makeJobInput());
      db.prepare('UPDATE jobs SET options = ? WHERE id = ?').run(
        JSON.stringify({
          conflictStrategy: ConflictStrategy.NewerWins,
          retryCount: 3,
          retryDelayMs: 5000,
          versionBackup: true,
          deleteOrphans: true,
          verifyIntegrity: true,
        }),
        job.id,
      );

      const found = repo.findById(job.id)!;

      expect(found.options).toEqual({
        conflictStrategy: ConflictStrategy.NewerWins,
        deleteOrphans: true,
        verifyIntegrity: true,
      });
      expect(repo.findAll()[0]!.options).not.toHaveProperty('versionBackup');
    });
  });
});

// Review 2026-11-12 #195: one row with text that is not JSON made findAll /
// findEnabled throw — the engine did not start and no job ran.
describe('JobRepository — a damaged row', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = createDatabase(':memory:');
  });
  afterEach(() => {
    db.close();
  });

  it('is skipped by findAll and findEnabled and reported once with its id and column', () => {
    const damaged: DamagedRowInfo[] = [];
    const repo = new JobRepository(db, { onDamagedRow: (info) => damaged.push(info) });
    const good = repo.create({ ...makeJobInput(), name: 'Good' });
    const bad = repo.create({ ...makeJobInput(), name: 'Bad' });
    db.prepare('UPDATE jobs SET filters = ? WHERE id = ?').run('{', bad.id);

    expect(repo.findAll().map((j) => j.id)).toEqual([good.id]);
    expect(repo.findEnabled().map((j) => j.id)).toEqual([good.id]);
    expect(damaged).toEqual([{ table: 'jobs', id: bad.id, name: 'Bad', column: 'filters' }]);
  });

  it('findById throws a DamagedRecordError naming the column, not a bare SyntaxError', () => {
    const repo = new JobRepository(db, { onDamagedRow: () => undefined });
    const bad = repo.create(makeJobInput());
    db.prepare('UPDATE jobs SET source = ? WHERE id = ?').run('not json', bad.id);

    let caught: unknown;
    try {
      repo.findById(bad.id);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DamagedRecordError);
    expect((caught as DamagedRecordError).code).toBe('DAMAGED_RECORD');
    expect((caught as DamagedRecordError).context).toEqual({
      table: 'jobs',
      id: bad.id,
      column: 'source',
    });
  });
});
