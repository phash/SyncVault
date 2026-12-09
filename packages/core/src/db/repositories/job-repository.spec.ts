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
      const source: Location = { type: 'local', path: '/data/src' };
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

// FTP / SFTP were removed (adapters 2026-10-03, schemas field feedback
// 2026-12). A database from before can still hold such a job. It must stay
// listed (never dropped: it is the user's data), carry nothing of the old
// connection out of the repository (host, user, password, private key stay
// in the row) and be recognisable as not runnable.
describe('JobRepository — a stored job of a removed location type (ftp / sftp)', () => {
  let db: Database.Database;
  let repo: JobRepository;

  beforeEach(() => {
    db = createDatabase(':memory:');
    repo = new JobRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  const ftpSource = {
    type: 'ftp',
    host: 'ftp.example.com',
    port: 21,
    username: 'alice',
    password: 'hunter2-ftp',
    path: '/backup',
    secure: false,
  };
  const sftpDest = {
    type: 'sftp',
    host: 'sftp.example.com',
    port: 22,
    username: 'bob',
    password: 'hunter2-sftp',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----SECRET',
    path: '/remote',
  };

  function insertRaw(id: string, source: unknown, destination: unknown): void {
    db.prepare(
      `INSERT INTO jobs (id, name, description, type, source, destination, triggers, filters, options, enabled, created_at, updated_at)
       VALUES (?, ?, NULL, 'backup', ?, ?, '[]', '{}', '{"conflictStrategy":"newer-wins","deleteOrphans":false}', 1, ?, ?)`,
    ).run(id, `Legacy ${id}`, JSON.stringify(source), JSON.stringify(destination), 1, 1);
  }

  it('is listed with its locations read as unsupported, the other jobs unchanged', () => {
    const good = repo.create(makeJobInput());
    insertRaw('legacy-ftp', ftpSource, { type: 'local', path: '/dest' });
    insertRaw('legacy-sftp', { type: 'local', path: '/src' }, sftpDest);

    const all = repo.findAll();
    expect(all.map((j) => j.id).sort()).toEqual([good.id, 'legacy-ftp', 'legacy-sftp'].sort());
    expect(repo.findEnabled()).toHaveLength(3);

    const ftp = repo.findById('legacy-ftp')!;
    expect(ftp.source).toEqual({ type: 'unsupported', adapter: 'ftp' });
    expect(ftp.destination).toEqual({ type: 'local', path: '/dest' });
    const sftp = repo.findById('legacy-sftp')!;
    expect(sftp.destination).toEqual({ type: 'unsupported', adapter: 'sftp' });
    expect(repo.findById(good.id)!.source).toEqual({ type: 'local', path: '/src' });
  });

  it('never hands the old connection data out', () => {
    insertRaw('legacy-ftp', ftpSource, sftpDest);
    const text = JSON.stringify([repo.findAll(), repo.findById('legacy-ftp')]);
    for (const secret of ['hunter2-ftp', 'hunter2-sftp', 'SECRET', 'alice', 'example.com']) {
      expect(text).not.toContain(secret);
    }
  });

  it('keeps the stored row as it was through an edit of other fields', () => {
    insertRaw('legacy-ftp', ftpSource, sftpDest);

    repo.update('legacy-ftp', { enabled: false, name: 'Renamed' });

    const row = db
      .prepare('SELECT source, destination, enabled, name FROM jobs WHERE id = ?')
      .get('legacy-ftp') as { source: string; destination: string; enabled: number; name: string };
    expect(JSON.parse(row.source)).toEqual(ftpSource);
    expect(JSON.parse(row.destination)).toEqual(sftpDest);
    expect(row.enabled).toBe(0);
    expect(row.name).toBe('Renamed');
  });

  it('reads a location without a known type the same way, never as a local folder', () => {
    insertRaw('no-type', { path: '/remote/only' }, { type: 'local', path: '/dest' });
    insertRaw('not-an-object', null, { type: 'local', path: '/dest' });

    expect(repo.findById('no-type')!.source).toEqual({ type: 'unsupported', adapter: 'unknown' });
    expect(repo.findById('not-an-object')!.source).toEqual({
      type: 'unsupported',
      adapter: 'unknown',
    });
  });
});
