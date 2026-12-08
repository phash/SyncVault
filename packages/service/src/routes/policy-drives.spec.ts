// ---------------------------------------------------------------------------
// SyncVault — the routes ask the drives before the path policy (review
// 2026-11-12 #0)
// ---------------------------------------------------------------------------
// In the desktop app the routes run in the Electron main process. The folder
// check, the allowlist grant and the job / Sicherung save called the
// synchronous policy (`realpathSync`) on a mapped NAS drive that was asleep —
// and the whole app froze, on every check. Now a drive that does not reply
// is never touched: the check says `unreachable`, a save answers 409
// `root-unreachable`, and an allowed folder on a silent drive is left out of
// the allowlist (fails closed).
//
// On Linux every path's volume is `/`, so the stand-in prober decides by
// path: whatever lies below `silent` "does not reply".
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ConflictStrategy, JobType } from '@syncvault/core';
import type { RootProber } from '@syncvault/core';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import { rawJobLocalPaths, rawWorkflowLocalPaths } from './policy-drives.js';

describe('routes ask the drives before the path policy (#0)', () => {
  let app: FastifyInstance;
  let tmp: string;
  let ok: string;
  let silent: string;
  let realpathSpy: { mock: { calls: unknown[][] } };

  /** Everything below `prefix` is on a drive that does not reply. */
  const silentBelow =
    (prefix: string): RootProber =>
    async (paths, request) => {
      const isReachable = (p: string): boolean => p !== prefix && !p.startsWith(prefix + path.sep);
      const all = [...paths, ...(request?.optional ?? [])];
      return { unreachable: all.filter((p) => !isReachable(p)), isReachable };
    };

  /** Realpath calls on a path below the silent drive — must stay empty. */
  const touchedSilent = (): string[] =>
    realpathSpy.mock.calls
      .map(([p]) => (typeof p === 'string' ? p : ''))
      .filter((p) => p === silent || p.startsWith(silent + path.sep));

  const storeRoots = (roots: string[]): void => {
    app.repos.settings.set('file_path_allowed_roots', JSON.stringify(roots));
  };

  beforeEach(async () => {
    app = await createTestServer();
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-drives-')));
    ok = path.join(tmp, 'ok');
    silent = path.join(tmp, 'silent');
    fs.mkdirSync(ok);
    fs.mkdirSync(silent);
    app.syncEngine.usePolicyProber(silentBelow(silent));
    realpathSpy = vi.spyOn(fs.realpathSync, 'native');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const check = async (p: string): Promise<Record<string, unknown>> =>
    (
      await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: p },
      })
    ).json<{ data: Record<string, unknown> }>().data;

  describe('POST /settings/allowed-roots/check', () => {
    it('answers unreachable for a folder on a silent drive, without touching it', async () => {
      storeRoots([tmp]);
      expect(await check(path.join(silent, 'Sicherung'))).toEqual({ status: 'unreachable' });
      expect(touchedSilent()).toEqual([]);
    });

    it('never touches a silent allowed folder, even when it comes first', async () => {
      storeRoots([silent, ok]);
      const data = await check(path.join(ok, 'docs'));
      expect(data['status']).toBe('allowed');
      expect(touchedSilent()).toEqual([]);
    });

    it('leaves a silent allowed folder out — a path only it allows is not-allowed', async () => {
      // The root itself is silent, the folder below it (a different "drive"
      // for this stand-in) replies: the root must not allow it unseen.
      app.syncEngine.usePolicyProber(async (paths, request) => {
        const isReachable = (p: string): boolean => p !== silent;
        const all = [...paths, ...(request?.optional ?? [])];
        return { unreachable: all.filter((p) => !isReachable(p)), isReachable };
      });
      storeRoots([silent]);
      const data = await check(path.join(silent, 'docs'));
      expect(data['status']).toBe('not-allowed');
    });
  });

  describe('PUT /settings/allowed-roots', () => {
    it('refuses a NEW folder on a silent drive with 409 and keeps the list', async () => {
      storeRoots([ok]);
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ok, silent] },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code?: string }>().code).toBe('root-unreachable');
      expect(JSON.parse(app.repos.settings.get('file_path_allowed_roots') ?? '[]')).toEqual([ok]);
      expect(touchedSilent()).toEqual([]);
    });

    it('re-saves a list whose already granted folder is on a silent drive', async () => {
      storeRoots([silent]);
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [silent, ok] },
      });
      expect(res.statusCode).toBe(204);
      expect(JSON.parse(app.repos.settings.get('file_path_allowed_roots') ?? '[]')).toEqual([
        silent,
        ok,
      ]);
      expect(touchedSilent()).toEqual([]);
    });
  });

  // Review of fix run 4: stored roots were probed as REQUIRED — the full
  // route timeout and no negative cache — so one sleeping NAS root made every
  // grant wait 5 s. Only the new roots are required; stored ones optional.
  it('PUT probes only the new roots as required, the stored ones as optional', async () => {
    storeRoots([silent]);
    const seen: Array<{ required: string[]; optional: string[] }> = [];
    const prober = silentBelow(silent);
    app.syncEngine.usePolicyProber(async (paths, request) => {
      seen.push({ required: [...paths], optional: [...(request?.optional ?? [])] });
      return prober(paths, request);
    });
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings/allowed-roots',
      payload: { roots: [silent, ok] },
    });
    expect(res.statusCode).toBe(204);
    expect(seen.some((c) => c.required.includes(silent))).toBe(false);
    expect(seen.some((c) => c.required.includes(ok))).toBe(true);
  });

  describe('job saves', () => {
    const jobBody = (dest: string): Record<string, unknown> =>
      makeJobPayload({
        source: { type: 'local', path: path.join(ok, 'src') },
        destination: { type: 'local', path: dest },
      });

    it('POST /jobs answers 409 root-unreachable for a destination on a silent drive', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: jobBody(path.join(silent, 'Sicherung')),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'root-unreachable', field: 'destination' });
      expect(JSON.stringify(res.json())).not.toContain(tmp);
      expect(app.repos.jobs.findAll()).toEqual([]);
      expect(touchedSilent()).toEqual([]);
    });

    it('POST /jobs still saves a job whose drives reply', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: jobBody(path.join(ok, 'dst')),
      });
      expect(res.statusCode).toBe(201);
    });

    it('PUT /jobs/:id answers 409 when the new destination is on a silent drive', async () => {
      const created = (
        await app.inject({ method: 'POST', url: '/api/jobs', payload: jobBody(path.join(ok, 'd')) })
      ).json<{ data: { id: string } }>().data;
      const res = await app.inject({
        method: 'PUT',
        url: `/api/jobs/${created.id}`,
        payload: { destination: { type: 'local', path: path.join(silent, 'x') } },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'root-unreachable', field: 'destination' });
      expect(touchedSilent()).toEqual([]);
    });

    it('PUT /jobs/:id answers 409 when the kept source is on a silent drive', async () => {
      // The overlap check compares the kept source with the new destination.
      app.syncEngine.usePolicyProber(silentBelow(ok));
      const created = app.repos.jobs.create({
        name: 'x',
        description: '',
        type: JobType.Backup,
        source: { type: 'local', path: path.join(ok, 'src') },
        destination: { type: 'local', path: path.join(silent, 'd') },
        triggers: [],
        filters: {},
        options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
        enabled: true,
      });
      const res = await app.inject({
        method: 'PUT',
        url: `/api/jobs/${created.id}`,
        payload: { destination: { type: 'local', path: path.join(silent, 'd2') } },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'root-unreachable', field: 'source' });
    });

    it('PUT /jobs/:id without a folder change never asks the drives', async () => {
      const created = (
        await app.inject({ method: 'POST', url: '/api/jobs', payload: jobBody(path.join(ok, 'd')) })
      ).json<{ data: { id: string } }>().data;
      app.syncEngine.usePolicyProber(silentBelow(ok));
      const res = await app.inject({
        method: 'PUT',
        url: `/api/jobs/${created.id}`,
        payload: { enabled: false },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('Sicherung saves', () => {
    const workflow = (dest: string): Record<string, unknown> => ({
      name: 'Sicherung',
      description: '',
      steps: [
        { id: 'source-1', type: 'source', config: { path: path.join(ok, 'src') } },
        { id: 'dest-1', type: 'destination', config: { path: dest } },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' }],
      triggers: [{ type: 'manual' }],
      enabled: true,
    });

    it('POST /workflows answers 409 root-unreachable for a step folder on a silent drive', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: workflow(path.join(silent, 'Sicherung')),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code?: string }>().code).toBe('root-unreachable');
      expect(app.repos.workflows.findAll()).toEqual([]);
      expect(touchedSilent()).toEqual([]);
    });

    it('PATCH /workflows/:id answers 409 the same way', async () => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: workflow(path.join(ok, 'dst')),
      });
      expect(created.statusCode).toBe(201);
      const id = created.json<{ data: { id: string } }>().data.id;
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/workflows/${id}`,
        payload: { steps: workflow(path.join(silent, 'x'))['steps'] },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code?: string }>().code).toBe('root-unreachable');
      expect(touchedSilent()).toEqual([]);
    });
  });
});

describe('raw body path extraction (#0)', () => {
  const abs = path.resolve('/data/x');

  it('reads only local locations of a job body', () => {
    expect(
      rawJobLocalPaths({
        source: { type: 'local', path: abs },
        destination: { type: 'ftp', path: abs },
      }),
    ).toEqual([{ field: 'source', path: abs }]);
    expect(rawJobLocalPaths('nonsense')).toEqual([]);
    expect(rawJobLocalPaths({ source: { type: 'local', path: 42 } })).toEqual([]);
  });

  it('skips device and relative paths — the policy refuses them without a drive', () => {
    expect(
      rawJobLocalPaths({
        source: { type: 'local', path: '\\\\?\\C:\\x' },
        destination: { type: 'local', path: 'relative/dir' },
      }),
    ).toEqual([]);
    expect(rawJobLocalPaths({ source: { type: 'local', path: '//nas/share' } })).toEqual([]);
  });

  // WP10: on Windows the policy dereferences a folder on a registered share,
  // so its share is asked first like a drive (the prober contacts a share
  // only when the allowlist names it). POSIX refuses UNC without any I/O.
  it('takes a plain UNC path on Windows only', () => {
    const body = { source: { type: 'local', path: '\\\\nas\\share\\x' } };
    expect(rawJobLocalPaths(body)).toEqual(
      process.platform === 'win32' ? [{ field: 'source', path: '\\\\nas\\share\\x' }] : [],
    );
  });

  it('reads the path fields of known step types only', () => {
    expect(
      rawWorkflowLocalPaths({
        steps: [
          { type: 'backup', config: { destDir: abs, path: '/ignored' } },
          { type: 'constructor', config: { path: abs } },
          { type: 'unknown', config: { path: '/elsewhere' } },
          'junk',
        ],
      }),
    ).toEqual([abs]);
  });
});
