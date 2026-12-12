// @vitest-environment node
// The build step that bakes the mrd-report-1 key into dist/report-config.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeReportConfig } from '../../../scripts/write-report-config.mjs';
import { REPORT_CONFIG_FILE, resolveReportCredential } from './config.js';

const KEY = 'mrk_syncvault_abcdefghijklmnopqrstuvwxyz012345';
let dir: string;
let home: string;
let out: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-report-config-'));
  home = path.join(dir, 'home');
  out = path.join(dir, 'dist', REPORT_CONFIG_FILE);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('writeReportConfig', () => {
  it('writes the key from SYNCVAULT_REPORT_KEY, readable by the app', () => {
    const r = writeReportConfig({
      env: { SYNCVAULT_REPORT_KEY: KEY },
      homeDir: home,
      outFile: out,
    });
    expect(r).toEqual({ written: true, source: 'env' });
    expect(resolveReportCredential({ isPackaged: true, env: {}, configFile: out })).toBe(KEY);
  });

  it('falls back to ~/.config/syncvault/report-key', () => {
    fs.mkdirSync(path.join(home, '.config', 'syncvault'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'syncvault', 'report-key'), `${KEY}\n`);
    expect(writeReportConfig({ env: {}, homeDir: home, outFile: out })).toEqual({
      written: true,
      source: 'file',
    });
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual({ key: KEY });
  });

  it('refuses a build without a key — a release must be able to send', () => {
    expect(() => writeReportConfig({ env: {}, homeDir: home, outFile: out })).toThrow(
      /SYNCVAULT_REPORT_KEY/,
    );
    expect(fs.existsSync(out)).toBe(false);
  });

  it('refuses a key of another product without echoing it', () => {
    const wrong = 'mrk_qm_secretsecretsecretsecret';
    let message = '';
    try {
      writeReportConfig({ env: { SYNCVAULT_REPORT_KEY: wrong }, homeDir: home, outFile: out });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/not a SyncVault report key/);
    expect(message).not.toContain('secretsecret');
  });

  it('with SYNCVAULT_REPORT_KEY_OPTIONAL=1 builds without, removing a stale file', () => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ key: KEY }));
    expect(
      writeReportConfig({
        env: { SYNCVAULT_REPORT_KEY_OPTIONAL: '1' },
        homeDir: home,
        outFile: out,
      }),
    ).toEqual({ written: false, source: null });
    expect(fs.existsSync(out)).toBe(false);
  });
});

describe('predist bakes the key', () => {
  it('runs write-report-config.mjs', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts['predist']).toContain('write-report-config.mjs');
  });
});
