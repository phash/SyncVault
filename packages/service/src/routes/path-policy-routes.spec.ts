// ---------------------------------------------------------------------------
// SyncVault — Path Policy Routes Tests (SEC-C2)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import { JobType, TriggerType, ConflictStrategy, isAccessProbeName } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import { probeAccess, probeFolder } from './path-policy-routes.js';

// Use platform-appropriate absolute paths. On Windows `path.isAbsolute`
// only accepts drive-letter prefixes; on Linux / macOS it only accepts
// leading `/`. The path-policy schema calls `path.isAbsolute` directly
// so hardcoding Windows paths would fail validation on CI ubuntu runners.
const ABS = (name: string): string =>
  process.platform === 'win32' ? `C:\\Users\\test\\${name}` : `/tmp/test-pathpolicy/${name}`;

// A path `getAlwaysDeniedPaths()` rejects on this platform regardless of the
// configured allowlist.
const DENIED = process.platform === 'win32' ? 'C:\\Windows' : '/etc';

describe('Path Policy Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  // ── GET /api/settings/allowed-roots ──────────────────────────────────────

  describe('GET /api/settings/allowed-roots', () => {
    it('returns the default allowed roots when nothing is stored', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/allowed-roots',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(Array.isArray(body.data)).toBe(true);
      // Default roots are derived from USERPROFILE — at least Documents/Desktop
      // (may be empty in CI if USERPROFILE is not set, which is fine)
    });

    // WP5b: `syncvault allow --list` says whether the list is the computed
    // default or a stored one; the first PUT freezes the defaults.
    it('says stored: false while nothing (or nothing valid) is stored, true after a PUT', async () => {
      const get = async (): Promise<boolean | undefined> =>
        (await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' })).json<{
          stored?: boolean;
        }>().stored;
      app.repos.settings.delete('file_path_allowed_roots');
      expect(await get()).toBe(false);
      app.repos.settings.set('file_path_allowed_roots', '{not-json');
      expect(await get()).toBe(false);
      await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ABS('Documents')] },
      });
      expect(await get()).toBe(true);
    });

    it('returns the stored roots after a PUT', async () => {
      const roots = [ABS('Documents'), ABS('Pictures')];

      await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/allowed-roots',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(body.data).toEqual(roots);
    });
  });

  // ── PUT /api/settings/allowed-roots ──────────────────────────────────────

  describe('PUT /api/settings/allowed-roots', () => {
    it('stores the provided roots and returns 204', async () => {
      const roots = [ABS('Backup')];

      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots },
      });

      expect(res.statusCode).toBe(204);
    });

    // WP10: a UNC root is grantable only on a registered share — registering
    // is the consent and puts the share root here itself. POSIX refuses UNC
    // outright (not an absolute path there).
    it('refuses a UNC root of an unregistered share, storing nothing', async () => {
      const before = app.repos.settings.get('file_path_allowed_roots');
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ABS('Backup'), '\\\\nas\\other\\x'] },
      });
      expect(res.statusCode).toBe(400);
      if (process.platform === 'win32') {
        expect(
          res.json<{ code: string; details: Array<{ reason?: string; hint?: string }> }>(),
        ).toMatchObject({
          code: 'root-not-usable',
          details: [{ reason: 'network-path', hint: 'register-share' }],
        });
      }
      expect(app.repos.settings.get('file_path_allowed_roots')).toBe(before);
    });

    const itWin = process.platform === 'win32' ? it : it.skip;
    itWin('accepts a UNC root below a registered share', async () => {
      app.repos.networkShares.create({ uncRoot: '\\\\sv-test-nas\\backup' });
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ABS('Backup'), '\\\\SV-TEST-NAS\\backup'] },
      });
      expect(res.statusCode).toBe(204);
    });

    it('rejects a non-array value with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: 'not-an-array' },
      });

      expect(res.statusCode).toBe(400);
    });

    it('rejects more than 32 roots with 400', async () => {
      const tooMany = Array.from({ length: 33 }, (_, i) => `C:\\Users\\test\\dir${i}`);

      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: tooMany },
      });

      expect(res.statusCode).toBe(400);
    });

    // Review 2026-11-12 #107: the UI said only "could not be granted"; with a
    // code it can say the list is full and where to tidy it up.
    it('names a full list: code too-many-roots, max 32, stored list unchanged', async () => {
      const good = [ABS('Keepme')];
      await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: good },
      });
      const tooMany = Array.from({ length: 33 }, (_, i) => ABS(`dir${i}`));

      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: tooMany },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json<{ code?: string; max?: number }>()).toMatchObject({
        code: 'too-many-roots',
        max: 32,
      });
      const after = await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' });
      expect(after.json<{ data: string[] }>().data).toEqual(good);
    });

    it('rejects an array containing empty strings with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: ['C:\\Users\\test\\Docs', ''] },
      });

      expect(res.statusCode).toBe(400);
    });

    it('accepts an empty array (clears the allowlist)', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [] },
      });

      // Empty array = "reject all paths" — this is a valid config choice
      expect(res.statusCode).toBe(204);
    });

    it('rejects a relative path with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: ['foo/bar'] },
      });

      expect(res.statusCode).toBe(400);
    });

    it('rejects duplicate paths with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: {
          roots: ['C:\\Users\\test\\Docs', 'C:\\Users\\test\\Docs'],
        },
      });

      expect(res.statusCode).toBe(400);
    });

    it('rejects a path longer than 1024 characters with 400', async () => {
      const longPath = 'C:\\' + 'a'.repeat(1025);
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [longPath] },
      });

      expect(res.statusCode).toBe(400);
    });

    it('accepts a valid absolute path', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ABS('Archive')] },
      });

      expect(res.statusCode).toBe(204);
    });

    // Storing an OS-protected path as a root is accepted-but-inert: the
    // denylist in `resolveSafePath` runs first, so the root can never grant
    // anything. A setting that looks applied and does nothing is the silent
    // misbehaviour this project refuses; reject it at the boundary instead.
    it('rejects an OS-protected path as a root with 400', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [DENIED] },
      });

      expect(res.statusCode).toBe(400);
    });

    it('keeps the previously stored roots when a PUT is rejected', async () => {
      const good = [ABS('Keepme')];
      await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: good },
      });

      await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ABS('Fine'), DENIED] },
      });

      const res = await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' });
      expect(res.json<{ data: string[] }>().data).toEqual(good);
    });
  });

  // ── GET resilience to bad settings ───────────────────────────────────────

  describe('GET resilience to malformed settings', () => {
    it('falls back to defaults when the stored value is malformed JSON', async () => {
      // Inject a malformed settings value directly
      app.repos.settings.set('file_path_allowed_roots', '{not-json');

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/allowed-roots',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(Array.isArray(body.data)).toBe(true);
    });

    it('falls back to defaults when the stored value has wrong shape', async () => {
      app.repos.settings.set('file_path_allowed_roots', JSON.stringify({ foo: 1 }));

      const res = await app.inject({
        method: 'GET',
        url: '/api/settings/allowed-roots',
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: string[] }>();
      expect(Array.isArray(body.data)).toBe(true);
    });
  });

  // ── POST /api/settings/allowed-roots/check ───────────────────────────────
  //
  // The renderer must not decide allowlist membership itself — case folding,
  // symlink dereferencing and drive letters would be a second implementation
  // that drifts from `resolveSafePath`. It asks here instead.

  describe('POST /api/settings/allowed-roots/check', () => {
    beforeEach(async () => {
      // Narrow the allowlist: the test helper allows the whole drive / `/`,
      // which would make every path `allowed` and the tests vacuous.
      await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ABS('Allowed')] },
      });
    });

    it('reports a path inside an allowed root as allowed', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: path.join(ABS('Allowed'), 'sub') },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: { status: string } }>().data.status).toBe('allowed');
    });

    it('reports a path outside every allowed root as not-allowed', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: ABS('Elsewhere') },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: { status: string } }>().data.status).toBe('not-allowed');
    });

    // The distinction that earns this endpoint its keep. Adding `C:\\Windows`
    // as a root would be accepted and change nothing, because the denylist
    // runs before the allowlist. The UI needs to know not to offer the
    // "grant access" button for such a path.
    it('reports an OS-protected path as denied, not as not-allowed', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: DENIED },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: { status: string } }>().data.status).toBe('denied');
      // Review 2026-11-12 #52: the reason, so the UI can say what to do.
      expect(res.json<{ data: { reason?: string } }>().data.reason).toBe('protected');
    });

    it('reports a UNC path as denied', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: '\\\\server\\share' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: { status: string } }>().data.status).toBe('denied');
      expect(res.json<{ data: { reason?: string } }>().data.reason).toBe('network-path');
      // WP10: the way out is registering the share, not a grant.
      expect(res.json<{ data: { hint?: string } }>().data.hint).toBe('register-share');
    });

    // WP10: a folder on a REGISTERED share is the policy's to judge (Windows
    // admits it — the share root is allowlisted); POSIX never resolves UNC,
    // so there it stays denied, without the register hint (it is registered).
    it('lets the policy judge a folder on a registered share', async () => {
      app.repos.networkShares.create({ uncRoot: '\\\\nas\\backup' });
      app.repos.settings.set(
        'file_path_allowed_roots',
        JSON.stringify([ABS('Allowed'), '\\\\nas\\backup']),
      );
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: '\\\\NAS\\backup\\praxis' },
      });
      const data = res.json<{ data: { status: string; reason?: string; hint?: string } }>().data;
      expect(data.hint).toBeUndefined();
      expect(data).toMatchObject({ onShare: true });
      if (process.platform !== 'win32') {
        expect(data).toMatchObject({ status: 'denied', reason: 'network-path' });
      } else {
        expect(data.status).not.toBe('denied');
      }
    });

    // WP10 10c: outside a run no credentialed connection exists, and any
    // listing would log on as the computer account. A share folder is judged
    // lexically, never probed — no access verdict, no filesystem call.
    it('never looks at a folder on a registered share (no probe, no access verdict)', async () => {
      app.repos.networkShares.create({
        uncRoot: '\\\\nas\\backup',
        username: 'u',
        secretBlob: 'B',
      });
      app.repos.settings.set(
        'file_path_allowed_roots',
        JSON.stringify([ABS('Allowed'), '\\\\nas\\backup']),
      );
      const asked: string[] = [];
      for (const name of ['readdir', 'stat', 'lstat', 'realpath', 'writeFile', 'open'] as const) {
        const real = fs.promises[name].bind(fs.promises) as (...a: unknown[]) => unknown;
        vi.spyOn(fs.promises, name).mockImplementation(((p: unknown, ...rest: unknown[]) => {
          if (typeof p === 'string' && p.startsWith('\\\\')) asked.push(`${name} ${p}`);
          return real(p, ...rest);
        }) as never);
      }
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      app.syncEngine.usePolicyProber(async (paths) => {
        for (const p of paths) if (p.startsWith('\\\\')) asked.push(`probe ${p}`);
        return { unreachable: [], isReachable: () => true };
      });
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: '\\\\NAS\\backup\\praxis' },
      });
      const data = res.json<{ data: Record<string, unknown> }>().data;
      expect(data['onShare']).toBe(true);
      expect(data['access']).toBeUndefined();
      expect(data['readable']).toBeUndefined();
      expect(asked).toEqual([]);
    });

    it('gives an allowed path no reason', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: path.join(ABS('Allowed'), 'sub') },
      });
      expect(res.json<{ data: { reason?: string } }>().data.reason).toBeUndefined();
    });

    it('rejects a missing path with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: {},
      });

      expect(res.statusCode).toBe(400);
    });
  });

  // ── GET /api/settings/allowed-roots/usage ────────────────────────────────

  describe('GET /api/settings/allowed-roots/usage', () => {
    const ROOT = ABS('Backup');

    beforeEach(async () => {
      await app.inject({
        method: 'PUT',
        url: '/api/settings/allowed-roots',
        payload: { roots: [ROOT] },
      });
    });

    function usageFor(body: { data: { root: string; entities: { name: string }[] }[] }): string[] {
      const entry = body.data.find((e) => e.root === ROOT);
      return (entry?.entities ?? []).map((x) => x.name);
    }

    it('names a job whose local destination is inside the root', async () => {
      app.repos.jobs.create({
        name: 'Praxis-Backup',
        description: '',
        type: JobType.Backup,
        source: { type: 'local', path: ABS('Docs') },
        destination: { type: 'local', path: path.join(ROOT, 'daily') },
        triggers: [{ type: TriggerType.Manual }],
        filters: {},
        options: { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: false },
        enabled: true,
      });

      const res = await app.inject({ method: 'GET', url: '/api/settings/allowed-roots/usage' });

      expect(res.statusCode).toBe(200);
      expect(usageFor(res.json())).toEqual(['Praxis-Backup']);
    });

    it('names a workflow whose backup step writes inside the root', async () => {
      app.repos.workflows.create({
        name: 'Sicherung wöchentlich',
        description: '',
        steps: [
          {
            id: 's1',
            type: 'backup',
            config: { destDir: ROOT, nameTemplate: 'sich_%YYYY%MM%DD' },
            retryCount: 0,
            retryDelayMs: 5000,
          },
        ],
        edges: [],
        triggers: [{ type: TriggerType.Manual }],
        enabled: true,
      });

      const res = await app.inject({ method: 'GET', url: '/api/settings/allowed-roots/usage' });

      expect(usageFor(res.json())).toEqual(['Sicherung wöchentlich']);
    });

    it('reports an empty entity list for a root nothing uses', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/settings/allowed-roots/usage' });

      expect(res.statusCode).toBe(200);
      expect(usageFor(res.json())).toEqual([]);
    });

    // A job stored with an FTP destination (removed adapter): its remote path
    // is no local folder, so removing a local root cannot break it. The row
    // predates the schema removal, hence raw SQL.
    it('ignores a stored ftp destination whose path string sits under the root', async () => {
      app.db
        .prepare(
          `INSERT INTO jobs (id, name, description, type, source, destination, triggers, filters, options, enabled, created_at, updated_at)
           VALUES ('ftp-upload', 'FTP-Upload', NULL, ?, ?, ?, '[]', '{}', '{"conflictStrategy":"source-wins","deleteOrphans":false}', 1, 1, 1)`,
        )
        .run(
          JobType.Backup,
          JSON.stringify({ type: 'local', path: ABS('Docs') }),
          JSON.stringify({
            type: 'ftp',
            host: 'example.com',
            port: 21,
            username: 'u',
            password: 'p',
            path: path.join(ROOT, 'remote'),
            secure: true,
          }),
        );

      const res = await app.inject({ method: 'GET', url: '/api/settings/allowed-roots/usage' });

      expect(usageFor(res.json())).toEqual([]);
    });
  });
});

// SEC-6: the policy can say `allowed` while the OS refuses THIS process — in
// service mode the virtual account reaches only folders it was granted.
describe('probeAccess (what the service itself can reach)', () => {
  const itPosix = process.platform !== 'win32' && process.getuid?.() !== 0 ? it : it.skip;

  it('reports a readable, writable folder as ok', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-access-'));
    try {
      expect(await probeAccess(dir)).toBe('ok');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a missing folder as missing — a destination may come later', async () => {
    expect(await probeAccess(path.join(os.tmpdir(), 'sv-does-not-exist-9f3'))).toBe('missing');
  });

  itPosix('reports a folder this process may not touch as no-access', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-access-'));
    fs.chmodSync(dir, 0o000);
    try {
      expect(await probeAccess(dir)).toBe('no-access');
    } finally {
      fs.chmodSync(dir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('probeAccess asks the filesystem, not the attribute bits', () => {
  it('leaves no probe file behind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-probe-'));
    try {
      expect(await probeAccess(dir)).toBe('ok');
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const itPosixUser = process.platform !== 'win32' && process.getuid?.() !== 0 ? it : it.skip;
  // A folder that can be listed but not written — what a read-only grant or
  // an admin-owned folder looks like to the service account.
  itPosixUser('reports a readable but unwritable folder as no-access', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-probe-'));
    fs.chmodSync(dir, 0o500);
    try {
      expect(await probeAccess(dir)).toBe('no-access');
    } finally {
      fs.chmodSync(dir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Review 2026-11-12 #78: a source is only read in a one-way job, so a
// listable but read-only source is fine there. The probe says which half
// failed, and the check route passes both halves on.
describe('probeFolder (read and write apart)', () => {
  const itPosixUser = process.platform !== 'win32' && process.getuid?.() !== 0 ? it : it.skip;

  it('reports a missing folder as not existing', async () => {
    expect(await probeFolder(path.join(os.tmpdir(), 'sv-does-not-exist-7c1'))).toEqual({
      exists: false,
      readable: false,
      writable: false,
    });
  });

  it('reports a normal folder as readable and writable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-probe-'));
    try {
      expect(await probeFolder(dir)).toEqual({ exists: true, readable: true, writable: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  itPosixUser('reports a listable but read-only folder as readable and not writable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-probe-'));
    fs.chmodSync(dir, 0o500);
    try {
      expect(await probeFolder(dir)).toEqual({ exists: true, readable: true, writable: false });
    } finally {
      fs.chmodSync(dir, 0o700);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/settings/allowed-roots/check — read and write apart (#78)', () => {
  let app: FastifyInstance;
  let dir: string;

  beforeEach(async () => {
    app = await createTestServer();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-check-'));
    await app.inject({
      method: 'PUT',
      url: '/api/settings/allowed-roots',
      payload: { roots: [dir] },
    });
  });

  afterEach(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns readable and writable next to status and access', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/allowed-roots/check',
      payload: { path: dir },
    });
    expect(res.json<{ data: unknown }>().data).toEqual({
      status: 'allowed',
      access: 'ok',
      readable: true,
      writable: true,
    });
  });

  it('returns access missing and no probe halves for a folder that does not exist', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/allowed-roots/check',
      payload: { path: path.join(dir, 'nope') },
    });
    expect(res.json<{ data: unknown }>().data).toEqual({ status: 'allowed', access: 'missing' });
  });
});

// Review 2026-11-12 #153: the check created (and tried to remove) a probe
// file in folders the user never granted, using the raw client path.
describe('POST /api/settings/allowed-roots/check — nothing is written outside the allowlist (#153)', () => {
  let app: FastifyInstance;
  let allowed: string;
  let outside: string;

  beforeEach(async () => {
    app = await createTestServer();
    allowed = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-check-in-')));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-check-out-')));
    await app.inject({
      method: 'PUT',
      url: '/api/settings/allowed-roots',
      payload: { roots: [allowed] },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    fs.rmSync(allowed, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const probeOpens = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls
      .map(([p]) => (typeof p === 'string' ? p : ''))
      .filter((p) => p.includes('.syncvault-access-probe-'));

  it('only lists a folder outside the allowlist, never creates a file in it', async () => {
    const openSpy = vi.spyOn(fs.promises, 'open');
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/allowed-roots/check',
      payload: { path: outside },
    });
    expect(res.json<{ data: unknown }>().data).toEqual({ status: 'not-allowed', readable: true });
    expect(probeOpens(openSpy)).toEqual([]);
  });

  it('still says missing for a folder outside the allowlist that does not exist', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/allowed-roots/check',
      payload: { path: path.join(outside, 'nope') },
    });
    expect(res.json<{ data: unknown }>().data).toEqual({
      status: 'not-allowed',
      access: 'missing',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'probes the canonical folder, not the link the client named',
    async () => {
      const link = path.join(outside, 'link-into-allowed');
      fs.symlinkSync(allowed, link);
      const openSpy = vi.spyOn(fs.promises, 'open');
      const res = await app.inject({
        method: 'POST',
        url: '/api/settings/allowed-roots/check',
        payload: { path: link },
      });
      expect(res.json<{ data: { status: string } }>().data.status).toBe('allowed');
      const opens = probeOpens(openSpy);
      expect(opens).toHaveLength(1);
      expect(opens[0]?.startsWith(allowed + path.sep)).toBe(true);
    },
  );

  it('probeFolder logs a probe file it could not remove', async () => {
    vi.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'EPERM' }),
    );
    const warn = vi.fn();
    const probe = await probeFolder(allowed, { warn });
    expect(probe.writable).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).toContain('EPERM');
    // The leftover is ours to clean up in the test.
    for (const n of fs.readdirSync(allowed)) fs.rmSync(path.join(allowed, n));
  });

  // Review 2026-11-12 #115: a leftover probe file is skipped by the scanner,
  // the Sicherung walk and the watchers by NAME — the name the check writes
  // must be the one core recognises.
  it('names its probe file the way core recognises it', async () => {
    vi.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'EBUSY' }),
    );
    await probeFolder(allowed);
    const left = fs.readdirSync(allowed);
    expect(left).toHaveLength(1);
    expect(isAccessProbeName(left[0] ?? '')).toBe(true);
    for (const n of left) fs.rmSync(path.join(allowed, n));
  });
});
