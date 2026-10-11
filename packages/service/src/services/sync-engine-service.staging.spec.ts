// ---------------------------------------------------------------------------
// SyncVault — Sicherung through the work folder, end to end in the service
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus, stagingWorkDirName, TriggerType } from '@syncvault/core';
import { createServer } from '../server.js';
import { createTestServer } from '../test-helpers.js';
import { BACKUP_STAGING_SETTING } from '../backup-staging-root.js';

describe('Sicherung through the work folder (0.10.4 §C)', () => {
  let app: FastifyInstance;
  let tmp: string;
  let src: string;
  let dest: string;
  let staging: string;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'sv-svc-staging-'));
    src = path.join(tmp, 'src');
    dest = path.join(tmp, 'dest');
    staging = path.join(tmp, 'arbeitsordner');
    mkdirSync(path.join(src, 'sub'), { recursive: true });
    mkdirSync(dest);
    writeFileSync(path.join(src, 'sub', 'a.txt'), 'Praxisdaten A');
    writeFileSync(path.join(src, 'b.txt'), 'Praxisdaten B');
    app = await createTestServer();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function sicherung(): string {
    return app.repos.workflows.create({
      name: 'Praxis-Sicherung',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: {
            destDir: dest,
            nameTemplate: 'praxis_%YYYY%MM%DD',
            packed: true,
            format: 'zip',
          },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
      triggers: [{ type: TriggerType.Manual }],
      enabled: true,
    }).id;
  }

  async function runToEnd(id: string): Promise<void> {
    const finished = new Promise<void>((resolve) => {
      app.syncEngine.once('workflow:finished', () => resolve());
    });
    await app.syncEngine.runWorkflow(id);
    await finished;
  }

  it('builds in the configured work folder and records the hash of the file on disk', async () => {
    app.repos.settings.set(BACKUP_STAGING_SETTING, staging);
    const id = sicherung();

    await runToEnd(id);

    const rows = app.repos.backupArtifacts.listByWorkflow(id);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(existsSync(row?.path ?? '')).toBe(true);
    const onDisk = createHash('sha256')
      .update(readFileSync(row?.path ?? ''))
      .digest('hex');
    expect(row?.sha256).toBe(onDisk);
    // The configured folder was really used (created on demand); only
    // SyncVault's own locked folder stays in it, and that is empty again.
    expect(existsSync(staging)).toBe(true);
    expect(readdirSync(staging)).toEqual([stagingWorkDirName()]);
    expect(readdirSync(path.join(staging, stagingWorkDirName()))).toEqual([]);
  });

  // Final review I-6: the retry must reach the run's persisted log, and the
  // run must not be a plain green one.
  it('a mismatch that recovers on the next copy ends the run as Warning, with the retry in its log', async () => {
    app.repos.settings.set(BACKUP_STAGING_SETTING, staging);
    const id = sicherung();
    let corrupted = false;
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const p = String(file);
      if (flags === 'r' && p.includes(`.zip.tmp${path.sep}`) && !corrupted) {
        corrupted = true;
        const bytes = await fsp.readFile(p);
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        await fsp.writeFile(p, bytes);
      }
      return realOpen(file, flags, mode);
    });

    await runToEnd(id);

    const run = app.repos.runs.findByWorkflowId(id, { limit: 1 })[0];
    expect(run?.status).toBe(RunStatus.Warning);
    const messages = app.repos.logs.findByRunId(run?.id ?? '').map((l) => l.message);
    expect(messages.some((m) => /did not match the archive \(attempt 1 of 3\)/.test(m))).toBe(true);
    expect(app.repos.backupArtifacts.listByWorkflow(id)).toHaveLength(1);
  });

  it('uses the embedded default while nothing is stored', () => {
    expect(app.syncEngine.effectiveStagingRoot()).toBe(
      process.platform === 'win32' ? 'C:\\temp' : '/tmp',
    );
    expect(app.syncEngine.defaultStagingRoot()).toBe(app.syncEngine.effectiveStagingRoot());
  });

  it('uses <data dir>/staging in service mode', async () => {
    const dataDir = path.join(tmp, 'data');
    const previous = process.env['SYNCVAULT_DATA_DIR'];
    process.env['SYNCVAULT_DATA_DIR'] = dataDir;
    const svc = await createServer({
      dbPath: ':memory:',
      mode: 'service',
      logger: false,
      enableAuth: false,
    });
    try {
      await svc.ready();
      expect(svc.syncEngine.effectiveStagingRoot()).toBe(
        path.join(path.resolve(dataDir), 'staging'),
      );
    } finally {
      await svc.close();
      if (previous === undefined) delete process.env['SYNCVAULT_DATA_DIR'];
      else process.env['SYNCVAULT_DATA_DIR'] = previous;
    }
  });

  it('ignores a stored work folder that a Sicherung created later now contains', () => {
    app.repos.settings.set(BACKUP_STAGING_SETTING, path.join(src, 'arbeit'));
    sicherung();
    expect(app.syncEngine.effectiveStagingRoot()).toBe(app.syncEngine.defaultStagingRoot());
  });
});
