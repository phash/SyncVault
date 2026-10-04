import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initFileLogger, getFileLogger } from './logger.js';

describe('File Logger', () => {
  let tmpDir: string;

  afterEach(async () => {
    // Close transports to release file handles
    const logger = getFileLogger();
    logger.close();

    // winston-daily-rotate-file finalises asynchronously after close() — it
    // rotates its internal hash file + audit file some ticks later. If we
    // rmSync the directory immediately the finalisation step hits ENOENT
    // and fires as an uncaught exception in vitest. Give it a small window
    // to settle before deleting.
    await new Promise((resolve) => setTimeout(resolve, 150));

    // Clean up temp directory (ignore errors — DRF may still be holding it)
    if (tmpDir && existsSync(tmpDir)) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  });

  it('getFileLogger should return a silent logger before initialisation', () => {
    const logger = getFileLogger();
    expect(logger).toBeDefined();
    expect(logger.silent).toBe(true);
  });

  it('initFileLogger should create log directory', () => {
    tmpDir = path.join(os.tmpdir(), `sv-logger-test-${Date.now()}`);
    initFileLogger(tmpDir);
    expect(existsSync(tmpDir)).toBe(true);
  });

  it('initFileLogger should create logger with two transports', () => {
    tmpDir = path.join(os.tmpdir(), `sv-logger-test-${Date.now()}`);
    const logger = initFileLogger(tmpDir);
    // DailyRotateFile transports for app.log and error.log
    expect(logger.transports.length).toBe(2);
  });

  it('getFileLogger should return the initialised logger', () => {
    tmpDir = path.join(os.tmpdir(), `sv-logger-test-${Date.now()}`);
    const logger = initFileLogger(tmpDir);
    expect(getFileLogger()).toBe(logger);
    expect(getFileLogger().silent).toBeFalsy();
  });
});

// SVC-18 (review 2026-10-03): `JSON.stringify` of an Error is `{}` — its
// fields are non-enumerable — so every `log.warn('…', { err })` in the service
// wrote `{"err":{}}` and the one thing an operator needed from the log was
// gone. The meta formatter must keep message + code, nested too, and the stack
// only at debug level (stacks carry absolute paths and are noise at info).
describe('formatLogMeta (SVC-18)', () => {
  it('serialises a top-level Error to message + code', async () => {
    const { formatLogMeta } = await import('./logger.js');
    const err = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const out = JSON.parse(formatLogMeta({ err }, 'warn')) as {
      err: { message: string; code: string; stack?: string };
    };
    expect(out.err.message).toBe('disk full');
    expect(out.err.code).toBe('ENOSPC');
    expect(out.err.stack).toBeUndefined();
  });

  it('serialises nested Errors and keeps plain fields untouched', async () => {
    const { formatLogMeta } = await import('./logger.js');
    const out = JSON.parse(
      formatLogMeta({ jobId: 'j1', detail: { cause: new TypeError('bad') } }, 'error'),
    ) as { jobId: string; detail: { cause: { message: string; name: string } } };
    expect(out.jobId).toBe('j1');
    expect(out.detail.cause.message).toBe('bad');
    expect(out.detail.cause.name).toBe('TypeError');
  });

  it('includes the stack at debug level only', async () => {
    const { formatLogMeta } = await import('./logger.js');
    const out = JSON.parse(formatLogMeta({ err: new Error('x') }, 'debug')) as {
      err: { stack?: string };
    };
    expect(out.err.stack).toContain('Error: x');
  });

  it('returns an empty string for empty meta', async () => {
    const { formatLogMeta } = await import('./logger.js');
    expect(formatLogMeta({}, 'info')).toBe('');
  });
});
