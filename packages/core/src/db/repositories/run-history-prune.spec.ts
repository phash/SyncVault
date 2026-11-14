// ---------------------------------------------------------------------------
// Review 2026-11-12 #37: runs and their per-file log rows were never pruned.
// `pruneHistoryChunk` removes finished runs older than a cutoff, in bounded
// chunks, and never a run that is running, paused, still has undo entries,
// or is the newest of its job / Sicherung. On :memory: and a real file DB.
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { RunRepository } from './run-repository.js';
import {
  DEFAULT_HISTORY_RETENTION_DAYS,
  HISTORY_RETENTION_DAYS_KEY,
  historyCutoff,
  isValidHistoryRetentionValue,
  parseHistoryRetentionDays,
} from '../../models/history-retention.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 13, 12, 0, 0);

describe('history retention setting (#37)', () => {
  it('defaults to 90 days, 0 keeps everything, junk falls back to the default', () => {
    expect(HISTORY_RETENTION_DAYS_KEY).toBe('historyRetentionDays');
    expect(DEFAULT_HISTORY_RETENTION_DAYS).toBe(90);
    expect(parseHistoryRetentionDays(() => null)).toBe(90);
    expect(parseHistoryRetentionDays(() => '30')).toBe(30);
    expect(parseHistoryRetentionDays(() => '0')).toBe(0);
    expect(parseHistoryRetentionDays(() => 'abc')).toBe(90);
    expect(parseHistoryRetentionDays(() => '-5')).toBe(90);
    expect(parseHistoryRetentionDays(() => '99999')).toBe(3650);
    expect(historyCutoff(0, NOW)).toBeNull();
    expect(historyCutoff(90, NOW)).toBe(NOW - 90 * DAY);
  });

  it('the settings route accepts whole days from 0 to 3650 only', () => {
    for (const ok of ['0', '1', '90', '3650', ' 30 ']) {
      expect(isValidHistoryRetentionValue(ok)).toBe(true);
    }
    for (const bad of ['', '-1', '3651', '1.5', 'x']) {
      expect(isValidHistoryRetentionValue(bad)).toBe(false);
    }
  });
});

describe.each([
  ['in memory', false],
  ['in a file', true],
])('RunRepository.pruneHistoryChunk (%s)', (_label, onDisk) => {
  let db: Database.Database;
  let repo: RunRepository;
  let dir: string | undefined;

  beforeEach(() => {
    if (onDisk) {
      dir = mkdtempSync(join(tmpdir(), 'svault-prune-'));
      db = createDatabase(join(dir, 'syncvault.db'));
    } else {
      db = createDatabase(':memory:');
    }
    repo = new RunRepository(db);
    for (const id of ['job-a', 'job-b']) {
      db.prepare(
        `INSERT INTO jobs (id,name,type,source,destination,triggers,filters,options,created_at,updated_at)
         VALUES (?, ?, 'backup', '{}', '{}', '[]', '{}', '{}', 1, 1)`,
      ).run(id, id);
    }
  });

  afterEach(() => {
    db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function run(
    id: string,
    owner: { job?: string; workflow?: string },
    status: string,
    ageDays: number,
    logs = 3,
  ): void {
    const started = NOW - ageDays * DAY;
    const finished = status === 'running' || status === 'paused' ? null : started + 1000;
    db.prepare(
      `INSERT INTO runs (id, job_id, workflow_id, status, started_at, finished_at) VALUES (?,?,?,?,?,?)`,
    ).run(id, owner.job ?? null, owner.workflow ?? null, status, started, finished);
    const ins = db.prepare(
      `INSERT INTO logs (run_id, level, message, timestamp) VALUES (?, 'info', 'copied', ?)`,
    );
    for (let i = 0; i < logs; i++) ins.run(id, started);
  }

  const runIds = (): string[] =>
    (db.prepare('SELECT id FROM runs ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  const logCount = (runId: string): number =>
    (db.prepare('SELECT COUNT(*) AS n FROM logs WHERE run_id = ?').get(runId) as { n: number }).n;

  it('removes old finished runs with their logs, keeps everything it must', () => {
    run('a-old-1', { job: 'job-a' }, 'success', 200);
    run('a-old-2', { job: 'job-a' }, 'error', 120);
    run('a-old-skip', { job: 'job-a' }, 'skipped', 100, 0);
    run('a-old-running', { job: 'job-a' }, 'running', 150);
    run('a-old-paused', { job: 'job-a' }, 'paused', 150);
    run('a-old-undo', { job: 'job-a' }, 'warning', 150);
    db.prepare(
      `INSERT INTO undo_items (id, run_id, original_path, backup_path, action, size, expires_at, created_at)
       VALUES ('u1', 'a-old-undo', '/a', '/b', 'delete', 1, 9, 1)`,
    ).run();
    run('a-recent', { job: 'job-a' }, 'success', 10);
    run('b-old-1', { job: 'job-b' }, 'success', 300);
    run('b-old-newest', { job: 'job-b' }, 'cancelled', 200); // newest of job-b
    run('w-old', { workflow: 'wf-1' }, 'success', 400);
    run('w-old-newest', { workflow: 'wf-1' }, 'success', 95); // newest of wf-1

    let total = 0;
    for (;;) {
      const res = repo.pruneHistoryChunk({ cutoff: NOW - 90 * DAY, maxRuns: 2, maxLogs: 2 });
      total += res.runsDeleted;
      if (!res.more) break;
    }

    expect(total).toBe(5);
    expect(runIds()).toEqual([
      'a-old-paused',
      'a-old-running',
      'a-old-undo',
      'a-recent',
      'b-old-newest',
      'w-old-newest',
    ]);
    for (const gone of ['a-old-1', 'a-old-2', 'b-old-1', 'w-old']) expect(logCount(gone)).toBe(0);
    expect(logCount('a-old-undo')).toBe(3);
    expect(logCount('a-recent')).toBe(3);
    expect(db.prepare(`SELECT id FROM undo_items`).all()).toEqual([{ id: 'u1' }]);
    expect(repo.pruneHistoryChunk({ cutoff: NOW - 90 * DAY, maxRuns: 50, maxLogs: 5000 })).toEqual({
      runsDeleted: 0,
      logsDeleted: 0,
      more: false,
    });
  });

  it('one chunk does bounded work: at most maxLogs log rows, runs only once their logs are gone', () => {
    run('a-old', { job: 'job-a' }, 'success', 200, 7);
    run('a-new', { job: 'job-a' }, 'success', 1, 0);

    const first = repo.pruneHistoryChunk({ cutoff: NOW - 90 * DAY, maxRuns: 10, maxLogs: 5 });
    expect(first).toEqual({ runsDeleted: 0, logsDeleted: 5, more: true });
    expect(runIds()).toContain('a-old');

    const second = repo.pruneHistoryChunk({ cutoff: NOW - 90 * DAY, maxRuns: 10, maxLogs: 5 });
    expect(second).toEqual({ runsDeleted: 1, logsDeleted: 2, more: false });
    expect(runIds()).toEqual(['a-new']);
  });
});
