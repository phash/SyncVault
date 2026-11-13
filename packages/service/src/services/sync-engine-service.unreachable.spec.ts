// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService: drives and destinations that do not answer
// (review 2026-11-12 #0 and #19)
// ---------------------------------------------------------------------------
// #0: in the desktop app the engine runs in the Electron main process, and
// `resolveSafePath` is synchronous. A job folder on a mapped network drive
// that is asleep froze the whole app for as long as the redirector took to
// give up. The engine now asks the drive on the thread pool first; nothing
// here may reach `realpathSync` for a job folder before that answer is in.
//
// #19: a destination that cannot be reached is not "missing". It ends the
// run as an Error, once — not as a Warning with one error row per file.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { LogLevel, RunStatus, TriggerType, createRootProber } from '@syncvault/core';
import type { RootProber, Trigger } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import { SHUTDOWN_ROOT_PROBE_TIMEOUT_MS } from '../constants.js';
import type { SyncEngineService } from './sync-engine-service.js';
import type { Repositories } from '../server.js';

describe('SyncEngineService — drives and destinations that do not answer', () => {
  let app: FastifyInstance;
  let syncEngine: SyncEngineService;
  let repos: Repositories;
  let base: string;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    app = await createTestServer();
    syncEngine = app.syncEngine;
    repos = app.repos;
    base = mkdtempSync(join(tmpdir(), 'sv-unreachable-'));
    src = join(base, 'src');
    dst = join(base, 'dst');
    mkdirSync(src);
    mkdirSync(dst);
    writeFileSync(join(src, 'a.txt'), 'Praxisdaten');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(base, { recursive: true, force: true });
  });

  function localJob(
    source: string,
    destination: string,
    triggers: Trigger[] = [],
  ): ReturnType<Repositories['jobs']['create']> {
    return repos.jobs.create({
      name: 'Unreachable',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: source },
      destination: { type: 'local', path: destination },
      triggers,
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    });
  }

  type Outcome = { type: 'finished'; status: RunStatus } | { type: 'error'; error: string };

  function settle(jobId: string): Promise<Outcome> {
    return new Promise((resolve) => {
      syncEngine.on('job:finished', (e) => {
        if (e.jobId === jobId) resolve({ type: 'finished', status: e.status });
      });
      syncEngine.on('job:error', (e) => {
        if (e.jobId === jobId) resolve({ type: 'error', error: e.error });
      });
    });
  }

  const tick = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));

  const below = (root: string, p: string): boolean => p === root || p.startsWith(root + sep);

  /** A prober for which everything below `offline` is on a silent drive. */
  function proberWithSilent(offline: string): RootProber {
    const isReachable = (p: string): boolean => !below(offline, p);
    return async (paths) => ({
      unreachable: paths.some((p) => !isReachable(p)) ? [offline] : [],
      isReachable,
    });
  }

  function realpathCalls(spy: { mock: { calls: unknown[][] } }, roots: string[]): string[] {
    return spy.mock.calls
      .map((c) => String(c[0]))
      .filter((p) => roots.some((root) => below(root, p)));
  }

  describe('#0 — nothing synchronous before the drive has answered', () => {
    it('start() with a system-start job does not resolve the job folders synchronously', async () => {
      const job = localJob(src, dst, [{ type: TriggerType.SystemStart }]);
      const done = settle(job.id);
      const spy = vi.spyOn(fs.realpathSync, 'native');

      syncEngine.start();
      // Synchronously after start(): the run has begun, the folders are untouched.
      const touched = realpathCalls(spy, [src, dst]);
      expect(syncEngine.getRunningJobs()).toEqual([job.id]);
      expect(touched).toEqual([]);

      // ...and the run itself still does its work.
      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(existsSync(join(dst, 'a.txt'))).toBe(true);
      syncEngine.stop();
    });

    it('runJob() returns before any job folder is resolved', async () => {
      const job = localJob(src, dst);
      const done = settle(job.id);
      const spy = vi.spyOn(fs.realpathSync, 'native');

      syncEngine.runJob(job.id);
      expect(realpathCalls(spy, [src, dst])).toEqual([]);

      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
    });

    it('ends the run as an Error when the destination drive does not answer', async () => {
      const offline = join(base, 'offline-drive');
      const job = localJob(src, join(offline, 'backup'));
      syncEngine.useRootProber(proberWithSilent(offline));
      const done = settle(job.id);
      const spy = vi.spyOn(fs.realpathSync, 'native');

      const runId = syncEngine.runJob(job.id);
      const outcome = await done;

      expect(outcome.type).toBe('error');
      const run = repos.runs.findById(runId);
      expect(run?.status).toBe(RunStatus.Error);
      expect(run?.errorMessage).toContain('root-unreachable');
      expect(realpathCalls(spy, [offline])).toEqual([]);
      expect(syncEngine.getRunningJobs()).toEqual([]);
      // Logged AND persisted: the run's own log says why.
      const logs = repos.logs.findByRunId(runId);
      expect(
        logs.filter((l) => l.level === LogLevel.Error && l.message.includes('root-unreachable')),
      ).toHaveLength(1);
      expect(existsSync(offline)).toBe(false);
    });

    it('ends the run as an Error when the source drive does not answer', async () => {
      const offline = join(base, 'offline-drive');
      const job = localJob(join(offline, 'praxisdaten'), dst);
      syncEngine.useRootProber(proberWithSilent(offline));
      const done = settle(job.id);

      const runId = syncEngine.runJob(job.id);

      expect((await done).type).toBe('error');
      expect(repos.runs.findById(runId)?.errorMessage).toContain('root-unreachable');
    });

    it('runs although ANOTHER allowed folder sits on a silent drive', async () => {
      // The allowlist is canonicalised entry by entry until one matches; the
      // silent root is listed first on purpose.
      const offline = join(base, 'offline-drive');
      repos.settings.set('file_path_allowed_roots', JSON.stringify([offline, base]));
      syncEngine.useRootProber(proberWithSilent(offline));
      const job = localJob(src, dst);
      const done = settle(job.id);
      const spy = vi.spyOn(fs.realpathSync, 'native');

      syncEngine.runJob(job.id);

      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(existsSync(join(dst, 'a.txt'))).toBe(true);
      expect(realpathCalls(spy, [offline])).toEqual([]);
    });

    it('a silent allowed folder never widens the allowlist', async () => {
      const offline = join(base, 'offline-drive');
      repos.settings.set('file_path_allowed_roots', JSON.stringify([offline]));
      syncEngine.useRootProber(proberWithSilent(offline));
      const job = localJob(src, dst);
      const done = settle(job.id);

      const runId = syncEngine.runJob(job.id);

      expect((await done).type).toBe('error');
      expect(repos.runs.findById(runId)?.errorMessage).toMatch(/not within any allowed root/);
      expect(existsSync(join(dst, 'a.txt'))).toBe(false);
    });

    it('keeps a cancel issued while the drive is being asked', async () => {
      let answer: (() => void) | undefined;
      syncEngine.useRootProber(
        () =>
          new Promise((resolve) => {
            answer = (): void => resolve({ unreachable: [], isReachable: () => true });
          }),
      );
      const job = localJob(src, dst);
      const runId = syncEngine.runJob(job.id);
      await vi.waitFor(() => expect(answer).toBeDefined());

      syncEngine.cancelJob(job.id);
      answer?.();

      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]));
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
      expect(existsSync(join(dst, 'a.txt'))).toBe(false);
    });

    // Review: the probe wait was not raced against the signal — a cancelled
    // run sat in runningJobs for up to the probe timeout (30 s), and a
    // delete of the job answered "still running".
    it('a cancel releases a job that waits for a silent drive at once', async () => {
      syncEngine.useRootProber(() => new Promise(() => undefined));
      const job = localJob(src, dst);
      const runId = syncEngine.runJob(job.id);
      await tick();
      syncEngine.cancelJob(job.id);

      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]), { timeout: 1000 });
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
    });

    it('a cancel releases a Sicherung that waits for a silent drive at once', async () => {
      syncEngine.useRootProber(() => new Promise(() => undefined));
      const workflow = repos.workflows.create({
        name: 'Sicherung',
        description: '',
        steps: [
          { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        ],
        edges: [],
        triggers: [],
        enabled: true,
      });
      await syncEngine.runWorkflow(workflow.id);
      await tick();
      syncEngine.cancelJob(workflow.id);

      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]), { timeout: 1000 });
    });

    // Review 2026-11-12 #186: with a stored work folder for archives, the
    // Sicherung first asks the drives of every job's folders. That wait did
    // not listen to Stop — Start again answered "still stopping" and a delete
    // "still running" for up to the probe timeout.
    describe('a Sicherung waiting on the work-folder probe (#186)', () => {
      function stagedSicherung(): ReturnType<Repositories['workflows']['create']> {
        repos.settings.set('backup_staging_dir', base);
        return repos.workflows.create({
          name: 'Sicherung',
          description: '',
          steps: [
            {
              id: 'source-1',
              type: 'source',
              config: { path: src },
              retryCount: 0,
              retryDelayMs: 0,
            },
          ],
          edges: [],
          triggers: [],
          enabled: true,
        });
      }

      it('a cancel releases it at once and ends it as cancelled', async () => {
        syncEngine.useRootProber(() => new Promise(() => undefined));
        const workflow = stagedSicherung();
        const finished: { cancelled: boolean; status?: RunStatus }[] = [];
        syncEngine.on('workflow:finished', (e) => finished.push(e));
        let settled = false;
        const started = syncEngine.runWorkflow(workflow.id, 'manual').then((id) => {
          settled = true;
          return id;
        });
        await tick();
        syncEngine.cancelJob(workflow.id);

        await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]), { timeout: 500 });
        const runId = await started;
        expect(settled).toBe(true);
        expect(finished).toEqual([
          expect.objectContaining({ cancelled: true, status: RunStatus.Cancelled }),
        ]);
        expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
      });

      it('a delete right after the cancel succeeds', async () => {
        syncEngine.useRootProber(() => new Promise(() => undefined));
        const workflow = stagedSicherung();
        void syncEngine.runWorkflow(workflow.id, 'manual');
        await tick();
        syncEngine.cancelJob(workflow.id);

        expect(await syncEngine.deleteWorkflow(workflow.id, 500)).toBe('deleted');
      });

      it('starts no executor when the engine stopped during the probe', async () => {
        let answer: (() => void) | undefined;
        syncEngine.useRootProber(
          () =>
            new Promise((resolve) => {
              answer = (): void => resolve({ unreachable: [], isReachable: () => true });
            }),
        );
        const workflow = stagedSicherung();
        const steps: unknown[] = [];
        syncEngine.on('step:started', (e) => steps.push(e));
        const started = syncEngine.runWorkflow(workflow.id, 'manual');
        await vi.waitFor(() => expect(answer).toBeDefined());

        syncEngine.stop();
        answer?.();
        const runId = await started;
        await tick(50);

        expect(steps).toEqual([]);
        expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
      });
    });

    // Review 2026-11-12 #87: an allowed folder on a dead NAS that this job
    // does not use held every run for the full probe timeout.
    it('asks about the allowed folders as optional, the job folders as required', async () => {
      const offline = join(base, 'offline-drive');
      mkdirSync(offline);
      repos.settings.set('file_path_allowed_roots', JSON.stringify([offline, base]));
      const asks: { paths: readonly string[]; optional: readonly string[] }[] = [];
      const silent = proberWithSilent(offline);
      syncEngine.useRootProber((paths, request) => {
        asks.push({ paths, optional: request?.optional ?? [] });
        return silent(paths, request);
      });
      const job = localJob(src, dst);
      const done = settle(job.id);

      syncEngine.runJob(job.id);

      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(existsSync(join(dst, 'a.txt'))).toBe(true);
      const ask = asks.find((a) => a.paths.includes(src));
      expect(ask?.paths).not.toContain(offline);
      expect(ask?.optional).toEqual(expect.arrayContaining([offline, base]));
    });

    it('the quit drain is bounded although a shutdown job waits for a silent drive', async () => {
      // Before: the synchronous realpath ran inside runJob, BEFORE the
      // deadline loop, so the budget could not bound it.
      syncEngine.useRootProber(() => new Promise(() => undefined));
      const job = localJob(src, dst, [{ type: TriggerType.SystemShutdown } as never]);

      const startedAt = Date.now();
      await syncEngine.runShutdownJobsWithDeadline(300);

      expect(Date.now() - startedAt).toBeLessThan(2000);
      const runs = repos.runs.findByJobId(job.id, { limit: 10, offset: 0 });
      expect(runs.map((r) => r.status)).toEqual([RunStatus.Cancelled]);
    });

    // Review 2026-11-12 #185: the drive probe of a shutdown job is capped at
    // 5 s, so a slow NAS does not eat the whole quit deadline; other runs
    // keep the prober's full wait.
    it('a SystemShutdown job asks the drives with a 5 s cap, other runs without one', async () => {
      const caps: Array<number | undefined> = [];
      syncEngine.useRootProber(async (paths, request) => {
        if (paths.includes(src)) caps.push(request?.timeoutMs);
        return { unreachable: [], isReachable: () => true };
      });
      const job = localJob(src, dst, [{ type: TriggerType.SystemShutdown } as never]);

      await syncEngine.runShutdownJobsWithDeadline(5000);
      expect(caps).toEqual([SHUTDOWN_ROOT_PROBE_TIMEOUT_MS]);
      expect(SHUTDOWN_ROOT_PROBE_TIMEOUT_MS).toBe(5000);
      expect(existsSync(join(dst, 'a.txt'))).toBe(true);

      rmSync(join(dst, 'a.txt'));
      const done = settle(job.id);
      syncEngine.runJob(job.id);
      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(caps).toEqual([SHUTDOWN_ROOT_PROBE_TIMEOUT_MS, undefined]);
    });

    it('the start-up sweep leaves an allowed folder on a silent drive alone', async () => {
      const offline = join(base, 'offline-drive');
      mkdirSync(offline);
      repos.settings.set('file_path_allowed_roots', JSON.stringify([offline, base]));
      syncEngine.useRootProber(proberWithSilent(offline));
      localJob(src, dst);
      localJob(join(offline, 'praxisdaten'), join(offline, 'backup'));
      const stale = join(dst, 'photo.jpg.svtmp-00000000-0000-4000-8000-00000000dead');
      writeFileSync(stale, 'half-written');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(stale, twoHoursAgo, twoHoursAgo);
      const spy = vi.spyOn(fs.realpathSync, 'native');

      syncEngine.start();
      // The sweep still does its job on the reachable folders...
      await vi.waitFor(() => expect(existsSync(stale)).toBe(false));
      // ...without ever touching the silent drive.
      expect(realpathCalls(spy, [offline])).toEqual([]);
      syncEngine.stop();
    });

    it('a Sicherung whose source drive does not answer fails with the code', async () => {
      const offline = join(base, 'offline-drive');
      syncEngine.useRootProber(proberWithSilent(offline));
      const workflow = repos.workflows.create({
        name: 'Sicherung',
        description: '',
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: join(offline, 'praxisdaten') },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [],
        triggers: [],
        enabled: true,
      });
      const finished = new Promise<{ runId: string; status: RunStatus }>((resolve) => {
        syncEngine.once('workflow:finished', (e) => resolve({ runId: e.runId, status: e.status }));
      });
      const spy = vi.spyOn(fs.realpathSync, 'native');

      await syncEngine.runWorkflow(workflow.id);
      const end = await finished;

      expect(end.status).toBe(RunStatus.Error);
      expect(repos.runs.findById(end.runId)?.errorMessage).toContain('root-unreachable');
      expect(realpathCalls(spy, [offline])).toEqual([]);
    });
  });

  // Review of #0: a stored work folder for archives is resolved — and checked
  // against every job's and Sicherung's folders — when a Sicherung starts.
  // Both used to reach `realpathSync.native` before any drive was asked.
  describe('#0 — the stored work folder for archives', () => {
    function sicherung(source: string): string {
      return repos.workflows.create({
        name: 'Sicherung',
        description: '',
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: source },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [],
        triggers: [],
        enabled: true,
      }).id;
    }

    function finishedRun(): Promise<{ runId: string; status: RunStatus }> {
      return new Promise((resolve) => {
        syncEngine.once('workflow:finished', (e) => resolve({ runId: e.runId, status: e.status }));
      });
    }

    it('never resolves a job folder on a silent drive while checking the work folder', async () => {
      const offline = join(base, 'offline-drive');
      mkdirSync(offline);
      const work = join(base, 'work');
      mkdirSync(work);
      repos.settings.set('file_path_allowed_roots', JSON.stringify([base]));
      repos.settings.set('backup_staging_dir', work);
      syncEngine.useRootProber(proberWithSilent(offline));
      localJob(join(offline, 'praxisdaten'), join(offline, 'backup'));
      const id = sicherung(src);
      const finished = finishedRun();
      const spy = vi.spyOn(fs.realpathSync, 'native');

      const runWorkflow = syncEngine.runWorkflow(id);
      // Nothing synchronous at all before the drives have answered.
      expect(realpathCalls(spy, [offline, work])).toEqual([]);
      await runWorkflow;
      const end = await finished;

      expect(end.status).toBe(RunStatus.Success);
      expect(realpathCalls(spy, [offline])).toEqual([]);
    });

    it('a work folder on a silent drive falls back to the default without touching it', async () => {
      const offline = join(base, 'offline-drive');
      mkdirSync(offline);
      repos.settings.set('file_path_allowed_roots', JSON.stringify([base]));
      repos.settings.set('backup_staging_dir', join(offline, 'work'));
      syncEngine.useRootProber(proberWithSilent(offline));
      const id = sicherung(src);
      const finished = finishedRun();
      const spy = vi.spyOn(fs.realpathSync, 'native');

      await syncEngine.runWorkflow(id);
      const end = await finished;

      expect(end.status).toBe(RunStatus.Success);
      expect(realpathCalls(spy, [offline])).toEqual([]);
    });

    // Review 2026-11-12 #4: with a stored work folder the executor reused the
    // staging probe for EVERY later call — the re-probe before a step attempt
    // (#85) never asked again, and the allowlist (#87) was never asked.
    it('a drive that wakes up after the staging probe is asked again (#4)', async () => {
      const work = join(base, 'work');
      mkdirSync(work);
      repos.settings.set('file_path_allowed_roots', JSON.stringify([base]));
      repos.settings.set('backup_staging_dir', work);
      const calls: string[][] = [];
      syncEngine.useRootProber(async (paths, request) => {
        calls.push([...paths, ...(request?.optional ?? [])]);
        // Asleep on the first request, awake from then on.
        const asleep = calls.length === 1;
        return {
          unreachable: asleep ? [src] : [],
          isReachable: (p: string) => !(asleep && below(src, p)),
        };
      });
      const id = sicherung(src);
      const finished = finishedRun();

      await syncEngine.runWorkflow(id);
      const end = await finished;

      expect(end.status).toBe(RunStatus.Success);
      expect(calls.filter((c) => c.some((p) => below(src, p))).length).toBeGreaterThanOrEqual(2);
      const logs = repos.logs.findByRunId(end.runId).map((l) => l.message);
      expect(logs.some((m) => m.includes('answers again'))).toBe(true);
    });

    it('asks an allowed folder the staging probe did not cover, and drops it when silent (#4)', async () => {
      const offline = join(base, 'offline-drive');
      mkdirSync(offline);
      const work = join(base, 'work');
      mkdirSync(work);
      // The silent folder first: an unchecked allowlist reaches it first.
      repos.settings.set('file_path_allowed_roots', JSON.stringify([offline, base]));
      repos.settings.set('backup_staging_dir', work);
      const optionalAsked: string[] = [];
      syncEngine.useRootProber(async (paths, request) => {
        const all = [...paths, ...(request?.optional ?? [])];
        optionalAsked.push(...(request?.optional ?? []));
        const askedOffline = all.some((p) => below(offline, p));
        return {
          unreachable: askedOffline ? [offline] : [],
          isReachable: (p: string) => !(askedOffline && below(offline, p)),
        };
      });
      const id = sicherung(src);
      const finished = finishedRun();
      const spy = vi.spyOn(fs.realpathSync, 'native');

      await syncEngine.runWorkflow(id);
      const end = await finished;

      expect(end.status).toBe(RunStatus.Success);
      expect(optionalAsked).toContain(offline);
      expect(realpathCalls(spy, [offline])).toEqual([]);
    });

    it('does not wait a second time for a drive the staging probe found silent (#4)', async () => {
      const offline = join(base, 'offline-drive');
      mkdirSync(offline);
      const work = join(base, 'work');
      mkdirSync(work);
      repos.settings.set('file_path_allowed_roots', JSON.stringify([base]));
      repos.settings.set('backup_staging_dir', work);
      const calls: string[][] = [];
      syncEngine.useRootProber(async (paths, request) => {
        calls.push([...paths]);
        void request;
        return {
          unreachable: [offline],
          isReachable: (p: string) => !below(offline, p),
        };
      });
      const id = sicherung(join(offline, 'praxisdaten'));
      const finished = finishedRun();

      await syncEngine.runWorkflow(id);
      await finished;

      // Staging probe, then the attempt's re-probe — never the start probe.
      const asking = calls.filter((c) => c.some((p) => below(offline, p)));
      expect(asking.length).toBe(2);
    });
  });

  // Review 2026-11-12 #55: a NAS that needs longer than one probe budget to
  // wake up failed every plain job as an Error, although the probe itself had
  // woken it. The job now waits once more — the request still in flight is
  // picked up, no second thread-pool request is started.
  describe('#55 — a drive that answers late gets a second wait', () => {
    function lateProber(delayMs: number | null): { prober: RootProber; stats: () => number } {
      let stats = 0;
      const prober = createRootProber({
        timeoutMs: 300,
        optionalTimeoutMs: 300,
        stat: () => {
          stats++;
          return delayMs === null
            ? new Promise(() => undefined)
            : new Promise((resolve) => setTimeout(resolve, delayMs));
        },
      });
      return { prober, stats: () => stats };
    }

    it('a job whose drive answers after the first budget runs', async () => {
      const late = lateProber(450);
      syncEngine.useRootProber(late.prober);
      const job = localJob(src, dst);
      const done = settle(job.id);

      const runId = syncEngine.runJob(job.id);

      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(existsSync(join(dst, 'a.txt'))).toBe(true);
      expect(late.stats()).toBe(1);
      const logs = repos.logs.findByRunId(runId).map((l) => l.message);
      expect(logs.some((m) => m.includes('waits once more'))).toBe(true);
    });

    it('a drive that never answers still ends the run as an Error', async () => {
      syncEngine.useRootProber(lateProber(null).prober);
      const job = localJob(src, dst);
      const done = settle(job.id);
      const spy = vi.spyOn(fs.realpathSync, 'native');

      const runId = syncEngine.runJob(job.id);

      expect((await done).type).toBe('error');
      expect(repos.runs.findById(runId)?.errorMessage).toContain('root-unreachable');
      expect(realpathCalls(spy, [src, dst])).toEqual([]);
    });

    it('a cancel during the second wait ends the run at once', async () => {
      syncEngine.useRootProber(lateProber(null).prober);
      const job = localJob(src, dst);
      const runId = syncEngine.runJob(job.id);
      await vi.waitFor(() =>
        expect(
          repos.logs.findByRunId(runId).some((l) => l.message.includes('waits once more')),
        ).toBe(true),
      );

      // Review of fix run 4: the row carries a code, so the run log can tell
      // it in the user's language like the other plain-job lines (#40).
      expect(
        repos.logs.findByRunId(runId).find((l) => l.message.includes('waits once more')),
      ).toMatchObject({ code: 'JOB_DRIVE_WAIT', params: { volume: expect.any(String) } });

      syncEngine.cancelJob(job.id);

      await vi.waitFor(() => expect(syncEngine.getRunningJobs()).toEqual([]), { timeout: 200 });
      expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Cancelled);
    });

    it('a shutdown job does not wait a second time', async () => {
      let calls = 0;
      syncEngine.useRootProber(async (paths) => {
        if (paths.includes(src)) calls++;
        return { unreachable: [dst], isReachable: (p: string) => !below(dst, p) };
      });
      localJob(src, dst, [{ type: TriggerType.SystemShutdown } as never]);

      await syncEngine.runShutdownJobsWithDeadline(5000);

      expect(calls).toBe(1);
    });
  });

  describe('#19 — an unreachable destination is an Error, once', () => {
    it('refuses a destination below a regular file instead of failing file by file', async () => {
      writeFileSync(join(src, 'b.txt'), 'B');
      writeFileSync(join(src, 'c.txt'), 'C');
      writeFileSync(join(base, 'a-file'), 'not a folder');
      const dest = join(base, 'a-file', 'sub');
      const job = localJob(src, dest);
      const finished = vi.fn();
      syncEngine.on('job:finished', finished);
      const done = settle(job.id);

      const runId = syncEngine.runJob(job.id);
      const outcome = await done;

      expect(outcome.type).toBe('error');
      expect(finished).not.toHaveBeenCalled();
      const run = repos.runs.findById(runId);
      expect(run?.status).toBe(RunStatus.Error);
      expect(run?.errorMessage).toContain(dest);
      const errors = repos.logs.findByRunId(runId).filter((l) => l.level === LogLevel.Error);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.filePath).toBeNull();
      expect(readdirSync(base).sort()).toEqual(['a-file', 'dst', 'src']);
    });

    it('still creates a destination folder that is merely missing', async () => {
      const dest = join(base, 'not', 'there', 'yet');
      const job = localJob(src, dest);
      const done = settle(job.id);

      syncEngine.runJob(job.id);

      expect(await done).toEqual({ type: 'finished', status: RunStatus.Success });
      expect(existsSync(join(dest, 'a.txt'))).toBe(true);
    });

    it('a run in which every file fails is an Error with a bounded log', async () => {
      // A destination that is there but takes no file: read-only.
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      const total = 600;
      for (let i = 0; i < total; i++) writeFileSync(join(src, `f${i}.txt`), `content ${i}`);
      chmodSync(dst, 0o555);
      try {
        const job = localJob(src, dst);
        const finished = vi.fn();
        syncEngine.on('job:finished', finished);
        const done = settle(job.id);

        const runId = syncEngine.runJob(job.id);
        const outcome = await done;

        expect(outcome.type).toBe('error');
        expect(finished).not.toHaveBeenCalled();
        const run = repos.runs.findById(runId);
        expect(run?.status).toBe(RunStatus.Error);
        expect(run?.errorMessage).toMatch(/No file could be processed: 601 file\(s\) had errors/);
        const errors = repos.logs
          .findByRunId(runId, { limit: 2000, offset: 0 })
          .filter((l) => l.level === LogLevel.Error);
        expect(errors).toHaveLength(501);
        expect(errors[500]?.message).toMatch(/101 more file error\(s\)/);
        // Review 2026-11-12 #40: coded, so the UI tells them in the user's language.
        expect(errors[0]?.code).toBe('FILE_ACCESS_DENIED');
        expect(errors[500]?.code).toBe('FILE_ERRORS_MORE');
        expect(errors[500]?.params).toEqual({ count: 101 });
        const all = repos.logs.findByRunId(runId, { limit: 2000, offset: 0 });
        expect(all[0]).toMatchObject({ code: 'JOB_RUN_STARTED', params: { job: 'Unreachable' } });
        expect(all.at(-1)).toMatchObject({
          code: 'JOB_RUN_FINISHED',
          params: { status: 'failed', resumed: false, copied: 0, deleted: 0, skipped: 0 },
        });
        expect(readdirSync(dst)).toEqual([]);
      } finally {
        chmodSync(dst, 0o755);
      }
    });

    it('a run in which only some files fail stays a Warning', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      mkdirSync(join(src, 'locked'));
      writeFileSync(join(src, 'locked', 'x.txt'), 'x');
      mkdirSync(join(dst, 'locked'));
      chmodSync(join(dst, 'locked'), 0o555);
      try {
        const job = localJob(src, dst);
        const done = settle(job.id);

        const runId = syncEngine.runJob(job.id);

        expect(await done).toEqual({ type: 'finished', status: RunStatus.Warning });
        expect(repos.runs.findById(runId)?.status).toBe(RunStatus.Warning);
        expect(existsSync(join(dst, 'a.txt'))).toBe(true);
      } finally {
        chmodSync(join(dst, 'locked'), 0o755);
      }
    });

    // Review 2026-11-12 #23: the event went to every WebSocket client with the
    // full per-file errors (and conflicts) — megabytes for a run in which a
    // share turned read-only — although no client reads them.
    it('job:finished carries error and conflict COUNTS, not the per-file arrays (#23)', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      mkdirSync(join(src, 'locked'));
      for (let i = 0; i < 5; i++) writeFileSync(join(src, 'locked', `x${i}.txt`), 'x');
      mkdirSync(join(dst, 'locked'));
      chmodSync(join(dst, 'locked'), 0o555);
      try {
        const job = localJob(src, dst);
        const payload = new Promise<Record<string, unknown> | undefined>((resolve) => {
          syncEngine.on('job:finished', (e) => {
            if (e.jobId === job.id) resolve(e.result ? { ...e.result } : undefined);
          });
        });

        syncEngine.runJob(job.id);
        const result = await payload;

        expect(result).toBeDefined();
        expect(result).not.toHaveProperty('errors');
        expect(result).not.toHaveProperty('conflicts');
        expect(result).not.toHaveProperty('remainingPlan');
        expect(result?.['errorCount']).toBe(5);
        expect(result?.['conflictCount']).toBe(0);
        expect(result?.['filesCopied']).toBe(1);
      } finally {
        chmodSync(join(dst, 'locked'), 0o755);
      }
    });
  });
});
