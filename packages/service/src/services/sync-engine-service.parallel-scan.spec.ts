// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService: source and destination are scanned at the
// same time (review 2026-11-12 #31)
// ---------------------------------------------------------------------------
// The two scans are independent reads, usually on different devices (local
// SSD → NAS). Walking one after the other cost t(source) + t(destination).
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { FileScanner, RunStatus } from '@syncvault/core';
import type { ScanOptions } from '@syncvault/core';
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

interface PendingScan {
  root: string;
  signal: AbortSignal | undefined;
  resolve: () => void;
  reject: (err: unknown) => void;
}

describe('SyncEngineService — parallel scans (#31)', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;
  let src: string;
  let dst: string;
  let pending: PendingScan[];

  beforeEach(async () => {
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
    src = mkdtempSync(join(tmpdir(), 'sv-ps-src-'));
    dst = mkdtempSync(join(tmpdir(), 'sv-ps-dst-'));
    writeFileSync(join(src, 'a.txt'), 'Praxisdaten');
    pending = [];
    const realScan = FileScanner.prototype.scan;
    vi.spyOn(FileScanner.prototype, 'scan').mockImplementation(function (
      this: FileScanner,
      root: string,
      options?: ScanOptions,
    ) {
      // Each scan is held until the test releases it; then the real scan runs.
      return new Promise((resolve, reject) => {
        pending.push({
          root,
          signal: options?.signal,
          resolve: () => resolve(realScan.call(this, root, options)),
          reject,
        });
      });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(src, { recursive: true, force: true });
    rmSync(dst, { recursive: true, force: true });
  });

  function job(destination = dst): ReturnType<Repositories['jobs']['create']> {
    return repos.jobs.create({
      name: 'Parallel',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: destination },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    });
  }

  function settle(jobId: string): Promise<{ status?: RunStatus; error?: string }> {
    return new Promise((resolve) => {
      syncEngine.on('job:finished', (e) => {
        if (e.jobId === jobId) resolve({ status: e.status });
      });
      syncEngine.on('job:error', (e) => {
        if (e.jobId === jobId) resolve({ error: e.error });
      });
    });
  }

  it('starts both scans before either has finished, then copies', async () => {
    const j = job();
    const done = settle(j.id);
    syncEngine.runJob(j.id);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    for (const p of pending) p.resolve();
    expect(await done).toEqual({ status: RunStatus.Success });
    expect(readFileSync(join(dst, 'a.txt'), 'utf-8')).toBe('Praxisdaten');
  });

  it('a failing source scan stops the destination scan; the source error is reported', async () => {
    const j = job();
    const done = settle(j.id);
    syncEngine.runJob(j.id);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const srcScan = pending.find((p) => p.root.startsWith(src))!;
    const dstScan = pending.find((p) => p.root.startsWith(dst))!;
    srcScan.reject(new Error(`Root path does not exist: ${src}`));
    await vi.waitFor(() => expect(dstScan.signal?.aborted).toBe(true));
    dstScan.reject(dstScan.signal?.reason);
    const outcome = await done;
    expect(outcome.error ?? '').toMatch(/Root path does not exist/);
    expect(existsSync(join(dst, 'a.txt'))).toBe(false);
  });

  it('a failing destination scan is reported, not the abort it caused', async () => {
    const j = job();
    const done = settle(j.id);
    syncEngine.runJob(j.id);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    const srcScan = pending.find((p) => p.root.startsWith(src))!;
    const dstScan = pending.find((p) => p.root.startsWith(dst))!;
    dstScan.reject(new Error('EIO: destination went away'));
    await vi.waitFor(() => expect(srcScan.signal?.aborted).toBe(true));
    srcScan.reject(srcScan.signal?.reason);
    expect((await done).error ?? '').toMatch(/EIO: destination went away/);
  });

  it('a cancel during the scans aborts both and copies nothing', async () => {
    const j = job();
    syncEngine.runJob(j.id);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    syncEngine.cancelJob(j.id);
    for (const p of pending) {
      expect(p.signal?.aborted).toBe(true);
      p.reject(p.signal?.reason);
    }
    await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
    expect(existsSync(join(dst, 'a.txt'))).toBe(false);
  });

  it('scans only the source when the destination does not exist yet', async () => {
    const fresh = join(dst, 'new');
    const j = job(fresh);
    const done = settle(j.id);
    syncEngine.runJob(j.id);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!.resolve();
    expect(await done).toEqual({ status: RunStatus.Success });
    expect(readFileSync(join(fresh, 'a.txt'), 'utf-8')).toBe('Praxisdaten');
  });
});
