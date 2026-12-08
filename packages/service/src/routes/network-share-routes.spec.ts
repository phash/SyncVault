// ---------------------------------------------------------------------------
// SyncVault — Network share routes (WP10)
// ---------------------------------------------------------------------------
// The DPAPI step is a fake protector (Windows-only in reality, `supported`
// false on this host): the routes' job is validation, storage, the
// allowlist bookkeeping and never echoing a secret.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { JobType, TriggerType, ConflictStrategy } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import { SecretProtectionError, type SecretProtector } from '../network-share-secrets.js';
import { MAX_ALLOWED_ROOTS } from './path-policy-routes.js';
import os from 'node:os';
import {
  NetworkShareConnectError,
  type ShareConnector,
  type ShareLease,
} from '../network-share-connect.js';

const SHARE = '\\\\NAS\\Backup';

interface ShareDto {
  id: string;
  uncRoot: string;
  username: string | null;
  hasPassword: boolean;
}

function fakeProtector(supported = true): SecretProtector & {
  protect: ReturnType<typeof vi.fn>;
} {
  return {
    supported,
    protect: vi.fn(async (plain: string) => `BLOB(${plain.length})`),
    unprotect: vi.fn(async () => 'never'),
  };
}

describe('Network share routes', () => {
  let app: FastifyInstance;
  let protector: ReturnType<typeof fakeProtector>;

  beforeEach(async () => {
    app = await createTestServer();
    protector = fakeProtector();
    app.networkShareSecrets = protector;
  });

  afterEach(async () => {
    await app.close();
  });

  const roots = (): string[] =>
    JSON.parse(app.repos.settings.get('file_path_allowed_roots') ?? '[]') as string[];

  const register = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/network-shares', payload });

  describe('POST /api/network-shares', () => {
    it('stores the share with its password protected and grants its root', async () => {
      const before = roots();
      const res = await register({ uncRoot: SHARE, username: 'NAS\\backup', password: 'geheim' });

      expect(res.statusCode).toBe(201);
      const body = res.json<{ data: ShareDto }>();
      expect(body.data).toMatchObject({
        uncRoot: SHARE,
        username: 'NAS\\backup',
        hasPassword: true,
      });
      expect(res.body).not.toContain('geheim');
      expect(res.body).not.toContain('BLOB');
      expect(protector.protect).toHaveBeenCalledWith('geheim');
      expect(app.repos.networkShares.getSecretBlob(body.data.id)).toBe('BLOB(6)');
      // The FULL list was stored: the previous roots plus the share (rule a).
      expect(roots()).toEqual([...before, SHARE]);
    });

    it('registers a share without credentials (the engine identity)', async () => {
      const res = await register({ uncRoot: '\\\\nas\\public\\' });
      expect(res.statusCode).toBe(201);
      expect(res.json<{ data: ShareDto }>().data).toMatchObject({
        uncRoot: '\\\\nas\\public',
        username: null,
        hasPassword: false,
      });
      expect(protector.protect).not.toHaveBeenCalled();
    });

    it('refuses the same share again in another case with 409', async () => {
      await register({ uncRoot: SHARE });
      const res = await register({ uncRoot: '\\\\nas\\BACKUP' });
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('share-exists');
    });

    it.each([
      ['a folder below the share', '\\\\nas\\backup\\sub', 'below-share'],
      ['an admin share', '\\\\nas\\C$', 'admin-share'],
      ['IPC$', '\\\\nas\\IPC$', 'admin-share'],
      // Device paths (`\\?\`, `\\.\`) address this machine: loopback-share, below.
      ['a local folder', 'D:\\backup', 'not-unc'],
      ['a bad server name', '\\\\n as\\backup', 'bad-server'],
    ])('refuses %s with 400', async (_label, uncRoot, reason) => {
      const before = roots();
      const res = await register({ uncRoot });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string; reason: string }>()).toMatchObject({
        code: 'invalid-share-root',
        reason,
      });
      expect(app.repos.networkShares.findAll()).toEqual([]);
      expect(roots()).toEqual(before);
    });

    it('refuses a password without a user name, and unknown fields', async () => {
      expect((await register({ uncRoot: SHARE, password: 'x' })).statusCode).toBe(400);
      expect((await register({ uncRoot: SHARE, domain: 'x' })).statusCode).toBe(400);
      expect((await register({ uncRoot: SHARE, username: 'a\u0000b' })).statusCode).toBe(400);
    });

    it('refuses registration where DPAPI is not available', async () => {
      app.networkShareSecrets = fakeProtector(false);
      const res = await register({ uncRoot: SHARE });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('platform-unsupported');
      expect(app.repos.networkShares.findAll()).toEqual([]);
    });

    it('stores nothing when the password cannot be protected', async () => {
      protector.protect.mockRejectedValueOnce(
        new SecretProtectionError('secret-protect-failed', 'DPAPI protect failed (exit 1)'),
      );
      const before = roots();
      const res = await register({ uncRoot: SHARE, username: 'u', password: 'x' });
      expect(res.statusCode).toBe(500);
      expect(res.json<{ code: string }>().code).toBe('secret-protect-failed');
      expect(app.repos.networkShares.findAll()).toEqual([]);
      expect(roots()).toEqual(before);
    });

    it('refuses with 409 when the folder list is full, storing nothing', async () => {
      const full = Array.from({ length: MAX_ALLOWED_ROOTS }, (_, i) => `/tmp/r${i}`);
      app.repos.settings.set('file_path_allowed_roots', JSON.stringify(full));
      const res = await register({ uncRoot: SHARE });
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('too-many-roots');
      expect(app.repos.networkShares.findAll()).toEqual([]);
    });

    it('does not add the root twice when it is in the list already', async () => {
      app.repos.settings.set('file_path_allowed_roots', JSON.stringify(['\\\\nas\\backup']));
      await register({ uncRoot: SHARE });
      expect(roots()).toEqual(['\\\\nas\\backup']);
    });
  });

  describe('GET /api/network-shares', () => {
    it('lists shares without secrets and says whether shares are supported here', async () => {
      await register({ uncRoot: SHARE, username: 'u', password: 'geheim' });
      const res = await app.inject({ method: 'GET', url: '/api/network-shares' });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ data: ShareDto[]; supported: boolean }>();
      expect(body.supported).toBe(true);
      expect(body.data).toHaveLength(1);
      expect(Object.keys(body.data[0] ?? {}).sort()).toEqual([
        'hasPassword',
        'id',
        'uncRoot',
        'username',
      ]);
      expect(res.body).not.toContain('BLOB');
    });
  });

  describe('PUT /api/network-shares/:id', () => {
    async function created(): Promise<ShareDto> {
      return (await register({ uncRoot: SHARE, username: 'u', password: 'one' })).json<{
        data: ShareDto;
      }>().data;
    }

    it('keeps the password when it is omitted, replaces it, and clears it with null', async () => {
      const share = await created();
      const put = (payload: Record<string, unknown>) =>
        app.inject({ method: 'PUT', url: `/api/network-shares/${share.id}`, payload });

      const renamed = await put({ username: 'NAS\\other' });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json<{ data: ShareDto }>().data).toMatchObject({
        username: 'NAS\\other',
        hasPassword: true,
      });
      expect(app.repos.networkShares.getSecretBlob(share.id)).toBe('BLOB(3)');

      expect((await put({ password: 'second' })).statusCode).toBe(200);
      expect(app.repos.networkShares.getSecretBlob(share.id)).toBe('BLOB(6)');

      const cleared = await put({ password: null });
      expect(cleared.json<{ data: ShareDto }>().data.hasPassword).toBe(false);
      expect(app.repos.networkShares.getSecretBlob(share.id)).toBeNull();
    });

    it('refuses to drop the user name while a password stays', async () => {
      const share = await created();
      const res = await app.inject({
        method: 'PUT',
        url: `/api/network-shares/${share.id}`,
        payload: { username: null },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('password-needs-username');
    });

    it('answers 404 for an unknown share and 400 for a root change', async () => {
      const share = await created();
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/network-shares/nope',
            payload: { username: 'x' },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/network-shares/${share.id}`,
            payload: { uncRoot: '\\\\nas\\other' },
          })
        ).statusCode,
      ).toBe(400);
    });
  });

  describe('DELETE /api/network-shares/:id', () => {
    it('removes the share and every allowlist root on it', async () => {
      const share = (await register({ uncRoot: SHARE })).json<{ data: ShareDto }>().data;
      app.repos.settings.set(
        'file_path_allowed_roots',
        JSON.stringify([...roots(), '\\\\nas\\backup\\praxis']),
      );
      const others = roots().filter((r) => !r.startsWith('\\\\'));

      const res = await app.inject({ method: 'DELETE', url: `/api/network-shares/${share.id}` });

      expect(res.statusCode).toBe(204);
      expect(app.repos.networkShares.findAll()).toEqual([]);
      expect(roots()).toEqual(others);
    });

    it('refuses 409 share-in-use while a job or workflow path lies on the share, naming them', async () => {
      const share = (await register({ uncRoot: SHARE })).json<{ data: ShareDto }>().data;
      const job = app.repos.jobs.create({
        name: 'Praxis nach NAS',
        description: '',
        type: JobType.Backup,
        source: { type: 'local', path: '/tmp/src' },
        destination: { type: 'local', path: '\\\\nas\\BACKUP\\praxis' },
        triggers: [{ type: TriggerType.Manual }],
        filters: {},
        options: { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: false },
        enabled: true,
      });
      const workflow = app.repos.workflows.create({
        name: 'Sicherung NAS',
        description: '',
        steps: [
          {
            id: 's1',
            type: 'backup',
            config: { destDir: '\\\\Nas\\Backup\\sich', nameTemplate: 'sich_%YYYY%MM%DD' },
            retryCount: 0,
            retryDelayMs: 5000,
          },
        ],
        edges: [],
        triggers: [{ type: TriggerType.Manual }],
        enabled: true,
      });
      const rootsBefore = roots();

      const res = await app.inject({ method: 'DELETE', url: `/api/network-shares/${share.id}` });

      expect(res.statusCode).toBe(409);
      const body = res.json<{ code: string; usedBy: Array<{ id: string; kind: string }> }>();
      expect(body.code).toBe('share-in-use');
      expect(body.usedBy).toEqual(
        expect.arrayContaining([
          { id: job.id, name: 'Praxis nach NAS', kind: 'job' },
          { id: workflow.id, name: 'Sicherung NAS', kind: 'workflow' },
        ]),
      );
      expect(app.repos.networkShares.findAll()).toHaveLength(1);
      expect(roots()).toEqual(rootsBefore);
    });

    it('answers 404 for an unknown share', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/api/network-shares/nope' });
      expect(res.statusCode).toBe(404);
    });
  });

  // Security finding on 10a: a share on THIS machine would expose folders the
  // OS denylist refuses (C:\Windows, other profiles) through the UNC form.
  describe('shares on this machine (loopback-share)', () => {
    const shortName = os.hostname().split('.')[0] ?? 'self';
    it.each([
      '\\\\localhost\\data',
      '\\\\127.0.0.1\\data',
      '\\\\127.1\\data',
      '\\\\0.0.0.0\\data',
      '\\\\--1.ipv6-literal.net\\data',
      `\\\\${shortName}\\data`,
      `\\\\${shortName.toUpperCase()}.corp.local\\data`,
      '\\\\.\\data',
      '\\\\?\\UNC\\nas\\data',
    ])('POST refuses %s with loopback-share, nothing stored or granted', async (uncRoot) => {
      const before = roots();
      const res = await register({ uncRoot, username: 'u', password: 'geheim' });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'loopback-share' });
      expect(app.repos.networkShares.findAll()).toEqual([]);
      expect(roots()).toEqual(before);
      expect(protector.protect).not.toHaveBeenCalled();
    });

    it('PUT refuses to change a share on this machine (registered before the check)', async () => {
      const share = app.repos.networkShares.create({ uncRoot: '\\\\localhost\\data' });
      const res = await app.inject({
        method: 'PUT',
        url: `/api/network-shares/${share.id}`,
        payload: { username: 'u', password: 'geheim' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'loopback-share' });
      expect(protector.protect).not.toHaveBeenCalled();
    });

    it('the unsaved test refuses it before any connect', async () => {
      const fake = fakeConnector();
      app.networkShareConnector = fake;
      const res = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: '\\\\localhost\\data', username: 'u', password: 'geheim' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'loopback-share' });
      expect(fake.calls).toEqual([]);
    });
  });

  describe('POST /api/network-shares/:id/test and /test', () => {
    it('a saved share: connects through its registration and answers the mapped result', async () => {
      const share = app.repos.networkShares.create({
        uncRoot: SHARE,
        username: 'u',
        secretBlob: 'BLOB',
      });
      const fake = fakeConnector(
        new NetworkShareConnectError(
          'NETWORK_SHARE_AUTH_FAILED',
          'Network share \\\\NAS\\Backup: user name or password was refused (error 1326)',
          SHARE,
          1326,
        ),
      );
      app.networkShareConnector = fake;
      const res = await app.inject({ method: 'POST', url: `/api/network-shares/${share.id}/test` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        data: {
          result: 'auth-failed',
          detail: 'Network share \\\\NAS\\Backup: user name or password was refused (error 1326)',
        },
      });
      expect(fake.calls).toEqual([['paths', SHARE]]);
      expect(res.body).not.toContain('BLOB');
    });

    it('a saved share whose password cannot be decrypted: secret-unreadable', async () => {
      const share = app.repos.networkShares.create({
        uncRoot: SHARE,
        username: 'u',
        secretBlob: 'B',
      });
      app.networkShareConnector = fakeConnector(
        new NetworkShareConnectError('NETWORK_SHARE_SECRET_UNREADABLE', 'enter it again', SHARE),
      );
      const res = await app.inject({ method: 'POST', url: `/api/network-shares/${share.id}/test` });
      expect(res.json()).toMatchObject({ data: { result: 'secret-unreadable' } });
    });

    it('answers 404 for an unknown share', async () => {
      app.networkShareConnector = fakeConnector();
      const res = await app.inject({ method: 'POST', url: '/api/network-shares/nope/test' });
      expect(res.statusCode).toBe(404);
    });

    it('the unsaved test connects with the body values and never echoes the password', async () => {
      const fake = fakeConnector(
        new NetworkShareConnectError('NETWORK_SHARE_UNREACHABLE', 'could not be reached', SHARE),
      );
      app.networkShareConnector = fake;
      const res = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: SHARE, username: 'NAS\\backup', password: 'geheim' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ data: { result: 'unreachable' } });
      expect(fake.calls).toEqual([['credentials', SHARE, 'NAS\\backup', 'geheim']]);
      expect(res.body).not.toContain('geheim');
    });

    it('the unsaved test refuses a password without a user name and a root below a share', async () => {
      app.networkShareConnector = fakeConnector();
      const noUser = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: SHARE, password: 'geheim' },
      });
      expect(noUser.json()).toMatchObject({ code: 'password-needs-username' });
      const below = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: `${SHARE}\\sub` },
      });
      expect(below.json()).toMatchObject({ code: 'invalid-share-root' });
    });

    it('is refused off Windows (platform-unsupported)', async () => {
      app.networkShareConnector = { ...fakeConnector(), supported: false };
      const share = app.repos.networkShares.create({ uncRoot: SHARE });
      const saved = await app.inject({
        method: 'POST',
        url: `/api/network-shares/${share.id}/test`,
      });
      expect(saved.statusCode).toBe(400);
      expect(saved.json()).toMatchObject({ code: 'platform-unsupported' });
      const unsaved = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: SHARE },
      });
      expect(unsaved.json()).toMatchObject({ code: 'platform-unsupported' });
    });

    it('is rate limited to 10 per minute', async () => {
      app.networkShareConnector = fakeConnector(
        new NetworkShareConnectError('NETWORK_SHARE_UNREACHABLE', 'x', SHARE),
      );
      const codes: number[] = [];
      for (let i = 0; i < 11; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/network-shares/test',
          payload: { uncRoot: SHARE },
        });
        codes.push(res.statusCode);
      }
      expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
      expect(codes[10]).toBe(429);
    });
  });
});

/** A connector whose connect fails with `failWith` (so no filesystem is touched). */
function fakeConnector(failWith?: NetworkShareConnectError): ShareConnector & {
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  const lease: ShareLease = { release: () => Promise.resolve() };
  const answer = (): Promise<ShareLease> =>
    failWith === undefined ? Promise.resolve(lease) : Promise.reject(failWith);
  return {
    supported: true,
    needsConnect: () => true,
    calls,
    acquireForPaths: (paths) => {
      calls.push(['paths', ...paths]);
      return answer();
    },
    acquireCredentials: (creds) => {
      calls.push(['credentials', creds.uncRoot, creds.username, creds.password]);
      return answer().then((l) => ({ lease: l, reused: false }));
    },
  };
}
