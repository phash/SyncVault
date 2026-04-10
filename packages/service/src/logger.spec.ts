import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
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
