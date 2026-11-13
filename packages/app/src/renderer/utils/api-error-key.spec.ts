import { describe, it, expect } from 'vitest';
import { ServiceApiError } from '../hooks/useServiceApi.js';
import { aiChatErrorKey, apiErrorKey } from './api-error-key.js';

/** Built the way the real client builds it: the raw body is the message. */
function refused(code: string | null, status = 409): ServiceApiError {
  const body = code === null ? { error: 'Internal server error' } : { error: 'Job "3f2a" x', code };
  return new ServiceApiError(JSON.stringify(body), status);
}

// Review 2026-11-12 #54
describe('apiErrorKey', () => {
  it.each([
    ['JOB_NOT_RUNNING', 'jobs.errors.notRunning'],
    ['JOB_NOT_PAUSABLE', 'jobs.errors.notPausable'],
    ['NO_PAUSED_RUN', 'jobs.errors.noPausedRun'],
    ['JOB_CONFIG_CHANGED', 'jobs.errors.configChanged'],
    ['ENGINE_STOPPED', 'jobs.errors.engineStopped'],
    ['JOB_ALREADY_RUNNING', 'jobs.alreadyRunning'],
    ['ALREADY_RUNNING', 'jobs.alreadyRunning'],
    ['JOB_STOPPING', 'jobs.stillStopping'],
  ])('maps %s to a sentence', (code, key) => {
    expect(apiErrorKey(refused(code))).toBe(key);
  });

  it('says "still stopping, delete again" for a delete refused as already running', () => {
    expect(apiErrorKey(refused('JOB_ALREADY_RUNNING'), 'delete')).toBe(
      'jobs.errors.stillStoppingDelete',
    );
    expect(apiErrorKey(refused('ALREADY_RUNNING'), 'delete')).toBe(
      'jobs.errors.stillStoppingDelete',
    );
  });

  it('falls back by status, never to the raw body', () => {
    expect(apiErrorKey(refused(null, 429))).toBe('jobs.errors.rateLimited');
    expect(apiErrorKey(refused(null, 404))).toBe('jobs.errors.notFound');
    expect(apiErrorKey(refused(null, 500))).toBe('jobs.errors.generic');
    expect(apiErrorKey(new ServiceApiError('not json', 500))).toBe('jobs.errors.generic');
  });

  it('a request that never reached the service is "unreachable"', () => {
    expect(apiErrorKey(new TypeError('Failed to fetch'))).toBe('jobs.errors.unreachable');
  });
});

describe('aiChatErrorKey', () => {
  it('a provider timeout (504 ai-timeout) reads as "took too long" (#110)', () => {
    expect(aiChatErrorKey(refused('ai-timeout', 504))).toBe('ai.chatTimeout');
  });

  it('a missing Ollama model (409 ai-model-missing) names the model problem (#177)', () => {
    expect(aiChatErrorKey(refused('ai-model-missing', 409))).toBe('ai.modelMissing');
  });

  it('a rate limit and any other failure keep their texts', () => {
    expect(aiChatErrorKey(refused(null, 429))).toBe('jobs.errors.rateLimited');
    expect(aiChatErrorKey(refused(null, 500))).toBe('ai.chatError');
    expect(aiChatErrorKey(new TypeError('Failed to fetch'))).toBe('jobs.errors.unreachable');
  });
});
