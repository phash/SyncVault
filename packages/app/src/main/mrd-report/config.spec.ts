// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadInstallId, resolveReportCredential, REPORT_CONFIG_FILE } from './config.js';

const KEY = 'mrk_syncvault_abcdefghijklmnopqrstuvwxyz012345';
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-mrd-config-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveReportCredential', () => {
  const file = (): string => path.join(dir, REPORT_CONFIG_FILE);

  it('reads the key baked in at build time', () => {
    fs.writeFileSync(file(), JSON.stringify({ key: KEY }));
    expect(resolveReportCredential({ isPackaged: true, env: {}, configFile: file() })).toBe(KEY);
  });

  it('is null without a baked key', () => {
    expect(resolveReportCredential({ isPackaged: true, env: {}, configFile: file() })).toBeNull();
  });

  it('is null for a broken file or a key of another product', () => {
    fs.writeFileSync(file(), '{not json');
    expect(resolveReportCredential({ isPackaged: true, env: {}, configFile: file() })).toBeNull();
    fs.writeFileSync(file(), JSON.stringify({ key: 'mrk_qm_abcdefghijklmnopqrstuvwxyz' }));
    expect(resolveReportCredential({ isPackaged: true, env: {}, configFile: file() })).toBeNull();
  });

  it('lets SYNCVAULT_REPORT_KEY override only an unpackaged app', () => {
    const env = { SYNCVAULT_REPORT_KEY: 'mrk_syncvault_fromenvfromenvfromenv' };
    fs.writeFileSync(file(), JSON.stringify({ key: KEY }));
    expect(resolveReportCredential({ isPackaged: false, env, configFile: file() })).toBe(
      env.SYNCVAULT_REPORT_KEY,
    );
    expect(resolveReportCredential({ isPackaged: true, env, configFile: file() })).toBe(KEY);
  });
});

describe('loadInstallId', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('creates a UUIDv4 once and keeps it', async () => {
    const file = path.join(dir, 'sub', 'report-install-id');
    const first = await loadInstallId(file);
    expect(first).toMatch(UUID);
    expect(await loadInstallId(file)).toBe(first);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe(first);
  });

  it('replaces a file that holds no UUID', async () => {
    const file = path.join(dir, 'report-install-id');
    fs.writeFileSync(file, 'garbage');
    const id = await loadInstallId(file);
    expect(id).toMatch(UUID);
    expect(fs.readFileSync(file, 'utf8').trim()).toBe(id);
  });

  it('answers lower case for a stored upper-case UUID', async () => {
    const file = path.join(dir, 'report-install-id');
    fs.writeFileSync(file, '0F8FAD5B-D9CB-469F-A165-70867728950E\n');
    expect(await loadInstallId(file)).toBe('0f8fad5b-d9cb-469f-a165-70867728950e');
  });

  it('still answers an id when the file cannot be written', async () => {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, '');
    expect(await loadInstallId(path.join(blocker, 'report-install-id'))).toMatch(UUID);
  });
});
