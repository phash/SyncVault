// ---------------------------------------------------------------------------
// SyncVault — which message a refused Stop / Pause / Resume / Delete gets
// ---------------------------------------------------------------------------
//
// Review 2026-11-12 #54: the error dialog showed the service's raw JSON body
// (`{"error":"Job \"3f2a…\" is not running","code":"JOB_NOT_RUNNING"}`), in
// English, with braces and a UUID. The service's `code` is stable; the
// message is not meant for the user. This maps the code to a sentence.
// `err.message` is never shown.

import { ServiceApiError } from '../hooks/useServiceApi.js';

/** What the user tried: the same code means something else for a delete. */
export type ApiErrorAction = 'run-control' | 'delete';

export type ApiErrorKey =
  | 'jobs.errors.notRunning'
  | 'jobs.errors.notPausable'
  | 'jobs.errors.noPausedRun'
  | 'jobs.errors.configChanged'
  | 'jobs.errors.engineStopped'
  | 'jobs.errors.stillStoppingDelete'
  | 'jobs.errors.rateLimited'
  | 'jobs.errors.notFound'
  | 'jobs.errors.generic'
  | 'jobs.errors.unreachable'
  | 'jobs.alreadyRunning'
  | 'jobs.stillStopping';

/** Codes of `JobStateErrorCode` (service/job-state-error.ts) and the routes. */
const CODE_KEYS: Readonly<Record<string, ApiErrorKey>> = {
  JOB_NOT_RUNNING: 'jobs.errors.notRunning',
  JOB_NOT_PAUSABLE: 'jobs.errors.notPausable',
  NO_PAUSED_RUN: 'jobs.errors.noPausedRun',
  JOB_CONFIG_CHANGED: 'jobs.errors.configChanged',
  ENGINE_STOPPED: 'jobs.errors.engineStopped',
  JOB_STOPPING: 'jobs.stillStopping',
  JOB_ALREADY_RUNNING: 'jobs.alreadyRunning',
  ALREADY_RUNNING: 'jobs.alreadyRunning',
};

/** The locale key for a refused run control or delete. */
export function apiErrorKey(err: unknown, action: ApiErrorAction = 'run-control'): ApiErrorKey {
  if (!(err instanceof ServiceApiError)) return 'jobs.errors.unreachable';
  const code = err.code;
  // A delete is refused with "already running" while the stopped run lets go.
  if (
    action === 'delete' &&
    (code === 'JOB_ALREADY_RUNNING' || code === 'ALREADY_RUNNING' || code === 'JOB_STOPPING')
  ) {
    return 'jobs.errors.stillStoppingDelete';
  }
  const key = code === undefined ? undefined : CODE_KEYS[code];
  if (key !== undefined) return key;
  if (err.status === 429) return 'jobs.errors.rateLimited';
  if (err.status === 404) return 'jobs.errors.notFound';
  return 'jobs.errors.generic';
}

/**
 * Review 2026-11-12 #54: the AI chat showed the service's raw body
 * (`{"error":"Chat failed"}`, the 429 JSON). Never `err.message`.
 */
export type AiChatErrorKey =
  | 'jobs.errors.unreachable'
  | 'jobs.errors.rateLimited'
  | 'ai.chatError'
  | 'ai.chatTimeout'
  | 'ai.modelMissing';

export function aiChatErrorKey(err: unknown): AiChatErrorKey {
  if (!(err instanceof ServiceApiError)) return 'jobs.errors.unreachable';
  // #110: the provider did not answer within the service's time limit.
  if (err.code === 'ai-timeout') return 'ai.chatTimeout';
  // #177: Ollama runs, but the chosen model is not installed.
  if (err.code === 'ai-model-missing') return 'ai.modelMissing';
  return err.status === 429 ? 'jobs.errors.rateLimited' : 'ai.chatError';
}
