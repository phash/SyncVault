// ---------------------------------------------------------------------------
// SyncVault — Work folder for archives routes (0.10.4 §C.1)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ConflictStrategy, JobType, TriggerType } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';

const UNC = process.platform === 'win32' ? '\\\\nas\\share\\staging' : '//nas/share/staging';
const DENIED = process.platform === 'win32' ? 'C:\\Windows\\Temp\\sv-staging' : '/etc/sv-staging';
const EMBEDDED_DEFAULT = process.platform === 'win32' ? 'C:\\temp' : '/tmp';

interface StagingInfo {
  stored: string | null;
  effective: string;
  defaultPath: string;
}

describe('Backup staging routes (0.10.4 §C.1)', () => {
  let app: FastifyInstance;
  let tmp: string;

  beforeEach(async () => {
    app = await createTestServer();
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-staging-route-')));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const put = (p: string | null) =>
    app.inject({ method: 'PUT', url: '/api/settings/backup-staging', payload: { path: p } });

  const get = async (): Promise<StagingInfo> =>
    (await app.inject({ method: 'GET', url: '/api/settings/backup-staging' })).json<{
      data: StagingInfo;
    }>().data;

  function createJobWithSource(source: string): void {
    app.repos.jobs.create({
      name: 'Praxis-Backup',
      description: '',
      type: JobType.Backup,
      source: { type: 'local', path: source },
      destination: { type: 'local', path: path.join(tmp, 'nas') },
      triggers: [{ type: TriggerType.Manual }],
      filters: {},
      options: { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: false },
      enabled: true,
    });
  }

  it('reports the default while nothing is stored', async () => {
    expect(await get()).toEqual({
      stored: null,
      effective: EMBEDDED_DEFAULT,
      defaultPath: EMBEDDED_DEFAULT,
    });
  });

  it('stores an absolute folder and reports it as effective — without creating it yet', async () => {
    const target = path.join(tmp, 'arbeitsordner');
    expect((await put(target)).statusCode).toBe(204);
    const data = await get();
    expect(data.stored).toBe(target);
    expect(data.effective).toBe(target);
    // Created on demand by the first packed run, not by saving.
    expect(fs.existsSync(target)).toBe(false);
  });

  it('resets to the default with null', async () => {
    await put(path.join(tmp, 'arbeitsordner'));
    expect((await put(null)).statusCode).toBe(204);
    expect((await get()).stored).toBeNull();
  });

  it('refuses a relative path', async () => {
    const res = await put('relative/staging');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'staging-not-absolute' });
    expect((await get()).stored).toBeNull();
  });

  it('refuses a UNC path', async () => {
    const res = await put(UNC);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'staging-not-usable' });
  });

  // Security finding on 10a: a share path is refused before ANY filesystem
  // call — a stat / mkdir / probe on `\\\\attacker\\x` makes the service
  // authenticate there (SEC-7). The work folder is never on a share.
  it('refuses a backslash UNC path before any filesystem call', async () => {
    const stat = vi.spyOn(fs.promises, 'stat');
    const mkdir = vi.spyOn(fs.promises, 'mkdir');
    const writeFile = vi.spyOn(fs.promises, 'writeFile');
    const res = await put('\\\\attacker\\x\\staging');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'staging-not-usable', reason: 'network-path' });
    const touched = [...stat.mock.calls, ...mkdir.mock.calls, ...writeFile.mock.calls].some(
      ([p]) => typeof p === 'string' && p.includes('attacker'),
    );
    expect(touched).toBe(false);
    expect((await get()).stored).toBeNull();
  });

  it('refuses a protected system folder', async () => {
    const res = await put(DENIED);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'staging-not-usable' });
  });

  it('refuses a folder inside a job source and names the job', async () => {
    createJobWithSource(path.join(tmp, 'praxis'));
    const res = await put(path.join(tmp, 'praxis', 'staging'));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'staging-inside-job-folder',
      details: [{ name: 'Praxis-Backup', kind: 'job' }],
    });
  });

  it('refuses the job folder itself', async () => {
    createJobWithSource(path.join(tmp, 'praxis'));
    expect((await put(path.join(tmp, 'praxis'))).statusCode).toBe(400);
  });

  it('refuses a folder inside a Sicherung destination and names the Sicherung', async () => {
    app.repos.workflows.create({
      name: 'Sicherung nachts',
      description: '',
      steps: [
        {
          id: 'b1',
          type: 'backup',
          config: { destDir: path.join(tmp, 'nas'), nameTemplate: 'sich_%YYYY%MM%DD' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
      triggers: [{ type: TriggerType.Manual }],
      enabled: true,
    });
    const res = await put(path.join(tmp, 'nas', 'arbeit'));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'staging-inside-job-folder',
      details: [{ name: 'Sicherung nachts', kind: 'workflow' }],
    });
  });

  it('accepts a folder that merely CONTAINS a job folder', async () => {
    createJobWithSource(path.join(tmp, 'praxis'));
    expect((await put(tmp)).statusCode).toBe(204);
  });

  it('a refused PUT leaves the previous value intact', async () => {
    const good = path.join(tmp, 'arbeitsordner');
    await put(good);
    expect((await put(UNC)).statusCode).toBe(400);
    expect((await get()).stored).toBe(good);
  });

  it('refuses a folder this service cannot create files in', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const locked = path.join(tmp, 'locked');
    fs.mkdirSync(locked, { mode: 0o500 });
    try {
      const res = await put(path.join(locked, 'arbeit'));
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'staging-no-access' });
      expect((await get()).stored).toBeNull();
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  // Review 2026-11-12 #116: a missing work folder was checked by writing a
  // probe file into the first EXISTING ancestor — up to the drive root, a
  // folder the user never named (as LocalSystem: anyone's profile). Now only
  // the named folder itself is created, probed and removed again.
  it('writes nothing into an existing ancestor of a missing work folder', async () => {
    const before = fs.readdirSync(tmp);
    const openSpy = vi.spyOn(fs.promises, 'open');
    const target = path.join(tmp, 'a', 'b', 'arbeit');
    expect((await put(target)).statusCode).toBe(204);
    const opened = openSpy.mock.calls.map(([p]) => (typeof p === 'string' ? p : ''));
    expect(opened.filter((p) => path.dirname(p) === tmp)).toEqual([]);
    expect(opened.some((p) => path.dirname(p) === target)).toBe(true);
    // The folders created for the check are gone again.
    expect(fs.readdirSync(tmp)).toEqual(before);
    expect((await get()).stored).toBe(target);
  });

  it('logs a probe file it could not remove from an existing work folder', async () => {
    const target = path.join(tmp, 'arbeit');
    fs.mkdirSync(target);
    vi.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'EBUSY' }),
    );
    const warn = vi.spyOn(app.log, 'warn');
    expect((await put(target)).statusCode).toBe(204);
    expect(JSON.stringify(warn.mock.calls)).toContain('EBUSY');
  });

  it('the generic PUT /api/settings refuses the key', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { backup_staging_dir: path.join(tmp, 'x') },
    });
    expect(res.statusCode).toBe(400);
    expect((await get()).stored).toBeNull();
  });
});
