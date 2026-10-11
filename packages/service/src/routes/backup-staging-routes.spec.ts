// ---------------------------------------------------------------------------
// SyncVault — Work folder for archives routes (0.10.4 §C.1)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
