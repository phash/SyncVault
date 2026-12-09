// ---------------------------------------------------------------------------
// SyncVault — routes take a share lease before they touch a share (WP10 10d)
// ---------------------------------------------------------------------------
// Between runs nothing holds a connection to a NAS, and any filesystem call
// on `\\server\share\…` then logs on as the PROCESS identity (10c). Undo
// restore, the config snapshot to a folder, the backup history, the archive
// check and the photo organizer connect the share first through the run's
// connector (acquire / release) — and answer with the connector's code when
// that fails, without a single filesystem call on the share. The connector
// is a fake; `node:fs` promises are wrapped to record every path asked.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { NetworkShareConnectError, type ShareConnector } from '../network-share-connect.js';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import { uncConnections } from '@syncvault/core';

const fsCalls = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const promises = Object.fromEntries(
    Object.entries(actual.promises).map(([name, value]) => [
      name,
      typeof value === 'function'
        ? (...args: unknown[]): unknown => {
            if (typeof args[0] === 'string') fsCalls.push(`${name} ${args[0]}`);
            return (value as (...a: unknown[]) => unknown).apply(actual.promises, args);
          }
        : value,
    ]),
  ) as typeof actual.promises;
  return { ...actual, promises, default: { ...actual, promises } };
});

const SHARE = '\\\\nas\\backup';
const onShare = (): string[] => fsCalls.filter((c) => /^\w+ (\\\\|\/\/)/.test(c));

interface FakeConnector extends ShareConnector {
  acquired: string[][];
  released: number;
  failWith?: NetworkShareConnectError;
  /** Called inside acquire / release — to look at the disk at that moment. */
  onAcquire?: () => void;
  onRelease?: () => void;
}

/** `needsConnect`: every path when `all`, else only UNC paths. */
function fakeConnector(all: boolean): FakeConnector {
  const fake: FakeConnector = {
    supported: true,
    acquired: [],
    released: 0,
    needsConnect: (paths) => all || paths.some((p) => p.startsWith('\\\\')),
    acquireForPaths(paths) {
      fake.acquired.push([...paths]);
      fake.onAcquire?.();
      if (fake.failWith !== undefined) return Promise.reject(fake.failWith);
      return Promise.resolve({
        release: () => {
          fake.released += 1;
          fake.onRelease?.();
          return Promise.resolve();
        },
      });
    },
    acquireCredentials: () => Promise.reject(new Error('not used here')),
  };
  return fake;
}

const missing = (): NetworkShareConnectError =>
  new NetworkShareConnectError(
    'NETWORK_SHARE_CREDENTIALS_MISSING',
    `Network share ${SHARE} has no stored user name and password — enter the password again`,
    SHARE,
  );

describe('routes connect a network share before touching it (WP10 10d)', () => {
  let app: FastifyInstance;
  let tmp: string;
  let undoRoot: string;

  beforeEach(async () => {
    fsCalls.length = 0;
    tmp = mkdtempSync(path.join(os.tmpdir(), 'sv-share-lease-'));
    undoRoot = path.join(tmp, 'trash');
    mkdirSync(undoRoot);
    app = await createTestServer({ undoDir: undoRoot });
  });

  afterEach(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function undoItem(
    action: 'delete' | 'overwrite',
    originalPath: string,
  ): Promise<{ id: string; backupPath: string }> {
    const jobRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: makeJobPayload(),
    });
    const job = jobRes.json<{ data: { id: string } }>().data;
    const run = app.repos.runs.create({ jobId: job.id });
    const backupPath = path.join(undoRoot, 'run-1', 'doc.txt');
    mkdirSync(path.dirname(backupPath), { recursive: true });
    writeFileSync(backupPath, 'original content');
    const item = app.repos.undo.create({
      runId: run.id,
      originalPath,
      backupPath,
      action,
      size: 16,
      expiresAt: Date.now() + 60_000,
    });
    return { id: item.id, backupPath };
  }

  describe('undo restore', () => {
    it('a share without password answers 409 NETWORK_SHARE_CREDENTIALS_MISSING, nothing touched', async () => {
      const connector = fakeConnector(false);
      connector.failWith = missing();
      app.networkShareConnector = connector;
      const item = await undoItem('delete', `${SHARE}\\praxis\\doc.txt`);

      const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('NETWORK_SHARE_CREDENTIALS_MISSING');
      expect(connector.acquired).toEqual([[`${SHARE}\\praxis\\doc.txt`]]);
      expect(onShare()).toEqual([]);
      expect(app.repos.undo.findById(item.id)).not.toBeNull();
      expect(existsSync(item.backupPath)).toBe(true);
    });

    it('the batch restore names the code per entry', async () => {
      const connector = fakeConnector(false);
      connector.failWith = missing();
      app.networkShareConnector = connector;
      const item = await undoItem('overwrite', `${SHARE}\\praxis\\doc.txt`);

      const res = await app.inject({
        method: 'POST',
        url: '/api/undo/restore',
        payload: { ids: [item.id] },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: { results: unknown[] } }>().data.results).toEqual([
        { id: item.id, ok: false, code: 'NETWORK_SHARE_CREDENTIALS_MISSING' },
      ]);
      expect(onShare()).toEqual([]);
    });

    it('restores while the share is held and lets go afterwards (409 target-exists kept)', async () => {
      const connector = fakeConnector(true);
      app.networkShareConnector = connector;
      const original = path.join(tmp, 'dest', 'doc.txt');
      const states: string[] = [];
      connector.onAcquire = () => states.push(`acquire:${String(existsSync(original))}`);
      connector.onRelease = () => states.push(`release:${String(existsSync(original))}`);
      const item = await undoItem('delete', original);

      const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });

      expect(res.statusCode).toBe(200);
      expect(readFileSync(original, 'utf8')).toBe('original content');
      expect(connector.acquired).toEqual([[original]]);
      expect(states).toEqual(['acquire:false', 'release:true']);

      // The exclusive-write rule still holds under the lease.
      const again = await undoItem('delete', original);
      const taken = await app.inject({ method: 'POST', url: `/api/undo/${again.id}/restore` });
      expect(taken.statusCode).toBe(409);
      expect(taken.json<{ code: string }>().code).toBe('target-exists');
      expect(connector.released).toBe(2);
    });
  });

  describe('config snapshot to a folder (POST /backup)', () => {
    it('a share without password answers 409 with the code', async () => {
      const connector = fakeConnector(false);
      connector.failWith = missing();
      app.networkShareConnector = connector;

      const res = await app.inject({
        method: 'POST',
        url: '/api/backup',
        payload: { destDir: `${SHARE}\\config` },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('NETWORK_SHARE_CREDENTIALS_MISSING');
      expect(onShare()).toEqual([]);
    });

    it('writes the snapshot while the share is held', async () => {
      const connector = fakeConnector(true);
      app.networkShareConnector = connector;
      const dest = path.join(tmp, 'snapshots');
      mkdirSync(dest);

      const res = await app.inject({
        method: 'POST',
        url: '/api/backup',
        payload: { destDir: dest },
      });

      expect(res.statusCode).toBe(200);
      expect(connector.acquired).toEqual([[dest]]);
      expect(connector.released).toBe(1);
    });
  });

  describe('backup history and archive check', () => {
    function shareRow(id: string): void {
      app.repos.backupArtifacts.insert({
        id,
        workflowId: 'wf1',
        runId: 'r1',
        path: `${SHARE}\\praxis\\sich_${id}.zip`,
        kind: 'archive',
        namePrefix: 'sich_',
        destDir: `${SHARE}\\praxis`,
        size: 10,
        createdAt: 100,
      });
    }

    it('a share that cannot be connected is "could not check", never stat-ed', async () => {
      const connector = fakeConnector(false);
      connector.failWith = missing();
      app.networkShareConnector = connector;
      shareRow('a');
      const local = path.join(tmp, 'sich_b.zip');
      writeFileSync(local, 'x');
      app.repos.backupArtifacts.insert({
        id: 'b',
        workflowId: 'wf1',
        runId: 'r2',
        path: local,
        kind: 'archive',
        namePrefix: 'sich_',
        destDir: tmp,
        size: 1,
        createdAt: 200,
      });

      const res = await app.inject({ method: 'GET', url: '/api/workflows/wf1/backups' });

      expect(res.statusCode).toBe(200);
      const rows = res.json<{ data: Array<{ id: string; exists: boolean | null }> }>().data;
      expect(rows.find((r) => r.id === 'a')?.exists).toBeNull();
      expect(rows.find((r) => r.id === 'b')?.exists).toBe(true);
      expect(onShare()).toEqual([]);
    });

    // Review A9: the fallback after a failed lease probed every row again —
    // a share another run happened to hold was asked although THIS request
    // holds nothing. Every share row is "could not check" there.
    it('a failed lease leaves every share row null, even one another run holds', async () => {
      const connector = fakeConnector(false);
      connector.failWith = missing();
      app.networkShareConnector = connector;
      shareRow('a');
      uncConnections.markConnected(SHARE.toLowerCase());
      try {
        const res = await app.inject({ method: 'GET', url: '/api/workflows/wf1/backups' });
        const rows = res.json<{ data: Array<{ id: string; exists: boolean | null }> }>().data;
        expect(rows.find((r) => r.id === 'a')?.exists).toBeNull();
        expect(onShare()).toEqual([]);
      } finally {
        uncConnections.markDisconnected(SHARE.toLowerCase());
      }
    });

    it('a share no registration covers is not stat-ed either', async () => {
      // needsConnect false: not a registered share — nothing may ask it.
      app.networkShareConnector = { ...fakeConnector(false), needsConnect: () => false };
      shareRow('a');

      const res = await app.inject({ method: 'GET', url: '/api/workflows/wf1/backups' });

      expect(res.json<{ data: Array<{ exists: boolean | null }> }>().data[0]?.exists).toBeNull();
      expect(onShare()).toEqual([]);
    });

    it('checks local rows while the shares are held and lets go', async () => {
      const connector = fakeConnector(true);
      app.networkShareConnector = connector;
      const local = path.join(tmp, 'sich_b.zip');
      writeFileSync(local, 'x');
      app.repos.backupArtifacts.insert({
        id: 'b',
        workflowId: 'wf1',
        runId: 'r2',
        path: local,
        kind: 'archive',
        namePrefix: 'sich_',
        destDir: tmp,
        size: 1,
        createdAt: 200,
      });

      const res = await app.inject({ method: 'GET', url: '/api/workflows/wf1/backups' });

      expect(res.json<{ data: Array<{ exists: boolean | null }> }>().data[0]?.exists).toBe(true);
      expect(connector.acquired).toEqual([[local]]);
      expect(connector.released).toBe(1);
    });

    it('the archive check answers with the code when the share cannot be connected', async () => {
      const connector = fakeConnector(false);
      connector.failWith = missing();
      app.networkShareConnector = connector;
      shareRow('a');

      const res = await app.inject({ method: 'POST', url: '/api/workflows/wf1/backups/a/verify' });

      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('NETWORK_SHARE_CREDENTIALS_MISSING');
      expect(onShare()).toEqual([]);
    });
  });

  describe('photo organizer', () => {
    it('plan and execute answer with the code for a share that cannot be connected', async () => {
      const connector = fakeConnector(false);
      connector.failWith = missing();
      app.networkShareConnector = connector;

      const plan = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: `${SHARE}\\fotos`, pattern: '{YYYY}', destDir: tmp },
      });
      expect(plan.statusCode).toBe(409);
      expect(plan.json<{ code: string }>().code).toBe('NETWORK_SHARE_CREDENTIALS_MISSING');

      const exec = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/execute',
        payload: { moves: [{ from: path.join(tmp, 'a.jpg'), to: `${SHARE}\\fotos\\a.jpg` }] },
      });
      // A UNC target is not an absolute POSIX path: the relative-path guard
      // answers first off Windows; on Windows the lease does.
      expect([400, 409]).toContain(exec.statusCode);
      expect(onShare()).toEqual([]);
    });

    it('plans while the folders are held and lets go', async () => {
      const connector = fakeConnector(true);
      app.networkShareConnector = connector;
      const src = path.join(tmp, 'fotos');
      const dst = path.join(tmp, 'sortiert');
      mkdirSync(src);
      mkdirSync(dst);

      const res = await app.inject({
        method: 'POST',
        url: '/api/photo-sync/plan',
        payload: { sourceDir: src, pattern: '{YYYY}', destDir: dst },
      });

      expect(res.statusCode).toBe(200);
      expect(connector.acquired).toEqual([[src, dst]]);
      expect(connector.released).toBe(1);
    });
  });
});
