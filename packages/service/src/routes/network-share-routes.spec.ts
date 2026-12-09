// ---------------------------------------------------------------------------
// SyncVault — Network share routes (WP10)
// ---------------------------------------------------------------------------
// The DPAPI step is a fake protector (Windows-only in reality, `supported`
// false on this host): the routes' job is validation, storage, the
// allowlist bookkeeping and never echoing a secret.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { JobType, TriggerType, ConflictStrategy } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';
import { SecretProtectionError, type SecretProtector } from '../network-share-secrets.js';
import { MAX_ALLOWED_ROOTS } from './path-policy-routes.js';
import { serviceSid } from '../windows-acl.js';
import os from 'node:os';
import type { ServerVerdict } from '../network-share-self.js';
import {
  NetworkShareConnectError,
  type ShareConnector,
  type ShareLease,
} from '../network-share-connect.js';

const SHARE = '\\\\NAS\\Backup';
/** The account a fake protect ran as (an ordinary user, not the service). */
const USER_SID = 'S-1-5-21-1-2-3-1001';
/** 10c: credentials are mandatory. */
const CREDS = { username: 'u', password: 'pw' };

interface ShareDto {
  id: string;
  uncRoot: string;
  username: string | null;
  hasPassword: boolean;
  passwordForService: boolean;
}

function fakeProtector(supported = true): SecretProtector & {
  protect: Mock<SecretProtector['protect']>;
} {
  return {
    supported,
    protect: vi.fn<SecretProtector['protect']>(async (plain: string) => ({
      blob: `BLOB(${plain.length})`,
      scope: USER_SID,
    })),
    unprotect: vi.fn(async () => 'never'),
    currentScope: vi.fn(async () => USER_SID),
  };
}

describe('Network share routes', () => {
  let app: FastifyInstance;
  let protector: ReturnType<typeof fakeProtector>;
  let serverCheck: ReturnType<typeof vi.fn<(uncRoot: string) => Promise<ServerVerdict>>>;

  beforeEach(async () => {
    app = await createTestServer();
    protector = fakeProtector();
    app.networkShareSecrets = protector;
    serverCheck = vi.fn(async (): Promise<ServerVerdict> => 'remote');
    app.networkShareServerCheck = serverCheck;
    app.networkShareServerAddresses = vi.fn(async (uncRoot: string) => [`addr-of-${uncRoot}`]);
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
      // Review A4: the scope is stored beside the blob; not the service's.
      expect(app.repos.networkShares.findById(body.data.id)?.secretScope).toBe(USER_SID);
      expect(body.data.passwordForService).toBe(false);
      // The FULL list was stored: the previous roots plus the share (rule a).
      expect(roots()).toEqual([...before, SHARE]);
    });

    // 10c (owner decision): without credentials the service would log on to
    // a client-named server as the COMPUTER account — NTLM coercion on a DC.
    it.each([
      ['no credentials', {}],
      ['a user name only', { username: 'u' }],
      ['a password only', { password: 'pw' }],
      ['an empty password', { username: 'u', password: '' }],
      ['an empty user name', { username: '', password: 'pw' }],
    ])('refuses %s with 400 credentials-required, storing nothing', async (_label, creds) => {
      const before = roots();
      const res = await register({ uncRoot: '\\\\nas\\public\\', ...creds });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'credentials-required' });
      expect(app.repos.networkShares.findAll()).toEqual([]);
      expect(roots()).toEqual(before);
      expect(protector.protect).not.toHaveBeenCalled();
    });

    it('trims the root (a trailing backslash) when it registers', async () => {
      const res = await register({ uncRoot: '\\\\nas\\public\\', ...CREDS });
      expect(res.statusCode).toBe(201);
      expect(res.json<{ data: ShareDto }>().data).toMatchObject({
        uncRoot: '\\\\nas\\public',
        username: 'u',
        hasPassword: true,
      });
    });

    it('refuses the same share again in another case with 409', async () => {
      await register({ uncRoot: SHARE, ...CREDS });
      const res = await register({ uncRoot: '\\\\nas\\BACKUP', ...CREDS });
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
      const res = await register({ uncRoot, ...CREDS });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string; reason: string }>()).toMatchObject({
        code: 'invalid-share-root',
        reason,
      });
      expect(app.repos.networkShares.findAll()).toEqual([]);
      expect(roots()).toEqual(before);
    });

    it('refuses unknown fields and a bad user name', async () => {
      expect((await register({ uncRoot: SHARE, ...CREDS, domain: 'x' })).statusCode).toBe(400);
      expect(
        (await register({ uncRoot: SHARE, username: 'a\u0000b', password: 'x' })).statusCode,
      ).toBe(400);
    });

    it('refuses registration where DPAPI is not available', async () => {
      app.networkShareSecrets = fakeProtector(false);
      const res = await register({ uncRoot: SHARE, ...CREDS });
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
      const res = await register({ uncRoot: SHARE, ...CREDS });
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('too-many-roots');
      expect(app.repos.networkShares.findAll()).toEqual([]);
    });

    it('does not add the root twice when it is in the list already', async () => {
      app.repos.settings.set('file_path_allowed_roots', JSON.stringify(['\\\\nas\\backup']));
      await register({ uncRoot: SHARE, ...CREDS });
      expect(roots()).toEqual(['\\\\nas\\backup']);
    });

    // Review C4: the allowlist was read before the password was protected
    // (an await) and written after — a folder granted in between was lost.
    it('keeps a folder granted while the password was being protected', async () => {
      app.repos.settings.set('file_path_allowed_roots', JSON.stringify(['/tmp/a']));
      protector.protect.mockImplementationOnce(async (plain: string) => {
        app.repos.settings.set('file_path_allowed_roots', JSON.stringify(['/tmp/a', '/tmp/b']));
        return { blob: `BLOB(${plain.length})`, scope: USER_SID };
      });
      const res = await register({ uncRoot: SHARE, ...CREDS });
      expect(res.statusCode).toBe(201);
      expect(roots()).toEqual(['/tmp/a', '/tmp/b', SHARE]);
    });

    // Review A5: `\\nas\s` and `\\192.168.1.5\s` are one share; registered
    // twice, the overlap guard saw two shares (a mirror deleted its source).
    it('refuses one share under a second server name with 409 share-duplicate', async () => {
      app.networkShareServerAddresses = vi.fn(async (uncRoot: string) =>
        /\\\\(nas|192\.168\.1\.5)\\/i.test(uncRoot) ? ['192.168.1.5'] : ['10.0.0.9'],
      );
      expect((await register({ uncRoot: SHARE, ...CREDS })).statusCode).toBe(201);
      const before = roots();
      const dup = await register({ uncRoot: '\\\\192.168.1.5\\BACKUP', ...CREDS });
      expect(dup.statusCode).toBe(409);
      expect(dup.json<{ code: string; existing: string }>()).toMatchObject({
        code: 'share-duplicate',
        existing: SHARE,
      });
      expect(app.repos.networkShares.findAll()).toHaveLength(1);
      expect(roots()).toEqual(before);
      // Another share name on the same server, or the same name elsewhere: fine.
      expect((await register({ uncRoot: '\\\\192.168.1.5\\other', ...CREDS })).statusCode).toBe(
        201,
      );
      expect((await register({ uncRoot: '\\\\files\\backup', ...CREDS })).statusCode).toBe(201);
    });

    // Review round 2, A5-rest: an existing share whose server name does not
    // resolve now could be this very share under another name — the check
    // fails closed instead of skipping it.
    it('refuses with 409 share-identity-unresolved when an existing same-name share does not resolve', async () => {
      expect((await register({ uncRoot: SHARE, ...CREDS })).statusCode).toBe(201);
      app.networkShareServerAddresses = vi.fn(async (uncRoot: string) =>
        /\\\\nas\\/i.test(uncRoot) ? undefined : ['192.168.1.5'],
      );
      const res = await register({ uncRoot: '\\\\192.168.1.5\\backup', ...CREDS });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'share-identity-unresolved', existing: SHARE });
      expect(app.repos.networkShares.findAll()).toHaveLength(1);
      // No existing share with that share name: nothing to compare, fine.
      expect((await register({ uncRoot: '\\\\192.168.1.5\\other', ...CREDS })).statusCode).toBe(
        201,
      );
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
        'passwordForService',
        'uncRoot',
        'username',
      ]);
      expect(res.body).not.toContain('BLOB');
    });

    it('says a password protected by the hardened service account is ready for it', async () => {
      protector.protect.mockImplementationOnce(async () => ({
        blob: 'B',
        scope: serviceSid(),
      }));
      await register({ uncRoot: SHARE, ...CREDS });
      const res = await app.inject({ method: 'GET', url: '/api/network-shares' });
      expect(res.json<{ data: ShareDto[] }>().data[0]?.passwordForService).toBe(true);
    });
  });

  describe('PUT /api/network-shares/:id', () => {
    async function created(): Promise<ShareDto> {
      return (await register({ uncRoot: SHARE, username: 'u', password: 'one' })).json<{
        data: ShareDto;
      }>().data;
    }

    it('keeps the password when it is omitted and replaces it', async () => {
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
    });

    // 10c: a share always keeps its credentials.
    it.each([
      ['the password', { password: null }],
      ['the user name', { username: null }],
      ['both', { username: null, password: null }],
    ])('refuses to clear %s with 400 credentials-required', async (_label, payload) => {
      const share = await created();
      const res = await app.inject({
        method: 'PUT',
        url: `/api/network-shares/${share.id}`,
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('credentials-required');
      expect(app.repos.networkShares.getSecretBlob(share.id)).toBe('BLOB(3)');
    });

    it('lets a share without a password (older build, restore) get one again', async () => {
      const share = app.repos.networkShares.create({ uncRoot: '\\\\nas\\old', username: 'u' });
      const res = await app.inject({
        method: 'PUT',
        url: `/api/network-shares/${share.id}`,
        payload: { password: 'neu' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ data: ShareDto }>().data.hasPassword).toBe(true);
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
      const share = (await register({ uncRoot: SHARE, ...CREDS })).json<{ data: ShareDto }>().data;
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
      const share = (await register({ uncRoot: SHARE, ...CREDS })).json<{ data: ShareDto }>().data;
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

  // Security review on 10b: a NAME that resolves to this machine (a hosts
  // entry, a DNS record pointing at 127.0.0.1 or an own interface address)
  // passed the literal check.
  describe('names that resolve to this machine', () => {
    it('POST refuses loopback-share when the server resolves to this computer', async () => {
      serverCheck.mockResolvedValue('this-machine');
      const before = roots();
      const res = await register({ uncRoot: '\\\\sneaky\\data', ...CREDS });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'loopback-share' });
      expect(serverCheck).toHaveBeenCalledWith('\\\\sneaky\\data');
      expect(app.repos.networkShares.findAll()).toEqual([]);
      expect(roots()).toEqual(before);
      expect(protector.protect).not.toHaveBeenCalled();
    });

    it('POST refuses a name that does not resolve (400 share-unresolvable), nothing stored', async () => {
      serverCheck.mockResolvedValue('unresolvable');
      const res = await register({ uncRoot: '\\\\nohost\\data', ...CREDS });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'share-unresolvable' });
      expect(app.repos.networkShares.findAll()).toEqual([]);
    });

    it('PUT checks the stored server again', async () => {
      const share = app.repos.networkShares.create({
        uncRoot: '\\\\nas\\x',
        username: 'u',
        secretBlob: 'B',
      });
      serverCheck.mockResolvedValue('this-machine');
      const res = await app.inject({
        method: 'PUT',
        url: `/api/network-shares/${share.id}`,
        payload: { password: 'neu' },
      });
      expect(res.json()).toMatchObject({ code: 'loopback-share' });
      expect(protector.protect).not.toHaveBeenCalled();
    });

    it('the unsaved test refuses it before any connect; unresolvable answers unreachable', async () => {
      const fake = fakeConnector();
      app.networkShareConnector = fake;
      serverCheck.mockResolvedValueOnce('this-machine');
      const loop = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: '\\\\sneaky\\data', ...CREDS },
      });
      expect(loop.statusCode).toBe(400);
      expect(loop.json()).toMatchObject({ code: 'loopback-share' });
      serverCheck.mockResolvedValueOnce('unresolvable');
      const gone = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: '\\\\nohost\\data', ...CREDS },
      });
      expect(gone.statusCode).toBe(200);
      expect(gone.json()).toMatchObject({ data: { result: 'unreachable' } });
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

    // Review round 2, R2: the unsaved test on a REGISTERED root would take
    // that share's registry entry with the body's credentials — a concurrent
    // run then reused a connection made with values nobody saved.
    it('the unsaved test refuses a registered root with 409 share-exists, without connecting', async () => {
      app.repos.networkShares.create({ uncRoot: SHARE, username: 'u', secretBlob: 'BLOB' });
      const fake = fakeConnector();
      app.networkShareConnector = fake;
      const res = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: SHARE.toLowerCase(), ...CREDS },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'share-exists' });
      expect(fake.calls).toEqual([]);
    });

    it('the unsaved test refuses a password without a user name and a root below a share', async () => {
      app.networkShareConnector = fakeConnector();
      const noUser = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: SHARE, password: 'geheim' },
      });
      expect(noUser.json()).toMatchObject({ code: 'credentials-required' });
      const none = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: SHARE },
      });
      expect(none.statusCode).toBe(400);
      expect(none.json()).toMatchObject({ code: 'credentials-required' });
      const below = await app.inject({
        method: 'POST',
        url: '/api/network-shares/test',
        payload: { uncRoot: `${SHARE}\\sub`, ...CREDS },
      });
      expect(below.json()).toMatchObject({ code: 'invalid-share-root' });
    });

    it('the test of a saved share without a password answers credentials-missing, no connect', async () => {
      const share = app.repos.networkShares.create({ uncRoot: SHARE, username: 'u' });
      const fake = fakeConnector(
        new NetworkShareConnectError('NETWORK_SHARE_CREDENTIALS_MISSING', 'enter it', SHARE),
      );
      app.networkShareConnector = fake;
      const res = await app.inject({ method: 'POST', url: `/api/network-shares/${share.id}/test` });
      expect(res.json()).toMatchObject({ data: { result: 'credentials-missing' } });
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
        payload: { uncRoot: SHARE, ...CREDS },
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
          payload: { uncRoot: SHARE, ...CREDS },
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
