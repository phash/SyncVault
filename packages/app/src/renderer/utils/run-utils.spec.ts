import { describe, it, expect } from 'vitest';
import type { Run } from '@syncvault/core';
import { newerRun } from './run-utils.js';

const run = (id: string, startedAt: number): Run => ({ id, startedAt }) as unknown as Run;

describe('newerRun', () => {
  it('returns the run with the larger startedAt', () => {
    expect(newerRun(run('a', 1), run('b', 2))?.id).toBe('b');
    expect(newerRun(run('a', 3), run('b', 2))?.id).toBe('a');
  });
  it('returns the other when one is missing', () => {
    expect(newerRun(undefined, run('b', 2))?.id).toBe('b');
    expect(newerRun(run('a', 1), undefined)?.id).toBe('a');
    expect(newerRun(undefined, undefined)).toBeUndefined();
  });
});
