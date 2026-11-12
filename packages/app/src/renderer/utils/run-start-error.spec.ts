import { describe, it, expect } from 'vitest';
import { ServiceApiError } from '../hooks/useServiceApi.js';
import { runStartErrorKey } from './run-start-error.js';

describe('runStartErrorKey (review 2026-11-12 #47)', () => {
  it('names a run that is still stopping', () => {
    const err = new ServiceApiError(JSON.stringify({ error: 'x', code: 'JOB_STOPPING' }), 409);
    expect(runStartErrorKey(err)).toBe('jobs.stillStopping');
  });

  it('keeps the general message for everything else', () => {
    expect(runStartErrorKey(new Error('ECONNREFUSED'))).toBe('dashboard.runFailed');
    expect(runStartErrorKey(new ServiceApiError('{"error":"x"}', 500))).toBe('dashboard.runFailed');
    expect(runStartErrorKey(new ServiceApiError('{"code":"JOB_ALREADY_RUNNING"}', 409))).toBe(
      'dashboard.runFailed',
    );
    expect(runStartErrorKey(undefined)).toBe('dashboard.runFailed');
  });
});
