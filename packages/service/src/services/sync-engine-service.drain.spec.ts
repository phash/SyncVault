// ---------------------------------------------------------------------------
// Review 2026-11-12 #18 — the database closes only after the runs let go
// ---------------------------------------------------------------------------
// `stop()` aborts the running jobs, but a file already in flight still lands:
// its move into the undo trash finishes and the executor announces it. The
// onClose hook used to close the database right after `stop()`, so that
// announcement found a closed DB — the previous version sat in the trash
// with no undo row, never shown on the Undo page and never swept. Nothing
// was logged.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { SyncExecutor } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import type { Repositories } from '../server.js';

const fileLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    getFileLogger: () => fileLog as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

describe('SyncEngineService — shutdown drain (#18)', () => {
  let app: FastifyInstance;
  let repos: Repositories;
  let root: string;
  let src: string;
  let dst: string;
  let undoDir: string;
  let release: (() => void) | undefined;
  let closed = false;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'sv-drain-'));
    src = join(root, 'src');
    dst = join(root, 'dst');
    undoDir = join(root, 'undo');
    mkdirSync(src);
    mkdirSync(dst);
    writeFileSync(join(src, 'a.txt'), 'new version');
    writeFileSync(join(dst, 'a.txt'), 'old');
    utimesSync(join(dst, 'a.txt'), new Date(2000, 0, 1), new Date(2000, 0, 1));
    app = await createTestServer({ undoDir });
    repos = app.repos;
    closed = false;
    release = undefined;
    fileLog.error.mockClear();
  });

  afterEach(async () => {
    release?.();
    vi.restoreAllMocks();
    if (!closed) await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  function job(): ReturnType<Repositories['jobs']['create']> {
    return repos.jobs.create({
      name: 'Drain',
      description: '',
      type: 'sync-one' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    });
  }

  /**
   * The executor is held; when released, the file it was moving lands in the
   * trash (the announcement), then the real executor runs on — aborted.
   */
  function holdExecutor(): { started: Promise<void> } {
    const realExecute = SyncExecutor.prototype.execute;
    let started!: () => void;
    const startedP = new Promise<void>((r) => (started = r));
    vi.spyOn(SyncExecutor.prototype, 'execute').mockImplementation(function (
      this: SyncExecutor,
      ...args: Parameters<SyncExecutor['execute']>
    ) {
      started();
      const runId = args[3];
      return new Promise((resolve) => {
        release = (): void => {
          release = undefined;
          this.emit('undo-backup-moved', {
            runId,
            originalPath: join(dst, 'a.txt'),
            backupPath: join(undoDir, runId, 'a.txt'),
            action: 'overwrite',
            size: 3,
          });
          resolve(realExecute.apply(this, args));
        };
      });
    });
    return { started: startedP };
  }

  it('writes the undo row of a file that lands while the server closes', async () => {
    const { started } = holdExecutor();
    const outcomes: string[] = [];
    const realCreate = repos.undo.create.bind(repos.undo);
    vi.spyOn(repos.undo, 'create').mockImplementation((input) => {
      try {
        const row = realCreate(input);
        outcomes.push('written');
        return row;
      } catch (err) {
        outcomes.push('failed');
        throw err;
      }
    });

    app.syncEngine.runJob(job().id);
    await started;
    const closing = app.close();
    closed = true;
    await new Promise((r) => setTimeout(r, 100));
    release?.();
    await closing;

    expect(outcomes).toEqual(['written']);
  });

  it('drain() gives up at its deadline when a run never lets go', async () => {
    const { started } = holdExecutor();
    app.syncEngine.runJob(job().id);
    await started;

    app.syncEngine.stop();
    const t0 = Date.now();
    await expect(app.syncEngine.drain(100)).resolves.toBe(false);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('drain() is true at once when nothing runs', async () => {
    app.syncEngine.stop();
    await expect(app.syncEngine.drain(5_000)).resolves.toBe(true);
  });

  it('logs an undo row it could not write after the stop, naming the backup', async () => {
    const { started } = holdExecutor();
    vi.spyOn(repos.undo, 'create').mockImplementation(() => {
      throw new Error('The database connection is not open');
    });
    app.syncEngine.runJob(job().id);
    await started;

    app.syncEngine.stop();
    release?.();
    await app.syncEngine.drain(5_000);

    const logged = fileLog.error.mock.calls.find(([msg]) => /undo row/i.test(String(msg)));
    expect(logged, 'no error-level line for the lost undo row').toBeDefined();
    expect(JSON.stringify(logged?.[1])).toContain('a.txt');
  });
});
