// ---------------------------------------------------------------------------
// SyncVault — the desktop app's per-user data directory (review 2026-11-12 #100)
// ---------------------------------------------------------------------------
// Electron names `userData` after package.json's `name` (`@syncvault/app`),
// so the packaged app keeps its database in %APPDATA%\@syncvault\app — while
// the CLI restore looked in %APPDATA%\SyncVault and refused ("does not
// exist"). Older docs and some installs used the latter, so both are read and
// the one that holds a database wins. Nothing is moved.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_USER_DATA_SEGMENTS, getAppDbPath, resolveAppUserDataDir } from './paths.js';

describe('resolveAppUserDataDir (#100)', () => {
  const originalPlatform = process.platform;
  const saved = { APPDATA: process.env['APPDATA'], XDG: process.env['XDG_CONFIG_HOME'] };
  let base: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'sv-app-userdata-'));
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    if (saved.APPDATA === undefined) delete process.env['APPDATA'];
    else process.env['APPDATA'] = saved.APPDATA;
    if (saved.XDG === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = saved.XDG;
    rmSync(base, { recursive: true, force: true });
  });

  function onWindows(): void {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env['APPDATA'] = base;
  }

  it('names the folder Electron really uses: <APPDATA>\\@syncvault\\app', () => {
    onWindows();
    expect(resolveAppUserDataDir()).toBe(join(base, '@syncvault', 'app'));
    expect(getAppDbPath()).toBe(join(base, '@syncvault', 'app', 'syncvault.db'));
  });

  it('prefers the folder that holds a database', () => {
    onWindows();
    mkdirSync(join(base, '@syncvault', 'app'), { recursive: true });
    mkdirSync(join(base, 'SyncVault'), { recursive: true });
    writeFileSync(join(base, 'SyncVault', 'syncvault.db'), 'db');
    expect(resolveAppUserDataDir()).toBe(join(base, 'SyncVault'));

    writeFileSync(join(base, '@syncvault', 'app', 'syncvault.db'), 'db');
    expect(resolveAppUserDataDir()).toBe(join(base, '@syncvault', 'app'));
  });

  it('falls back to an existing legacy folder when neither holds a database', () => {
    onWindows();
    mkdirSync(join(base, 'SyncVault'), { recursive: true });
    expect(resolveAppUserDataDir()).toBe(join(base, 'SyncVault'));
  });

  it('uses XDG_CONFIG_HOME on Linux', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env['XDG_CONFIG_HOME'] = base;
    expect(resolveAppUserDataDir()).toBe(join(base, '@syncvault', 'app'));
  });

  it('matches the app package name (drift pin)', () => {
    const pkg = JSON.parse(
      readFileSync(join(__dirname, '..', '..', 'app', 'package.json'), 'utf8'),
    ) as { name?: string; productName?: string };
    expect(pkg.productName).toBeUndefined();
    expect([...APP_USER_DATA_SEGMENTS]).toEqual(pkg.name?.split('/'));
  });
});
