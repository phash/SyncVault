import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { initFileLogger, getFileLogger } from './logger.js';

describe('File Logger', () => {
  let tmpDir: string;

  afterEach(() => {
    // Close transports to release file handles
    const logger = getFileLogger();
    logger.close();

    // Clean up temp directory
    if (tmpDir && existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true, force: true });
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
