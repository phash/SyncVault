// ---------------------------------------------------------------------------
// SyncVault — run-mode tests (review 2026-11-12 #43)
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveRunMode } from './run-mode.js';

const ALL_FLAGS = { NODE_ENV: 'development', SYNCVAULT_E2E: '1', SYNCVAULT_SKIP_DIALOGS: '1' };

describe('resolveRunMode', () => {
  it('ignores every developer flag in a packaged app', () => {
    expect(resolveRunMode({ isPackaged: true, env: ALL_FLAGS })).toEqual({
      dev: false,
      e2e: false,
      skipDialogs: false,
    });
  });

  it('honours the flags in an unpackaged app (dev server, e2e harness)', () => {
    expect(resolveRunMode({ isPackaged: false, env: ALL_FLAGS })).toEqual({
      dev: true,
      e2e: true,
      skipDialogs: true,
    });
  });

  it('is production when unpackaged without the flags', () => {
    expect(resolveRunMode({ isPackaged: false, env: { NODE_ENV: 'production' } })).toEqual({
      dev: false,
      e2e: false,
      skipDialogs: false,
    });
  });
});

describe('report URL override (0.11.2)', () => {
  const LOOPBACK = { SYNCVAULT_REPORT_URL: 'http://127.0.0.1:45678/api/report' };

  it('a packaged app never takes it', () => {
    expect(resolveRunMode({ isPackaged: true, env: LOOPBACK }).reportUrl).toBeUndefined();
  });

  it('an unpackaged app takes a loopback http URL', () => {
    expect(resolveRunMode({ isPackaged: false, env: LOOPBACK }).reportUrl).toBe(
      'http://127.0.0.1:45678/api/report',
    );
  });

  it.each([
    'https://evil.example/api/report',
    'http://localhost:4000/api/report',
    'http://127.0.0.1.evil.example/x',
    'http://127.0.0.1@evil.example/x',
    'file:///etc/passwd',
  ])('refuses %s', (url) => {
    expect(
      resolveRunMode({ isPackaged: false, env: { SYNCVAULT_REPORT_URL: url } }).reportUrl,
    ).toBeUndefined();
  });
});

describe('the developer flags are read in run-mode.ts only', () => {
  it.each(['electron-main.ts', 'ipc-handlers.ts'])('%s reads none of them itself', (file) => {
    const source = readFileSync(path.join(__dirname, file), 'utf8');
    expect(source).not.toMatch(
      /NODE_ENV|SYNCVAULT_E2E|SYNCVAULT_SKIP_DIALOGS|SYNCVAULT_REPORT_URL/,
    );
  });
});
