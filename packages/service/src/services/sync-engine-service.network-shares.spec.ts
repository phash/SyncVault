// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService connects network shares around runs (WP10 10b)
// ---------------------------------------------------------------------------
// The connector is a fake: these specs check WHEN the engine asks for the
// shares of a run's folders and lets them go, and what a failed connect does
// to the run (error row with code, events, nothing written). The connector's
// own rules (one connect per share, ref-count, scrub) are in
// `network-share-connect.spec.ts`.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus, TriggerType } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import {
  NetworkShareConnectError,
  type NetworkShareErrorCode,
  type ShareConnector,
} from '../network-share-connect.js';

interface FakeConnector extends ShareConnector {
  acquired: string[][];
  released: number;
  failWith?: NetworkShareConnectError;
  /** Resolves on the next release. */
  nextRelease(): Promise<void>;
}

function fakeConnector(): FakeConnector {
  let onRelease: (() => void) | undefined;
  const fake: FakeConnector = {
    supported: true,
    // Every path "needs" a connect here, so the engine always asks.
    needsConnect: () => true,
    acquired: [],
    released: 0,
    nextRelease: () =>
      new Promise<void>((resolve) => {
        onRelease = resolve;
      }),
    acquireForPaths(paths) {
      fake.acquired.push([...paths]);
      if (fake.failWith !== undefined) return Promise.reject(fake.failWith);
      return Promise.resolve({
        release: () => {
          fake.released += 1;
          onRelease?.();
          return Promise.resolve();
        },
      });
    },
    acquireCredentials: () => Promise.reject(new Error('not used here')),
  };
  return fake;
}

const failure = (code: NetworkShareErrorCode): NetworkShareConnectError =>
  new NetworkShareConnectError(
    code,
    'Network share \\\\nas\\backup: user name or password was refused (error 1326)',
    '\\\\nas\\backup',
    1326,
  );

describe('SyncEngineService — network shares around runs (WP10 10b)', () => {
  let app: FastifyInstance;
  let connector: FakeConnector;
  let tmp: string;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), 'sv-shares-'));
    src = path.join(tmp, 'src');
    dst = path.join(tmp, 'dst');
    mkdirSync(src);
    mkdirSync(dst);
    writeFileSync(path.join(src, 'a.txt'), 'Praxisdaten');
    app = await createTestServer();
    connector = fakeConnector();
    app.networkShareConnector = connector;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function job(): string {
    return app.repos.jobs.create({
      name: 'NAS-Job',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    }).id;
  }

  async function runJob(jobId: string): Promise<{ runId: string; error?: string }> {
    let error: string | undefined;
    const settled = new Promise<void>((resolve) => {
      app.syncEngine.on('job:finished', (e) => {
        if (e.jobId === jobId) resolve();
      });
      app.syncEngine.on('job:error', (e) => {
        if (e.jobId === jobId) {
          error = e.error;
          resolve();
        }
      });
    });
    const released = connector.nextRelease();
    const runId = app.syncEngine.runJob(jobId);
    await settled;
    if (connector.failWith === undefined) await released;
    return { runId, ...(error === undefined ? {} : { error }) };
  }

  function sicherung(): string {
    return app.repos.workflows.create({
      name: 'NAS-Sicherung',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dst, nameTemplate: 'praxis_%YYYY%MM%DD', packed: false },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
      triggers: [{ type: TriggerType.Manual }],
      enabled: true,
    }).id;
  }

  async function runWorkflow(id: string): Promise<{ runId: string; status: RunStatus }> {
    const finished = new Promise<RunStatus>((resolve) => {
      app.syncEngine.once('workflow:finished', (e) => resolve(e.status));
    });
    const runId = await app.syncEngine.runWorkflow(id);
    return { runId, status: await finished };
  }

  describe('job runs', () => {
    it('connects the shares of source and destination before the run and lets go after it', async () => {
      const { runId } = await runJob(job());
      expect(connector.acquired).toEqual([[src, dst]]);
      expect(connector.released).toBe(1);
      expect(app.repos.runs.findById(runId)?.status).toBe(RunStatus.Success);
      expect(existsSync(path.join(dst, 'a.txt'))).toBe(true);
    });

    it('a failed connect fails the run before any file is touched, with the code on the row', async () => {
      connector.failWith = failure('NETWORK_SHARE_AUTH_FAILED');
      const { runId, error } = await runJob(job());
      const row = app.repos.runs.findById(runId);
      expect(row?.status).toBe(RunStatus.Error);
      expect(row?.errorCode).toBe('NETWORK_SHARE_AUTH_FAILED');
      expect(row?.errorMessage).toContain('\\\\nas\\backup');
      expect(error).toContain('refused');
      expect(readdirSync(dst)).toEqual([]);
      const logs = app.repos.logs.findByRunId(runId, { limit: 50, offset: 0 });
      expect(logs.some((l) => l.code === 'NETWORK_SHARE_AUTH_FAILED')).toBe(true);
      expect(connector.released).toBe(0);
    });

    // 10c: a share without a password (older build, restore) is never used
    // as the process identity — the run fails before any file.
    it('a share without credentials fails the run with NETWORK_SHARE_CREDENTIALS_MISSING', async () => {
      connector.failWith = new NetworkShareConnectError(
        'NETWORK_SHARE_CREDENTIALS_MISSING',
        'Network share \\\\nas\\backup has no stored user name and password — enter the password again',
        '\\\\nas\\backup',
      );
      const { runId } = await runJob(job());
      const row = app.repos.runs.findById(runId);
      expect(row?.status).toBe(RunStatus.Error);
      expect(row?.errorCode).toBe('NETWORK_SHARE_CREDENTIALS_MISSING');
      expect(readdirSync(dst)).toEqual([]);
    });

    it('lets go when the run fails after the connect', async () => {
      rmSync(src, { recursive: true, force: true });
      writeFileSync(path.join(tmp, 'src'), 'not a folder');
      const { runId } = await runJob(job()); // waits for the release
      expect(app.repos.runs.findById(runId)?.status).toBe(RunStatus.Error);
      expect(connector.released).toBe(1);
    });

    it('a preview connects and lets go too; a failed connect is a refusal with the code', async () => {
      const id = job();
      const ok = await app.syncEngine.previewJob(id, new AbortController().signal);
      expect(ok.kind).toBe('planned');
      expect(connector.acquired).toEqual([[src, dst]]);
      expect(connector.released).toBe(1);

      connector.failWith = failure('NETWORK_SHARE_UNREACHABLE');
      const refused = await app.syncEngine.previewJob(id, new AbortController().signal);
      expect(refused).toMatchObject({ kind: 'refused', code: 'NETWORK_SHARE_UNREACHABLE' });
    });
  });

  describe('workflow runs', () => {
    it('connects the shares of every step folder and lets go after the run', async () => {
      const { runId, status } = await runWorkflow(sicherung());
      expect(status).toBe(RunStatus.Success);
      expect(connector.acquired).toEqual([[src, dst]]);
      expect(connector.released).toBe(1);
      expect(app.repos.runs.findById(runId)?.status).toBe(RunStatus.Success);
    });

    it('a failed connect fails the Sicherung with the code, nothing written', async () => {
      connector.failWith = failure('NETWORK_SHARE_SECRET_UNREADABLE');
      const id = sicherung();
      const { runId, status } = await runWorkflow(id);
      expect(status).toBe(RunStatus.Error);
      const row = app.repos.runs.findById(runId);
      expect(row?.status).toBe(RunStatus.Error);
      expect(row?.errorCode).toBe('NETWORK_SHARE_SECRET_UNREADABLE');
      expect(row?.errorMessage).toContain('\\\\nas\\backup');
      expect(readdirSync(dst)).toEqual([]);
      expect(app.repos.backupArtifacts.listByWorkflow(id)).toEqual([]);
    });

    // Review C5: the share was let go BEFORE the run row was closed — the
    // removal of the mapping takes up to 20 s, and the row (and the UI) said
    // "running" all that time. Like a job run: row and event first.
    it('closes the run row and says finished before it lets the share go', async () => {
      const id = sicherung();
      let seen: { status: string | undefined; finished: boolean } | undefined;
      let finished = false;
      app.syncEngine.once('workflow:finished', () => {
        finished = true;
      });
      const original = connector.acquireForPaths.bind(connector);
      let runId = '';
      connector.acquireForPaths = async (paths) => {
        const lease = await original(paths);
        return {
          release: () => {
            seen = { status: app.repos.runs.findById(runId)?.status, finished };
            return lease.release();
          },
        };
      };
      const released = connector.nextRelease();
      runId = await app.syncEngine.runWorkflow(id);
      await released;
      expect(seen).toEqual({ status: RunStatus.Success, finished: true });
    });

    it('lets go when the Sicherung is cancelled', async () => {
      const id = sicherung();
      const finished = new Promise<void>((resolve) => {
        app.syncEngine.once('workflow:finished', () => resolve());
      });
      await app.syncEngine.runWorkflow(id);
      app.syncEngine.cancelJob(id);
      await finished;
      expect(connector.released).toBe(1);
    });
  });

  // WP10 10d: the start-up sweep never touches a share (no connection then,
  // 10c), so the leftovers of an interrupted run there are cleaned at the
  // start of the next run that connects the share — after the connect,
  // before the first file, only the executor's own `.svtmp-<run id>` names,
  // only inside that run's write folders. The fake connector says every
  // folder needs a connect; the folders themselves are local here.
  describe('leftover staging files after the connect', () => {
    const STALE = 'a.txt.svtmp-0f8fad5b-d9cb-469f-a165-70867728950e';

    function plantStale(dir: string): string {
      const file = path.join(dir, STALE);
      writeFileSync(file, 'half');
      const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
      utimesSync(file, old, old);
      return file;
    }

    const pending = (): unknown =>
      JSON.parse(app.repos.settings.get('temp_sweep_pending_jobs') ?? '[]');

    it('a queued job sweeps its destination after the connect and leaves the queue', async () => {
      const id = job();
      const stale = plantStale(dst);
      writeFileSync(path.join(dst, 'notes.svtmp-draft'), 'user file');
      app.repos.settings.set('temp_sweep_full_done', '1');
      app.repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([id]));
      let presentAtConnect: boolean | undefined;
      const acquire = connector.acquireForPaths.bind(connector);
      connector.acquireForPaths = (paths) => {
        presentAtConnect = existsSync(stale);
        return acquire(paths);
      };
      const { runId } = await runJob(id);
      expect(app.repos.runs.findById(runId)?.status).toBe(RunStatus.Success);
      expect(presentAtConnect).toBe(true);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(path.join(dst, 'notes.svtmp-draft'))).toBe(true);
      expect(pending()).toEqual([]);
    });

    // Round 3, T4: the after-connect sweep resolved its folders synchronously
    // against EVERY allowed root — a silent drive in the allowlist froze the
    // event loop. It asks the drive probe first and resolves asynchronously;
    // a folder on a silent drive is left (and stays queued).
    it('asks the drive probe first: a silent folder is not walked and stays queued (T4)', async () => {
      const id = job();
      const stale = plantStale(dst);
      app.repos.settings.set('temp_sweep_full_done', '1');
      app.repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([id]));
      const probes: Array<{ paths: string[]; optional: readonly string[] }> = [];
      app.syncEngine.useRootProber(async (paths, request) => {
        probes.push({ paths: [...paths], optional: request?.optional ?? [] });
        const silent = probes.length === 1 ? dst : null;
        return {
          unreachable: silent === null ? [] : [silent],
          isReachable: (p: string) => silent === null || !p.startsWith(silent),
        };
      });
      await runJob(id);
      expect(probes[0]?.paths).toEqual([dst]);
      expect(probes[0]?.optional.length).toBeGreaterThan(0);
      expect(existsSync(stale)).toBe(true);
      expect(pending()).toEqual([id]);
    });

    it('a job that is not queued is not walked', async () => {
      const id = job();
      const stale = plantStale(dst);
      app.repos.settings.set('temp_sweep_full_done', '1');
      app.repos.settings.set('temp_sweep_workflows_full_done', '1');
      app.repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([]));
      await runJob(id);
      expect(existsSync(stale)).toBe(true);
    });

    it('a failed connect sweeps nothing and keeps the job queued', async () => {
      const id = job();
      const stale = plantStale(dst);
      app.repos.settings.set('temp_sweep_full_done', '1');
      app.repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([id]));
      connector.failWith = failure('NETWORK_SHARE_AUTH_FAILED');
      await runJob(id);
      expect(existsSync(stale)).toBe(true);
      expect(pending()).toEqual([id]);
    });

    it('a queued Sicherung sweeps the folders its copy steps write, after the connect', async () => {
      const out = path.join(tmp, 'out');
      mkdirSync(out);
      const stale = plantStale(out);
      const wf = app.repos.workflows.create({
        name: 'NAS-Kopie',
        description: '',
        steps: [
          { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 'copy-1',
            type: 'copy',
            config: { destPath: out },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
        triggers: [{ type: TriggerType.Manual }],
        enabled: true,
      });
      app.repos.settings.set('temp_sweep_full_done', '1');
      app.repos.settings.set('temp_sweep_workflows_full_done', '1');
      app.repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([`workflow:${wf.id}`]));
      const { status } = await runWorkflow(wf.id);
      expect(status).toBe(RunStatus.Success);
      expect(existsSync(stale)).toBe(false);
      expect(pending()).toEqual([]);
    });
  });
});
