// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService: run control and the event contract
// (review 2026-11-12 #97, #48, #96, #85, #108, #47, #83, #9)
// ---------------------------------------------------------------------------
// What Stop, Pause and an automatic trigger do to a run that is under way,
// and what the events of a run tell a listener.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus } from '@syncvault/core';
import type { RootProber } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import type { SyncEngineService } from './sync-engine-service.js';
import type { Repositories } from '../server.js';

// A stand-in for the Winston file logger (see sync-engine-service.spec.ts).
const fileLoggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    getFileLogger: () => fileLoggerMock as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

/**
 * A drive probe that answers "everything reachable" only once it is released.
 * `executeRun` awaits the probe before it touches any file, so this holds a
 * run open at a known point without any timing.
 */
function gatedProber(): { prober: RootProber; release: () => void; calls: () => number } {
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let calls = 0;
  return {
    prober: async () => {
      calls++;
      await gate;
      return { unreachable: [], isReachable: () => true };
    },
    release: () => open(),
    calls: () => calls,
  };
}

describe('SyncEngineService — run control', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    fileLoggerMock.info.mockClear();
    fileLoggerMock.warn.mockClear();
    fileLoggerMock.error.mockClear();
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
    src = mkdtempSync(join(tmpdir(), 'sv-rc-src-'));
    dst = mkdtempSync(join(tmpdir(), 'sv-rc-dst-'));
  });

  afterEach(async () => {
    await app.close();
    rmSync(src, { recursive: true, force: true });
    rmSync(dst, { recursive: true, force: true });
  });

  function localJob(
    overrides: { type?: string; deleteOrphans?: boolean; verifyIntegrity?: boolean } = {},
  ): ReturnType<Repositories['jobs']['create']> {
    return repos.jobs.create({
      name: 'Run Control Job',
      description: '',
      type: (overrides.type ?? 'backup') as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: {
        conflictStrategy: 'newer-wins' as never,
        deleteOrphans: overrides.deleteOrphans ?? false,
        ...(overrides.verifyIntegrity === undefined
          ? {}
          : { verifyIntegrity: overrides.verifyIntegrity }),
      },
      enabled: true,
    });
  }

  function settle(jobId: string): Promise<{ type: 'finished' | 'error'; status?: string }> {
    return new Promise((resolve) => {
      const onFinished = (e: { jobId: string; status: RunStatus }): void => {
        if (e.jobId !== jobId) return;
        cleanup();
        resolve({ type: 'finished', status: e.status });
      };
      const onError = (e: { jobId: string }): void => {
        if (e.jobId !== jobId) return;
        cleanup();
        resolve({ type: 'error' });
      };
      const cleanup = (): void => {
        syncEngine.off('job:finished', onFinished);
        syncEngine.off('job:error', onError);
      };
      syncEngine.on('job:finished', onFinished);
      syncEngine.on('job:error', onError);
    });
  }

  const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  // ── #97: a stale run must not unregister the restarted one ──────────────
  //
  // The job twin of the workflow test "does not let a shut-down run
  // deregister the restarted one". `stop()` clears the map while the old
  // run is still on its way out; a restart registers the same job id again,
  // and the old run then removed THAT entry by key.
  describe('a stopped run and its restarted successor (#97)', () => {
    it('does not let a shut-down job run deregister the restarted one', async () => {
      writeFileSync(join(src, 'a.txt'), 'a');
      const job = localJob();
      const first = gatedProber();
      syncEngine.useRootProber(first.prober);

      const firstRun = syncEngine.runJob(job.id);
      await vi.waitFor(() => expect(first.calls()).toBe(1));

      syncEngine.stop();
      syncEngine.start();
      const second = gatedProber();
      syncEngine.useRootProber(second.prober);
      const secondRun = syncEngine.runJob(job.id);
      expect(secondRun).not.toBe('');
      expect(secondRun).not.toBe(firstRun);
      await vi.waitFor(() => expect(second.calls()).toBe(1));

      // The first run now notices its abort and leaves.
      first.release();
      await tick(20);

      expect(syncEngine.getRunningJobs()).toEqual([job.id]);
      // Dedup is intact: a further start is a duplicate, not a third run.
      expect(syncEngine.runJob(job.id)).toBe('');
      // ...and Stop still reaches the run.
      expect(() => syncEngine.cancelJob(job.id)).not.toThrow();

      second.release();
      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
      expect(repos.runs.findById(secondRun)?.status).toBe(RunStatus.Cancelled);
      expect(existsSync(join(dst, 'a.txt'))).toBe(false);
      expect(readdirSync(dst)).toEqual([]);
    });
  });
});
