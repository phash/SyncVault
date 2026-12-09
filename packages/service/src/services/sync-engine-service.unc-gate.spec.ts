// ---------------------------------------------------------------------------
// SyncVault — SyncEngineService never touches a network share outside a
// connected run (WP10 10c)
// ---------------------------------------------------------------------------
// Any filesystem call on `\\server\share\…` before a credentialed
// `New-SmbMapping` logs on as the PROCESS identity — in service mode the
// computer account (machine-account NTLM; on a domain controller the start of
// a relay into the domain). The engine has three places that look at job and
// Sicherung folders outside a run: the start-up temp sweep, the own-write-root
// resolution of a watched Sicherung and the staging probe before a run. None
// of them may ask a share. `node:fs/promises` is wrapped to record every call.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { RunStatus, TriggerType } from '@syncvault/core';
import { NetworkShareConnectError } from '../network-share-connect.js';
import { createTestServer } from '../test-helpers.js';
import { ownWriteRootsInside } from './sync-engine-service.js';

const fsCalls = vi.hoisted(() => [] as string[]);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const wrap =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      if (typeof args[0] === 'string') fsCalls.push(`${name} ${args[0]}`);
      return fn(...args);
    };
  const stat = wrap('stat', actual.stat);
  const lstat = wrap('lstat', actual.lstat);
  const realpath = wrap('realpath', actual.realpath);
  const readdir = wrap('readdir', actual.readdir);
  return {
    ...actual,
    stat,
    lstat,
    realpath,
    readdir,
    default: { ...actual, stat, lstat, realpath, readdir },
  };
});

const logged = vi.hoisted(() => ({ error: [] as string[] }));
vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  const quiet = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn((message: string) => {
      logged.error.push(message);
    }),
  };
  return {
    ...actual,
    getFileLogger: () => quiet as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

const SHARE_DIR = '\\\\nas\\backup\\praxis';
const onShare = (): string[] => fsCalls.filter((c) => /^\w+ (\\\\|\/\/)/.test(c));

describe('SyncEngineService — no share access outside a connected run (WP10 10c)', () => {
  let app: FastifyInstance;
  let base: string;

  beforeEach(async () => {
    fsCalls.length = 0;
    logged.error.length = 0;
    app = await createTestServer();
    base = mkdtempSync(join(tmpdir(), 'sv-unc-gate-'));
  });

  afterEach(async () => {
    app.syncEngine.stop();
    await app.close();
    rmSync(base, { recursive: true, force: true });
  });

  // 10d: and keeps the job queued — its leftovers there are cleaned by the
  // next run that connects the share (sync-engine-service.network-shares.spec).
  it('the start-up temp sweep skips a share folder of an interrupted job and keeps it queued', async () => {
    const src = join(base, 'src');
    mkdirSync(src);
    const job = app.repos.jobs.create({
      name: 'NAS',
      description: '',
      type: 'sync-one' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: SHARE_DIR },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: false,
    });
    app.repos.settings.set('temp_sweep_full_done', '1');
    app.repos.settings.set('temp_sweep_pending_jobs', JSON.stringify([job.id]));

    app.syncEngine.start();
    // The sweep's last write: the attempt counts.
    await vi.waitFor(() => expect(app.repos.settings.get('temp_sweep_attempts')).not.toBeNull());
    expect(JSON.parse(app.repos.settings.get('temp_sweep_pending_jobs') ?? '[]')).toEqual([job.id]);
    expect(onShare()).toEqual([]);
  });

  it('never resolves a share folder as an own write root', async () => {
    const src = join(base, 'src');
    mkdirSync(src);
    await ownWriteRootsInside(
      [src],
      [
        { type: 'backup', config: { destDir: SHARE_DIR } },
        { type: 'copy', config: { destPath: '//nas/backup/x' } },
      ],
    );
    expect(onShare()).toEqual([]);
  });

  it('a watched Sicherung never watches a share folder, and says so', async () => {
    app.syncEngine.addWorkflowToScheduler({
      id: 'wf-unc',
      enabled: true,
      triggers: [{ type: TriggerType.FileWatcher }],
      steps: [{ type: 'source', config: { path: SHARE_DIR } }],
    });
    await app.syncEngine.watchersSettled();
    expect(onShare()).toEqual([]);
    expect(logged.error.some((m) => /network share/.test(m))).toBe(true);
  });

  it('the staging probe before a Sicherung never asks a share folder', async () => {
    const src = join(base, 'src');
    mkdirSync(src);
    // A share without a password (a restore): the run must fail before any
    // folder is touched — and the probe before it must not ask the share.
    app.repos.networkShares.create({ uncRoot: '\\\\nas\\backup', username: 'u' });
    app.networkShareConnector = {
      supported: true,
      needsConnect: () => true,
      acquireForPaths: () =>
        Promise.reject(
          new NetworkShareConnectError(
            'NETWORK_SHARE_CREDENTIALS_MISSING',
            'enter the password again',
            '\\\\nas\\backup',
          ),
        ),
      acquireCredentials: () => Promise.reject(new Error('not used')),
    };
    app.repos.settings.set('backup_staging_dir', join(base, 'staging'));
    const asked: string[] = [];
    app.syncEngine.useRootProber(async (paths, request) => {
      asked.push(...paths, ...(request?.optional ?? []));
      return { unreachable: [], isReachable: () => true };
    });
    const wf = app.repos.workflows.create({
      name: 'NAS-Sicherung',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: SHARE_DIR, nameTemplate: 'praxis_%YYYY%MM%DD', packed: false },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
      triggers: [{ type: TriggerType.Manual }],
      enabled: true,
    });
    const finished = new Promise<{ status: string }>((resolve) => {
      app.syncEngine.once('workflow:finished', (e: { status: string }) => resolve(e));
    });
    const runId = await app.syncEngine.runWorkflow(wf.id);
    expect((await finished).status).toBe(RunStatus.Error);
    expect(app.repos.runs.findById(runId)?.errorCode).toBe('NETWORK_SHARE_CREDENTIALS_MISSING');
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((p) => p.startsWith('\\\\'))).toEqual([]);
  });
});
