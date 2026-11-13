// ---------------------------------------------------------------------------
// SyncVault — service constants invariants
// ---------------------------------------------------------------------------
// These guard the audited security-control values (rate limits) and the
// load-bearing service port against accidental drift. If a value here changes
// it should be a deliberate, reviewed change — the test makes that visible.

import { describe, it, expect } from 'vitest';
import {
  SERVICE_PORT,
  SERVICE_HOST,
  SERVICE_BASE_URL,
  SERVICE_WS_URL,
  RATE_LIMIT_WINDOW_MS,
  RATE_LIMIT_GLOBAL_MAX,
  RATE_LIMIT_AI_MAX,
  RATE_LIMIT_TEST_CONNECTION_MAX,
  RATE_LIMIT_RUN_MAX,
  RATE_LIMIT_PHOTO_EXECUTE_MAX,
  MAX_PAGE_LIMIT,
  MAX_PATH_LEN,
  MAX_BATCH_MOVES,
} from './constants.js';

describe('service constants', () => {
  it('pins the service port + derives the loopback URLs from the bind host (H-1)', () => {
    expect(SERVICE_PORT).toBe(7432);
    expect(SERVICE_HOST).toBe('127.0.0.1');
    expect(SERVICE_BASE_URL).toBe('http://127.0.0.1:7432');
    expect(SERVICE_WS_URL).toBe('ws://127.0.0.1:7432');
  });

  it('pins the audited rate-limit window + per-route caps', () => {
    expect(RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(RATE_LIMIT_GLOBAL_MAX).toBe(100);
    expect(RATE_LIMIT_AI_MAX).toBe(10);
    expect(RATE_LIMIT_TEST_CONNECTION_MAX).toBe(5);
    expect(RATE_LIMIT_RUN_MAX).toBe(20);
    // Review 2026-11-12 #3: the app sends a large photo plan in parts.
    expect(RATE_LIMIT_PHOTO_EXECUTE_MAX).toBe(60);
  });

  it('pins the pagination + batch/size bounds', () => {
    expect(MAX_PAGE_LIMIT).toBe(200);
    expect(MAX_PATH_LEN).toBe(1024);
    expect(MAX_BATCH_MOVES).toBe(10_000);
  });
});
