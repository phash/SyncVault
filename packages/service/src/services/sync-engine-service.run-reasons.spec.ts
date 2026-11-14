// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService: a plain job run's reason carries a code
// (review 2026-11-12 #58)
// ---------------------------------------------------------------------------
// Fix #53 gave Sicherung runs a reason code beside the English diagnostic
// text, so the history and the job card say it in the user's language. A
// plain sync job's run had none: a German user read "Drive not reachable:
// M:\ (root-unreachable)" and "Source folder is empty — 812 deletion(s) …".
// The English text stays as it is (file log, CSV export); the code is added.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus, SyncExecutor } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import type { Repositories } from '../server.js';

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('SyncEngineService — reason codes of plain job runs (#58)', () => {
  let app: FastifyInstance;
  let repos: Repositories;
  let base: string;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    app = await createTestServer();
    repos = app.repos;
    base = mkdtempSync(join(tmpdir(), 'sv-reasons-'));
    src = join(base, 'src');
    dst = join(base, 'dst');
    mkdirSync(src);
    mkdirSync(dst);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    chmodSync(src, 0o755);
    rmSync(base, { recursive: true, force: true });
  });

  function job(
    source: string,
    destination: string,
    options: { type?: string; deleteOrphans?: boolean } = {},
  ): string {
    return repos.jobs.create({
      name: 'Reasons',
      description: '',
      type: (options.type ?? 'backup') as never,
      source: { type: 'local', path: source },
      destination: { type: 'local', path: destination },
      triggers: [],
      filters: {},
      options: {
        conflictStrategy: 'newer-wins' as never,
        deleteOrphans: options.deleteOrphans ?? false,
      },
      enabled: true,
    }).id;
  }

  /** Runs the job and resolves once its row is final. */
  async function run(jobId: string): Promise<string> {
    const settled = new Promise<void>((resolve) => {
      app.syncEngine.on('job:finished', (e) => {
        if (e.jobId === jobId) resolve();
      });
      app.syncEngine.on('job:error', (e) => {
        if (e.jobId === jobId) resolve();
      });
    });
    const runId = app.syncEngine.runJob(jobId);
    await settled;
    return runId;
  }

  it('an empty source with withheld deletions: RUN_WITHHELD_DELETES, text unchanged', async () => {
    writeFileSync(join(dst, 'a.txt'), 'kept');
    writeFileSync(join(dst, 'b.txt'), 'kept');
    const runId = await run(job(src, dst, { type: 'sync-one', deleteOrphans: true }));

    const row = repos.runs.findById(runId);
    expect(row?.status).toBe(RunStatus.Warning);
    expect(row?.errorCode).toBe('RUN_WITHHELD_DELETES');
    expect(row?.errorMessage).toBe(
      'Source folder is empty — 2 deletion(s) on the destination were withheld',
    );
    const logs = repos.logs.findByRunId(runId, { limit: 200, offset: 0 });
    const withheld = logs.find((l) => l.message.startsWith('Source folder is empty'));
    expect(withheld?.code).toBe('RUN_WITHHELD_DELETES');
  });

  it('a drive that does not answer: root-unreachable', async () => {
    app.syncEngine.useRootProber(async () => ({
      unreachable: ['/'],
      isReachable: () => false,
    }));
    const runId = await run(job(src, dst));

    const row = repos.runs.findById(runId);
    expect(row?.status).toBe(RunStatus.Error);
    expect(row?.errorCode).toBe('root-unreachable');
    expect(row?.errorMessage).toBe('Drive not reachable: / (root-unreachable)');
  });

  it('source inside the destination: nested-sync-roots', async () => {
    const inner = join(dst, 'inner');
    mkdirSync(inner);
    const runId = await run(job(inner, dst));

    const row = repos.runs.findById(runId);
    expect(row?.status).toBe(RunStatus.Error);
    expect(row?.errorCode).toBe('nested-sync-roots');
  });

  it.skipIf(isRoot || process.platform === 'win32')(
    'one unreadable file among several: RUN_FILE_ERRORS',
    async () => {
      writeFileSync(join(src, 'a.txt'), 'a');
      writeFileSync(join(src, 'b.txt'), 'b');
      writeFileSync(join(src, 'locked.txt'), 'x');
      chmodSync(join(src, 'locked.txt'), 0o000);
      const runId = await run(job(src, dst));

      const row = repos.runs.findById(runId);
      expect(row?.status).toBe(RunStatus.Warning);
      expect(row?.errorCode).toBe('RUN_FILE_ERRORS');
      expect(row?.errorMessage).toBe('1 file(s) had errors');
    },
  );

  it.skipIf(isRoot || process.platform === 'win32')(
    'every file failed: RUN_NOTHING_DONE',
    async () => {
      writeFileSync(join(src, 'locked.txt'), 'x');
      chmodSync(join(src, 'locked.txt'), 0o000);
      const runId = await run(job(src, dst));

      const row = repos.runs.findById(runId);
      expect(row?.status).toBe(RunStatus.Error);
      expect(row?.errorCode).toBe('RUN_NOTHING_DONE');
      expect(row?.errorMessage).toBe('No file could be processed: 1 file(s) had errors');
    },
  );

  // Review 2026-11-12 #172: a destination that refuses modification times
  // (CIFS / FUSE on Linux) makes every later run copy the files again. The
  // copy is right, so the run is not failed — but it says so.
  it('copies whose modification time was refused: RUN_TIMESTAMPS_NOT_KEPT', async () => {
    writeFileSync(join(src, 'a.txt'), 'a');
    writeFileSync(join(src, 'b.txt'), 'b');
    const real = SyncExecutor.prototype.execute;
    vi.spyOn(SyncExecutor.prototype, 'execute').mockImplementation(async function (
      this: SyncExecutor,
      ...args: Parameters<SyncExecutor['execute']>
    ) {
      const result = await real.apply(this, args);
      return { ...result, timestampsNotKept: { count: 2, firstPath: 'a.txt', code: 'EPERM' } };
    });
    const runId = await run(job(src, dst));

    const row = repos.runs.findById(runId);
    expect(row?.status).toBe(RunStatus.Warning);
    expect(row?.errorCode).toBe('RUN_TIMESTAMPS_NOT_KEPT');
    expect(row?.errorMessage).toMatch(/^2 file\(s\) were copied, but the destination did not keep/);
    const logs = repos.logs.findByRunId(runId, { limit: 200, offset: 0 });
    const line = logs.find((l) => l.code === 'RUN_TIMESTAMPS_NOT_KEPT');
    expect(line?.message).toContain('a.txt');
    expect(line?.message).toContain('EPERM');
  });

  it('the engine stopped during a run: RUN_SERVICE_STOPPED', async () => {
    app.syncEngine.useRootProber(() => new Promise(() => undefined));
    const runId = app.syncEngine.runJob(job(src, dst));
    await vi.waitFor(() => expect(app.syncEngine.getRunningJobs()).toHaveLength(1));

    app.syncEngine.stop();

    const row = repos.runs.findById(runId);
    expect(row?.status).toBe(RunStatus.Cancelled);
    expect(row?.errorCode).toBe('RUN_SERVICE_STOPPED');
    expect(row?.errorMessage).toBe('Service stopped');
  });
});
