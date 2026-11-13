// ---------------------------------------------------------------------------
// SyncVault — Jobs page runId → jobId map (APP-6), bounded (#118)
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { RunStatus } from '@syncvault/core';
import type { Run } from '@syncvault/core';
import { MAX_ANNOUNCED_RUNS, noteAnnouncedRun, pruneAnnouncedRuns } from './announced-runs.js';

const row = (id: string, status: RunStatus): Run => ({
  id,
  jobId: 'job-1',
  kind: 'job',
  status,
  startedAt: 1,
  finishedAt: null,
  filesScanned: 0,
  filesCopied: 0,
  filesDeleted: 0,
  filesSkipped: 0,
  bytesTotal: 0,
  errorMessage: null,
  remainingPlan: null,
  throughputBytes: null,
});

describe('noteAnnouncedRun', () => {
  it('learns the job of a started and of a resumed run', () => {
    const a = noteAnnouncedRun(new Map(), {
      type: 'job:started',
      payload: { runId: 'r1', jobId: 'job-1' },
    });
    expect(a.get('r1')).toBe('job-1');
    const b = noteAnnouncedRun(new Map(), {
      type: 'job:resumed',
      payload: { runId: 'r2', jobId: 'job-2' },
    });
    expect(b.get('r2')).toBe('job-2');
  });

  it.each(['job:finished', 'job:error', 'job:paused'] as const)('forgets it on %s', (type) => {
    const prev = new Map([['r1', 'job-1']]);
    const payload =
      type === 'job:finished'
        ? { runId: 'r1', jobId: 'job-1', status: 'success' }
        : { runId: 'r1', jobId: 'job-1' };
    const next = noteAnnouncedRun(prev, { type, payload } as never);
    expect(next.has('r1')).toBe(false);
  });

  it('keeps the same map for an event that changes nothing', () => {
    const prev = new Map([['r1', 'job-1']]);
    expect(
      noteAnnouncedRun(prev, { type: 'job:paused', payload: { runId: 'rX', jobId: 'job-1' } }),
    ).toBe(prev);
  });
});

describe('pruneAnnouncedRuns (Review 2026-11-12 #118)', () => {
  it('drops a run whose row ended, keeps a running one and one not listed yet', () => {
    const prev = new Map([
      ['ended', 'job-1'],
      ['running', 'job-1'],
      ['unlisted', 'job-1'],
    ]);
    const next = pruneAnnouncedRuns(prev, [
      row('ended', RunStatus.Success),
      row('running', RunStatus.Running),
    ]);
    expect([...next.keys()]).toEqual(['running', 'unlisted']);
  });

  it('keeps the same map when nothing goes', () => {
    const prev = new Map([['running', 'job-1']]);
    expect(pruneAnnouncedRuns(prev, [row('running', RunStatus.Running)])).toBe(prev);
  });

  it('keeps at most the newest MAX_ANNOUNCED_RUNS entries', () => {
    const prev = new Map(
      Array.from({ length: MAX_ANNOUNCED_RUNS + 5 }, (_, i) => [`r${i}`, 'job-1'] as const),
    );
    const next = pruneAnnouncedRuns(prev, []);
    expect(next.size).toBe(MAX_ANNOUNCED_RUNS);
    expect(next.has('r0')).toBe(false);
    expect(next.has(`r${MAX_ANNOUNCED_RUNS + 4}`)).toBe(true);
  });
});
