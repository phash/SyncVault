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
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import { TEMP_SWEEP_MAX_ATTEMPTS } from './sync-engine-service.js';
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

// Fix-up of run 3: a legacy run whose executor could not remove a temp.
// The real executor only reports it on a lock; this one says so up front.
const leftBehind = vi.hoisted(() => ({ on: false }));
// Round 4, U8: who asks the realpath-based containment check, and about what.
const withinCalls = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock('@syncvault/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@syncvault/core')>();
  class ReportingExecutor extends actual.SyncExecutor {
    override execute(...args: Parameters<InstanceType<typeof actual.SyncExecutor>['execute']>) {
      if (leftBehind.on) this.emit('temp-left-behind', { path: 'locked.svtmp-x' });
      return super.execute(...args);
    }
  }
  return {
    ...actual,
    SyncExecutor: ReportingExecutor,
    isPathWithinRoot: (child: string, root: string): boolean => {
      withinCalls.push([child, root]);
      return actual.isPathWithinRoot(child, root);
    },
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
    leftBehind.on = false;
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

  // Round 4, U8: the nesting of the canonical roots was decided with the
  // realpath-based isPathWithinRoot — a synchronous realpath per pair on the
  // event loop, after the asynchronous probe had already resolved them.
  // The results are canonical: compared lexically, no I/O.
  it('folds a nested root into its parent without a realpath (U8)', async () => {
    const a = folders('a');
    const inner = join(a.dst, 'inner');
    mkdirSync(inner);
    const idA = job('A', 'sync-one', a);
    const idB = job('B', 'sync-one', { src: a.src, dst: inner });
    repos.settings.set('temp_sweep_full_done', '1');
    interrupted(idA);
    interrupted(idB);
    const outer = stale(a.dst);
    const nested = stale(inner);
    withinCalls.length = 0;
    syncEngine.start();
    await vi.waitFor(() => {
      expect(existsSync(outer)).toBe(false);
      expect(existsSync(nested)).toBe(false);
    });
    await vi.waitFor(() => expect(pending()).toEqual([]));
    const real = (p: string): string => realpathSync.native(p);
    expect(
      withinCalls.filter(
        ([c, r]) =>
          [real(a.dst), real(inner)].includes(c) && [real(a.dst), real(inner)].includes(r),
      ),
    ).toEqual([]);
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

  // Review 2026-11-12 #29: an unlistable folder in the destination (a drive
  // root's `System Volume Information`) kept the job queued forever — a full
  // walk of that destination at every start.
  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'a folder it cannot list does not keep the job queued',
    async () => {
      const a = folders('a');
      const idA = job('A', 'sync-one', a);
      repos.settings.set('temp_sweep_full_done', '1');
      interrupted(idA);
      const left = stale(a.dst);
      const locked = join(a.dst, 'System Volume Information');
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      try {
        syncEngine.start();
        await vi.waitFor(() => expect(existsSync(left)).toBe(false));
        await vi.waitFor(() => expect(pending()).toEqual([]));
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  // A staging file that cannot be removed (its folder is read-only): the
  // job would stay queued forever.
  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'drops a job that stays queued start after start, with a note',
    async () => {
      const a = folders('a');
      const idA = job('A', 'sync-one', a);
      repos.settings.set('temp_sweep_full_done', '1');
      repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([idA]));
      const sub = join(a.dst, 'sub');
      mkdirSync(sub);
      stale(sub);
      chmodSync(sub, 0o555);
      const attempts = (): unknown =>
        (JSON.parse(repos.settings.get('temp_sweep_attempts') ?? '{}') as Record<string, unknown>)[
          idA
        ];
      try {
        for (let start = 1; start < TEMP_SWEEP_MAX_ATTEMPTS; start++) {
          syncEngine.start();
          await vi.waitFor(() => expect(attempts()).toBe(start));
          expect(pending()).toEqual([idA]);
          syncEngine.stop();
        }
        syncEngine.start();
        await vi.waitFor(() => expect(pending()).toEqual([]));
        expect(attempts()).toBeUndefined();
        expect(pending()).toEqual([]);
      } finally {
        chmodSync(sub, 0o755);
      }
    },
  );

  // Review of fix run 4: a staging file too young to remove (a crash
  // mid-copy, restarted within the hour) finishes by itself once it is old
  // enough. Counting those starts gave the job up during a crash loop and
  // left the file in the destination for good.
  it('a staging file too young to remove keeps the job queued without counting a start', async () => {
    const a = folders('a');
    const idA = job('A', 'sync-one', a);
    repos.settings.set('temp_sweep_full_done', '1');
    repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([idA]));
    writeFileSync(join(a.dst, `big.iso.svtmp-${DEAD_RUN}`), 'cut off');
    const attempts = (): unknown =>
      (JSON.parse(repos.settings.get('temp_sweep_attempts') ?? '{}') as Record<string, unknown>)[
        idA
      ];
    const sweep = vi.spyOn(
      syncEngine as unknown as { sweepStaleTempFiles(): Promise<void> },
      'sweepStaleTempFiles',
    );
    for (let start = 1; start <= TEMP_SWEEP_MAX_ATTEMPTS + 1; start++) {
      syncEngine.start();
      await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(start));
      await sweep.mock.results.at(-1)?.value;
      syncEngine.stop();
    }
    expect(attempts()).toBeUndefined();
    expect(pending()).toEqual([idA]);
  });

  // ── fix-up of run 3 ──────────────────────────────────────────────────────

  function copyWorkflow(name: string): { id: string; src: string; copyDst: string; dst: string } {
    const src = join(base, `${name}-wsrc`);
    const copyDst = join(base, `${name}-wcopy`);
    const dst = join(base, `${name}-wdst`);
    for (const d of [src, copyDst, dst]) mkdirSync(d);
    writeFileSync(join(src, 'a.txt'), 'a');
    const wf = repos.workflows.create({
      name,
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'copy-1',
          type: 'copy',
          config: { destPath: copyDst },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-1',
          type: 'destination',
          config: { path: dst },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
        { id: 'e2', from: 'copy-1', to: 'dest-1', condition: 'always' },
      ],
      triggers: [],
      enabled: false,
    });
    return { id: wf.id, src, copyDst, dst };
  }

  it('sweeps the copy and destination folders of an interrupted workflow, not its source', async () => {
    const w = copyWorkflow('w');
    repos.settings.set('temp_sweep_full_done', '1');
    repos.settings.set('temp_sweep_workflows_full_done', '1');
    repos.runs.create({ workflowId: w.id });
    const inCopy = stale(w.copyDst);
    const inDest = stale(w.dst);
    const inSrc = stale(w.src);

    syncEngine.start();
    await vi.waitFor(() => {
      expect(existsSync(inCopy)).toBe(false);
      expect(existsSync(inDest)).toBe(false);
    });
    await vi.waitFor(() => expect(pending()).toEqual([]));
    expect(existsSync(inSrc)).toBe(true);
  });

  it('queues every workflow once on the first start that knows about them', async () => {
    const w = copyWorkflow('w');
    repos.settings.set('temp_sweep_full_done', '1');
    const inDest = stale(w.dst);
    syncEngine.start();
    await vi.waitFor(() => expect(existsSync(inDest)).toBe(false));
    expect(repos.settings.get('temp_sweep_workflows_full_done')).toBe('1');
  });

  it('a workflow folder outside the allowlist is never swept', async () => {
    const w = copyWorkflow('w');
    repos.settings.set('temp_sweep_full_done', '1');
    repos.settings.set('temp_sweep_workflows_full_done', '1');
    repos.settings.set('file_path_allowed_roots', JSON.stringify([w.src]));
    repos.runs.create({ workflowId: w.id });
    const inDest = stale(w.dst);
    syncEngine.start();
    await vi.waitFor(() => expect(pending()).toEqual([]));
    expect(existsSync(inDest)).toBe(true);
  });

  it('a legacy run that ended normally but left a temp queues its job', async () => {
    const a = folders('a');
    writeFileSync(join(a.src, 'f.txt'), 'f');
    const idA = job('A', 'sync-one', a);
    repos.settings.set('temp_sweep_full_done', '1');
    repos.settings.set('temp_sweep_workflows_full_done', '1');
    leftBehind.on = true;
    const done = new Promise<void>((resolve) => {
      syncEngine.once('job:finished', () => resolve());
    });
    syncEngine.runJob(idA);
    await done;
    expect(pending()).toEqual([idA]);
  });

  it('a workflow copy that left a temp queues the workflow', async () => {
    const w = copyWorkflow('w');
    repos.settings.set('temp_sweep_full_done', '1');
    repos.settings.set('temp_sweep_workflows_full_done', '1');
    const isTemp = (p: unknown): boolean =>
      typeof p === 'string' && basename(p).includes('.svtmp-');
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation((async (p: string, ...rest: unknown[]) => {
      if (isTemp(p)) throw Object.assign(new Error('EIO: flush failed'), { code: 'EIO' });
      return realOpen(p, ...(rest as [number]));
    }) as typeof fsp.open);
    const realRm = fsp.rm.bind(fsp);
    vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (isTemp(p)) throw Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' });
      return realRm(p, o);
    });
    const finished = new Promise<void>((resolve) => {
      syncEngine.once('workflow:finished', () => resolve());
    });
    await syncEngine.runWorkflow(w.id);
    await finished;
    expect(pending()).toEqual([`workflow:${w.id}`]);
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
