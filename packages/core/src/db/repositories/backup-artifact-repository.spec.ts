import { describe, it, expect, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import {
  BackupArtifactRepository,
  type BackupArtifact,
  type NewBackupArtifact,
} from './backup-artifact-repository.js';

function artifact(over: Partial<BackupArtifact> = {}): BackupArtifact {
  return {
    id: 'a1',
    workflowId: 'wf1',
    runId: 'wf-run-1',
    path: 'd:\\sicherung\\meinesicherung_20260905.7z',
    kind: 'archive',
    namePrefix: 'meinesicherung_',
    destDir: 'd:\\sicherung',
    size: 1024,
    createdAt: 1000,
    sha256: null,
    ...over,
  };
}

describe('BackupArtifactRepository', () => {
  let db: Database.Database;
  let repo: BackupArtifactRepository;

  beforeEach(() => {
    db = createDatabase(':memory:');
    repo = new BackupArtifactRepository(db);
  });

  it('creates the table at schema version 9', () => {
    const row = db.prepare('SELECT MAX(version) AS ver FROM schema_version').get() as {
      ver: number;
    };
    expect(row.ver).toBeGreaterThanOrEqual(9);
  });

  it('round-trips an artifact', () => {
    repo.insert(artifact());
    // `seq` is the recording order the repository adds (#65).
    expect(repo.listByWorkflow('wf1')).toEqual([{ ...artifact(), seq: 1 }]);
  });

  it('round-trips the archive hash, and stores NULL when none is given (V11)', () => {
    repo.insert(artifact({ id: 'h', path: 'ph', sha256: 'ab'.repeat(32) }));
    const noHash: NewBackupArtifact = {
      id: 'n',
      workflowId: 'wf1',
      runId: 'r',
      path: 'pn',
      kind: 'archive',
      namePrefix: 'x_',
      destDir: 'd',
      size: 1,
      createdAt: 2,
    };
    repo.insert(noHash);
    expect(repo.findByPath('ph')?.sha256).toBe('ab'.repeat(32));
    expect(repo.findByPath('pn')?.sha256).toBeNull();
  });

  it('lists newest first', () => {
    repo.insert(artifact({ id: 'old', path: 'p-old', createdAt: 100 }));
    repo.insert(artifact({ id: 'new', path: 'p-new', createdAt: 900 }));
    expect(repo.listByWorkflow('wf1').map((a) => a.id)).toEqual(['new', 'old']);
  });

  it('scopes the listing to one workflow', () => {
    repo.insert(artifact({ id: 'mine', path: 'p1' }));
    repo.insert(artifact({ id: 'theirs', path: 'p2', workflowId: 'wf2' }));
    expect(repo.listByWorkflow('wf1').map((a) => a.id)).toEqual(['mine']);
  });

  it('honours limit and offset', () => {
    repo.insert(artifact({ id: 'c', path: 'pc', createdAt: 100 }));
    repo.insert(artifact({ id: 'b', path: 'pb', createdAt: 200 }));
    repo.insert(artifact({ id: 'a', path: 'pa', createdAt: 300 }));
    expect(repo.listByWorkflow('wf1', 2, 1).map((a) => a.id)).toEqual(['b', 'c']);
  });

  // Review 2026-11-12 #65: rows written while the clock ran ahead must not
  // stay "newest" once it is corrected.
  it('lists in recording order, whatever the clock said', () => {
    repo.insert(artifact({ id: 'first', path: 'p1', createdAt: 3000 }));
    repo.insert(artifact({ id: 'second', path: 'p2', createdAt: 2000 }));
    repo.insert(artifact({ id: 'third', path: 'p3', createdAt: 1000 }));
    const rows = repo.listByWorkflow('wf1');
    expect(rows.map((a) => a.id)).toEqual(['third', 'second', 'first']);
    expect(rows.map((a) => a.seq)).toEqual([3, 2, 1]);
  });

  it('finds by path', () => {
    repo.insert(artifact());
    expect(repo.findByPath(artifact().path)?.id).toBe('a1');
    expect(repo.findByPath('nope')).toBeNull();
  });

  it('finds one row by id (#98: the verify route looks a row up by it)', () => {
    repo.insert(artifact({ id: 'a1' }));
    expect(repo.findById('a1')?.path).toBe(artifact().path);
    expect(repo.findById('nope')).toBeNull();
  });

  it('rejects two rows for the same path', () => {
    repo.insert(artifact({ id: 'first' }));
    expect(() => repo.insert(artifact({ id: 'second' }))).toThrow();
  });

  it('rejects an unknown kind', () => {
    // The CHECK constraint is the last line of defence if a caller bypasses Zod.
    expect(() => repo.insert(artifact({ kind: 'sideways' as any }))).toThrow();
  });

  it('deletes by id', () => {
    repo.insert(artifact());
    repo.deleteById('a1');
    expect(repo.listByWorkflow('wf1')).toEqual([]);
  });

  it('deletes every row of one workflow and reports the count', () => {
    repo.insert(artifact({ id: 'a', path: 'pa' }));
    repo.insert(artifact({ id: 'b', path: 'pb' }));
    repo.insert(artifact({ id: 'c', path: 'pc', workflowId: 'wf2' }));
    expect(repo.deleteByWorkflowId('wf1')).toBe(2);
    expect(repo.listByWorkflow('wf2')).toHaveLength(1);
  });
});
