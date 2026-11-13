// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService: the start-up temp-file sweep walks only the
// folders of jobs whose run was cut short (review 2026-11-12 #13)
// ---------------------------------------------------------------------------
// Staging files (`<name>.svtmp-<run id>`) can only be left behind by a run
// that did not finish. Walking up to 200 000 entries of EVERY job's source
// AND destination at EVERY start — NAS included — competed with the first
// sync for the same trees, for debris that almost never exists.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import type { SyncEngineService } from './sync-engine-service.js';
import type { Repositories } from '../server.js';

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    ...actual,
    getFileLogger: () => quiet as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

const DEAD_RUN = '00000000-0000-4000-8000-00000000dead';

describe('SyncEngineService — scoped temp-file sweep (#13)', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;
  let base: string;

  beforeEach(async () => {
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
    base = mkdtempSync(join(tmpdir(), 'sv-sweep-'));
  });

  afterEach(async () => {
    syncEngine.stop();
    vi.restoreAllMocks();
    await app.close();
    rmSync(base, { recursive: true, force: true });
  });

  function folders(name: string): { src: string; dst: string } {
    const src = join(base, `${name}-src`);
    const dst = join(base, `${name}-dst`);
    mkdirSync(src);
    mkdirSync(dst);
    return { src, dst };
  }

  function job(
    name: string,
    type: 'sync-one' | 'sync-two',
    f: { src: string; dst: string },
  ): string {
    return repos.jobs.create({
      name,
      description: '',
      type: type as never,
      source: { type: 'local', path: f.src },
      destination: { type: 'local', path: f.dst },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: false,
    }).id;
  }

  function stale(dir: string): string {
    const p = join(dir, `photo.jpg.svtmp-${DEAD_RUN}`);
    writeFileSync(p, 'half-written');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(p, twoHoursAgo, twoHoursAgo);
    return p;
  }

  function interrupted(jobId: string): void {
    repos.runs.create({ jobId }); // stays 'running' — what a crash leaves
  }

  const pending = (): unknown => JSON.parse(repos.settings.get('temp_sweep_pending_jobs') ?? '[]');
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 150));

  it('walks nothing after a clean shutdown', async () => {
    const a = folders('a');
    job('A', 'sync-one', a);
    repos.settings.set('temp_sweep_full_done', '1');
    const left = stale(a.dst);
    syncEngine.start();
    await settle();
    expect(existsSync(left)).toBe(true);
  });

  it('sweeps only the destination of an interrupted one-way job', async () => {
    const a = folders('a');
    const b = folders('b');
    const idA = job('A', 'sync-one', a);
    job('B', 'sync-two', b);
    repos.settings.set('temp_sweep_full_done', '1');
    interrupted(idA);
    const aDst = stale(a.dst);
    const aSrc = stale(a.src);
    const bDst = stale(b.dst);

    syncEngine.start();
    await vi.waitFor(() => expect(existsSync(aDst)).toBe(false));
    await vi.waitFor(() => expect(pending()).toEqual([]));
    expect(existsSync(aSrc)).toBe(true);
    expect(existsSync(bDst)).toBe(true);
    expect(repos.runs.findByJobId(idA, { limit: 5, offset: 0 })[0]?.status).toBe(RunStatus.Error);
  });

  it('sweeps source and destination of an interrupted two-way job', async () => {
    const b = folders('b');
    const idB = job('B', 'sync-two', b);
    repos.settings.set('temp_sweep_full_done', '1');
    interrupted(idB);
    const bSrc = stale(b.src);
    const bDst = stale(b.dst);
    syncEngine.start();
    await vi.waitFor(() => {
      expect(existsSync(bSrc)).toBe(false);
      expect(existsSync(bDst)).toBe(false);
    });
  });

  it('a job queued before a crash during the sweep is still swept at the next start', async () => {
    const a = folders('a');
    const idA = job('A', 'sync-one', a);
    repos.settings.set('temp_sweep_full_done', '1');
    repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([idA]));
    const left = stale(a.dst);
    syncEngine.start();
    await vi.waitFor(() => expect(existsSync(left)).toBe(false));
    await vi.waitFor(() => expect(pending()).toEqual([]));
  });

  it('keeps a job queued while a staging file was too young to remove', async () => {
    const a = folders('a');
    const idA = job('A', 'sync-one', a);
    repos.settings.set('temp_sweep_full_done', '1');
    interrupted(idA);
    // A crash in the middle of a copy: the temp still has a fresh mtime.
    const young = join(a.dst, `big.iso.svtmp-${DEAD_RUN}`);
    writeFileSync(young, 'cut off');
    syncEngine.start();
    await vi.waitFor(() =>
      expect(repos.runs.findByJobId(idA, { limit: 5, offset: 0 })[0]?.status).toBe(RunStatus.Error),
    );
    await settle();
    expect(existsSync(young)).toBe(true);
    expect(pending()).toEqual([idA]);
  });

  it('queues every job once on the first start after the update', async () => {
    const a = folders('a');
    job('A', 'sync-one', a);
    const left = stale(a.dst);
    syncEngine.start();
    await vi.waitFor(() => expect(existsSync(left)).toBe(false));
    expect(repos.settings.get('temp_sweep_full_done')).toBe('1');
  });
});
