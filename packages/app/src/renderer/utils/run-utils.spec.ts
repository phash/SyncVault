import { describe, it, expect } from 'vitest';
import { RunStatus } from '@syncvault/core';
import type { Run } from '@syncvault/core';
import { findLastRun, lastRunOf } from './run-utils.js';

// Only the fields the helpers read; a full Run needs a dozen unrelated ones.
const run = (id: string, startedAt: number, status = RunStatus.Success, jobId = 'owner'): Run =>
  ({ id, startedAt, status, jobId }) as unknown as Run;

describe('lastRunOf', () => {
  it('returns the run with the larger startedAt', () => {
    expect(lastRunOf(run('a', 1), run('b', 2))?.id).toBe('b');
    expect(lastRunOf(run('a', 3), run('b', 2))?.id).toBe('a');
  });

  it('returns the other when one is missing', () => {
    expect(lastRunOf(undefined, run('b', 2))?.id).toBe('b');
    expect(lastRunOf(run('a', 1), undefined)?.id).toBe('a');
    expect(lastRunOf(undefined, undefined)).toBeUndefined();
  });

  // Final review I-5: a trigger that lands during a long run writes a skipped
  // row with a NEWER startedAt. It must never hide the run it was skipped for.
  it('a failed run beats a newer skipped row, in either order', () => {
    const failed = run('failed', 1, RunStatus.Error);
    const skipped = run('skipped', 2, RunStatus.Skipped);
    expect(lastRunOf(failed, skipped)?.id).toBe('failed');
    expect(lastRunOf(skipped, failed)?.id).toBe('failed');
  });

  it('a running run beats a newer skipped row', () => {
    expect(
      lastRunOf(run('skipped', 2, RunStatus.Skipped), run('running', 1, RunStatus.Running))?.id,
    ).toBe('running');
  });

  it('between two skipped rows the newer one wins', () => {
    expect(lastRunOf(run('a', 1, RunStatus.Skipped), run('b', 2, RunStatus.Skipped))?.id).toBe('b');
  });
});

describe('findLastRun', () => {
  it('picks the owner’s last real run from a newest-first list headed by a skipped row', () => {
    const runs = [
      run('skipped', 3, RunStatus.Skipped, 'wf'),
      run('other', 3, RunStatus.Success, 'job'),
      run('failed', 2, RunStatus.Error, 'wf'),
      run('older', 1, RunStatus.Success, 'wf'),
    ];
    expect(findLastRun(runs, 'wf')?.id).toBe('failed');
    expect(findLastRun(runs, 'job')?.id).toBe('other');
    expect(findLastRun(runs, 'none')).toBeUndefined();
  });
});
