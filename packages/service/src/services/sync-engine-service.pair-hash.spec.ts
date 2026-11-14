// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService: integrity checking hashes only the pairs
// that matter (review 2026-11-12 #134)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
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

describe('SyncEngineService — verifyIntegrity (#134)', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
    src = mkdtempSync(join(tmpdir(), 'sv-ph-src-'));
    dst = mkdtempSync(join(tmpdir(), 'sv-ph-dst-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(src, { recursive: true, force: true });
    rmSync(dst, { recursive: true, force: true });
  });

  it('does not hash during the scan and still catches a same-size, same-mtime edit', async () => {
    writeFileSync(join(src, 'a.txt'), 'new!');
    writeFileSync(join(dst, 'a.txt'), 'old!');
    writeFileSync(join(src, 'b.txt'), 'only in source');
    for (const p of [join(src, 'a.txt'), join(dst, 'a.txt')])
      utimesSync(p, 1_700_000_000, 1_700_000_000);
    const seen: Array<ScanOptions | undefined> = [];
    const realScan = FileScanner.prototype.scan;
    vi.spyOn(FileScanner.prototype, 'scan').mockImplementation(function (
      this: FileScanner,
      root: string,
      options?: ScanOptions,
    ) {
      seen.push(options);
      return realScan.call(this, root, options);
    });
    const job = repos.jobs.create({
      name: 'Integrity',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: {
        conflictStrategy: 'newer-wins' as never,
        deleteOrphans: false,
        verifyIntegrity: true,
      },
      enabled: true,
    });
    const done = new Promise<RunStatus>((resolve) => {
      syncEngine.on('job:finished', (e) => {
        if (e.jobId === job.id) resolve(e.status);
      });
    });
    syncEngine.runJob(job.id);
    expect(await done).toBe(RunStatus.Success);
    expect(seen).toHaveLength(2);
    expect(seen.every((o) => !o?.computeHash)).toBe(true);
    expect(readFileSync(join(dst, 'a.txt'), 'utf-8')).toBe('new!');
    expect(readFileSync(join(dst, 'b.txt'), 'utf-8')).toBe('only in source');
  });

  // Review 2026-11-12 #104 (rest): after the autumn DST change a FAT32
  // destination reads every file one hour newer. A two-way newer-wins job
  // then copied every same-size file back over its source, with an undo
  // entry each — the bytes were the same. The hour alone never decides:
  // that pair's content does.
  describe('DST shift on a two-way newer-wins job (#104)', () => {
    const T = 1_700_000_000;

    function twoWayJob(): string {
      return repos.jobs.create({
        name: 'Zweiweg',
        description: '',
        type: 'sync-two' as never,
        source: { type: 'local', path: src },
        destination: { type: 'local', path: dst },
        triggers: [],
        filters: {},
        options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
        enabled: true,
      }).id;
    }

    async function run(jobId: string): Promise<RunStatus> {
      const done = new Promise<RunStatus>((resolve) => {
        syncEngine.on('job:finished', (e) => {
          if (e.jobId === jobId) resolve(e.status);
        });
      });
      syncEngine.runJob(jobId);
      return done;
    }

    it('leaves a pair exactly one hour apart alone when the bytes are equal', async () => {
      writeFileSync(join(src, 'a.txt'), 'same');
      writeFileSync(join(dst, 'a.txt'), 'same');
      utimesSync(join(src, 'a.txt'), T, T);
      utimesSync(join(dst, 'a.txt'), T + 3600, T + 3600);
      const id = twoWayJob();
      expect(await run(id)).toBe(RunStatus.Success);
      expect(repos.undo.count()).toBe(0);
      expect(statSync(join(src, 'a.txt')).mtimeMs).toBe(T * 1000);
    });

    it('still copies the newer side back when the bytes differ', async () => {
      writeFileSync(join(src, 'a.txt'), 'old!');
      writeFileSync(join(dst, 'a.txt'), 'new!');
      utimesSync(join(src, 'a.txt'), T, T);
      utimesSync(join(dst, 'a.txt'), T + 3600, T + 3600);
      const id = twoWayJob();
      expect(await run(id)).toBe(RunStatus.Success);
      expect(readFileSync(join(src, 'a.txt'), 'utf-8')).toBe('new!');
    });
  });
});
