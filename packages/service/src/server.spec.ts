// ---------------------------------------------------------------------------
// SyncVault — server.ts integration tests
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createServer, isLoopbackHost } from './server.js';
import type { TokenIdentity } from './auth.js';

let server: FastifyInstance | null = null;

afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

describe('CORS origin allowlist', () => {
  it('rejects CORS preflight from file:// origin (SEC-H6)', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/api/jobs',
      headers: {
        origin: 'file://',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    // CORS reject: no Access-Control-Allow-Origin echoing file://
    expect(response.headers['access-control-allow-origin']).not.toBe('file://');
    // Either the header is absent entirely OR it's set to the wildcard / another value
  });

  // H-1: localhost resolves to ::1 first on Windows, where another process
  // may listen; only the bind address is a trusted origin.
  it('does not allow CORS preflight from http://localhost:7432', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/api/jobs',
      headers: {
        origin: 'http://localhost:7432',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows CORS preflight from http://127.0.0.1:7432', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/api/jobs',
      headers: {
        origin: 'http://127.0.0.1:7432',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(response.headers['access-control-allow-origin']).toBe('http://127.0.0.1:7432');
  });
});

// ---------------------------------------------------------------------------
// TEST-GAP-4 (v0.2.2): auth is mandatory by default
// ---------------------------------------------------------------------------
// The v0.1.9 audit closed SEC-1 by making `enableAuth: true` the default in
// `createServer()`. Before v0.2.2 the "default is on" contract was enforced
// only by review convention — every existing spec either uses
// `createAuthTestServer()` (explicitly on) or `createTestServer()` (explicitly
// off). No test verified that omitting the field entirely behaves the same
// as `enableAuth: true`.
//
// These tests lock in the default so a future refactor that accidentally
// flips it (e.g. `enableAuth ?? false` instead of `enableAuth ?? true`)
// gets caught in CI.
// ---------------------------------------------------------------------------

describe('createServer — auth mandatory by default (SEC-1 / TEST-GAP-4)', () => {
  it('rejects an unauthenticated GET /api/jobs with 401 when enableAuth is omitted', async () => {
    // No `enableAuth` key at all — should default to true.
    server = await createServer({ dbPath: ':memory:', logger: false });

    const response = await server.inject({
      method: 'GET',
      url: '/api/jobs',
      // Deliberately no Authorization header
    });

    expect(response.statusCode).toBe(401);
  });

  it('rejects an unauthenticated GET /api/jobs with 401 when enableAuth: true is explicit', async () => {
    server = await createServer({ dbPath: ':memory:', logger: false, enableAuth: true });

    const response = await server.inject({
      method: 'GET',
      url: '/api/jobs',
    });

    expect(response.statusCode).toBe(401);
  });

  it('accepts an unauthenticated GET /api/jobs with 200 only when enableAuth: false is explicit', async () => {
    // This is the test-only escape hatch. Production code must never pass
    // `false`. The test documents the fact that the hatch exists ONLY when
    // the caller opts in, and that silent defaults cannot flip it on.
    server = await createServer({ dbPath: ':memory:', logger: false, enableAuth: false });

    const response = await server.inject({
      method: 'GET',
      url: '/api/jobs',
    });

    expect(response.statusCode).toBe(200);
  });
});

// A-3 + B-3 (audit v0.4.2 re-review): global error handler must not echo
// raw `err.message` (which may include absolute FS paths) to the client.
describe('global error handler (A-3 / B-3)', () => {
  it('returns a sanitised 500 payload without leaking err.message', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    // Register a synthetic handler that throws an fs-style ErrnoException.
    server.get('/test-boom', () => {
      const err = new Error(
        "EACCES: permission denied, open 'C:\\Users\\victim\\Documents\\secrets.txt'",
      ) as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    });
    await server.ready();

    const res = await server.inject({ method: 'GET', url: '/test-boom' });
    expect(res.statusCode).toBe(500);
    const body = res.json<{ error: string; code?: string }>();
    expect(body.error).toBe('Internal server error');
    expect(body.code).toBe('EACCES');
    // Absolute paths from the raw error message must NOT be in the body
    expect(JSON.stringify(body)).not.toContain('secrets.txt');
    expect(JSON.stringify(body)).not.toContain('victim');
  });

  it('forwards 4xx errors verbatim (validation / auth messages are safe)', async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    server.get('/test-bad-request', () => {
      const err = new Error('Invalid request: missing foo') as Error & { statusCode: number };
      err.statusCode = 400;
      throw err;
    });
    await server.ready();

    const res = await server.inject({ method: 'GET', url: '/test-bad-request' });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: string }>();
    expect(body.error).toBe('Invalid request: missing foo');
  });
});

// Review 2026-11-12 #152: a malformed JSON body was a 500 whose log line
// carried a V8 excerpt of the body, and `__proto__` keys were accepted.
describe('JSON body parser (#152)', () => {
  async function serverWithLog(): Promise<{ app: FastifyInstance; lines: string[] }> {
    const lines: string[] = [];
    const { Writable } = await import('node:stream');
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const app = await createServer({
      dbPath: ':memory:',
      enableAuth: false,
      logger: { level: 'error', stream },
    });
    server = app;
    app.post('/test-json', (req) => ({ got: req.body ?? null }));
    app.delete('/test-json', () => ({ deleted: true }));
    await app.ready();
    return { app, lines };
  }

  it('answers a malformed body with 400 and never echoes or logs it', async () => {
    const { app, lines } = await serverWithLog();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings/email',
      headers: { 'content-type': 'application/json' },
      payload: '{"smtp_host":"x","smtp_pass":hunter2secret}',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('hunter2');
    expect(lines.join('')).not.toContain('hunter2');
  });

  it('refuses a __proto__ key with 400', async () => {
    const { app } = await serverWithLog();
    const res = await app.inject({
      method: 'POST',
      url: '/test-json',
      headers: { 'content-type': 'application/json' },
      payload: '{"__proto__":{"x":1}}',
    });
    expect(res.statusCode).toBe(400);
  });

  it('still parses a valid body and still accepts an empty one', async () => {
    const { app } = await serverWithLog();
    const ok = await app.inject({
      method: 'POST',
      url: '/test-json',
      headers: { 'content-type': 'application/json' },
      payload: '{"a":1}',
    });
    expect(ok.json()).toEqual({ got: { a: 1 } });
    const del = await app.inject({
      method: 'DELETE',
      url: '/test-json',
      headers: { 'content-type': 'application/json' },
    });
    expect(del.statusCode).toBe(200);
  });
});

describe('global error handler log line (SVC-19)', () => {
  it('never writes a ?token= query value into the log', async () => {
    const lines: string[] = [];
    const { Writable } = await import('node:stream');
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    server = await createServer({
      dbPath: ':memory:',
      enableAuth: false,
      logger: { level: 'error', stream },
    });
    server.get('/test-boom-token', () => {
      throw new Error('boom');
    });
    await server.ready();

    const res = await server.inject({
      method: 'GET',
      url: '/test-boom-token?token=SUPERSECRET123&x=1',
    });
    expect(res.statusCode).toBe(500);
    const log = lines.join('');
    expect(log).toContain('unhandled request error');
    expect(log).not.toContain('SUPERSECRET123');
    expect(log).toContain('token=[REDACTED]');
  });
});

describe('/health version reporting', () => {
  it('reports the injected appVersion (not a hard-coded literal)', async () => {
    server = await createServer({
      dbPath: ':memory:',
      enableAuth: false,
      logger: false,
      appVersion: '1.2.3',
    });
    const res = await server.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string; version: string }>();
    expect(body.status).toBe('ok');
    expect(body.version).toBe('1.2.3');
  });

  it("falls back to 'unknown' when appVersion is omitted", async () => {
    server = await createServer({ dbPath: ':memory:', enableAuth: false, logger: false });
    const res = await server.inject({ method: 'GET', url: '/health' });
    const body = res.json<{ version: string }>();
    expect(body.version).toBe('unknown');
  });
});

// SEC-3 (review 2026-10-03): DNS rebinding. A page that re-points its own
// hostname at 127.0.0.1 is same-origin with itself, so CORS never fires — only
// the Host header still names the attacker's domain.
describe('Host header (DNS rebinding)', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('refuses a request addressed to a foreign hostname, before auth', async () => {
    app = await createServer({ dbPath: ':memory:', logger: false });
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'evil.example:7432' },
    });
    expect(res.statusCode).toBe(421);
  });

  for (const host of ['localhost:7432', '127.0.0.1:7432', '[::1]:7432', 'LOCALHOST']) {
    it(`answers a request addressed to ${host}`, async () => {
      app = await createServer({ dbPath: ':memory:', logger: false });
      const res = await app.inject({ method: 'GET', url: '/health', headers: { host } });
      expect(res.statusCode).toBe(200);
    });
  }

  it('refuses a request without a Host header', () => {
    expect(isLoopbackHost(undefined)).toBe(false);
    expect(isLoopbackHost('')).toBe(false);
    expect(isLoopbackHost('127.0.0.1.evil.example')).toBe(false);
  });
});

// SEC-20 (review 2026-10-03): every request reaches the service from
// 127.0.0.1, so an IP-keyed limiter put the GUI in the same bucket as any
// local process — 100 junk requests a minute and the app itself got 429s.
// The holder of the real token gets a bucket of its own; everything else
// (no token, a wrong token, a rotating guess) still shares the IP bucket, so
// an unauthenticated flood cannot mint itself fresh buckets either.
describe('rate-limit keying (SEC-20)', () => {
  it('keys the token holder separately and everything else by IP', async () => {
    const { rateLimitKey } = await import('./server.js');
    const token = 'a'.repeat(64);
    const clientToken = 'c'.repeat(64);
    const identify = (t: string): TokenIdentity | null =>
      t === token
        ? { kind: 'master' }
        : t === clientToken
          ? { kind: 'client', clientId: 'id-1' }
          : null;
    const authKey = rateLimitKey(`Bearer ${token}`, '127.0.0.1', identify);
    expect(authKey).not.toBe('127.0.0.1');
    expect(authKey).not.toContain(token);
    expect(rateLimitKey(undefined, '127.0.0.1', identify)).toBe('127.0.0.1');
    expect(rateLimitKey(`Bearer ${'b'.repeat(64)}`, '127.0.0.1', identify)).toBe('127.0.0.1');
    expect(rateLimitKey('Bearer x', '127.0.0.1', () => null)).toBe('127.0.0.1');
    // M-1: a paired client gets a bucket of its own, distinct from master's.
    const clientKey = rateLimitKey(`Bearer ${clientToken}`, '127.0.0.1', identify);
    expect(clientKey).not.toBe('127.0.0.1');
    expect(clientKey).not.toBe(authKey);
    expect(clientKey).not.toContain(clientToken);
  });

  // M-1 (review 2026-10-04): only the master token was recognised, so a
  // paired user's app — the normal client in service mode — shared the IP
  // bucket with every local process and could be 429'd by any of them.
  it('an unauthenticated flood does not starve a paired client (M-1)', async () => {
    const { createAuthTestServer } = await import('./test-helpers.js');
    server = await createAuthTestServer();
    const minted = await server.inject({
      method: 'POST',
      url: '/api/auth/clients',
      headers: { authorization: `Bearer ${server.authToken}` },
      payload: { name: 'paired' },
    });
    const { token: clientToken } = minted.json<{ data: { token: string } }>().data;
    let last = 0;
    // `/ws` without a token is counted in the IP bucket (#44: `/health` no
    // longer is).
    for (let i = 0; i < 101; i++) {
      last = (await server.inject({ method: 'GET', url: '/ws' })).statusCode;
    }
    expect(last).toBe(429);
    const ok = await server.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: { authorization: `Bearer ${clientToken}` },
    });
    expect(ok.statusCode).toBe(200);
  });

  it('an unauthenticated flood does not starve the authenticated client', async () => {
    const { createAuthTestServer } = await import('./test-helpers.js');
    server = await createAuthTestServer();
    let last = 0;
    // `/ws` is outside the auth hook, so every one of these is counted (an
    // unauthenticated `/api` request is refused by auth before the
    // route-level limiter runs, and never reaches the bucket at all; and
    // `/health` has no limit since #44).
    for (let i = 0; i < 101; i++) {
      const res = await server.inject({ method: 'GET', url: '/ws' });
      last = res.statusCode;
    }
    expect(last).toBe(429);

    const ok = await server.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: { authorization: `Bearer ${server.authToken}` },
    });
    expect(ok.statusCode).toBe(200);
  });
});

// Review 2026-11-12 #44: every caller without an Authorization header
// shared the 127.0.0.1 bucket — any local process could drain it and turn
// `/health` and the WebSocket upgrade (token in the query) into 429s.
describe('a drained IP bucket (#44)', () => {
  async function drained(): Promise<FastifyInstance> {
    const { createAuthTestServer } = await import('./test-helpers.js');
    const app = await createAuthTestServer();
    server = app;
    let last = 0;
    for (let i = 0; i < 101; i++) {
      last = (await app.inject({ method: 'GET', url: '/ws' })).statusCode;
    }
    expect(last).toBe(429);
    return app;
  }

  it('/health still answers', async () => {
    const app = await drained();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ mode: string }>().mode).toBeDefined();
  });

  it('a WebSocket request with a valid token is not in the IP bucket; a random one is', async () => {
    const app = await drained();
    const valid = await app.inject({
      method: 'GET',
      url: `/ws?token=${String(app.authToken)}`,
    });
    expect(valid.statusCode).not.toBe(429);
    const random = await app.inject({ method: 'GET', url: `/ws?token=${'z'.repeat(64)}` });
    expect(random.statusCode).toBe(429);
  });

  it('rateLimitKey takes the query token only without a header', async () => {
    const { rateLimitKey } = await import('./server.js');
    const token = 'a'.repeat(64);
    const identify = (t: string): TokenIdentity | null =>
      t === token
        ? { kind: 'master' }
        : t === 'c'.repeat(64)
          ? { kind: 'client', clientId: 'id-1' }
          : null;
    expect(rateLimitKey(undefined, '127.0.0.1', identify, token)).toBe('auth:master');
    expect(rateLimitKey(undefined, '127.0.0.1', identify, 'c'.repeat(64))).toBe('auth:client:id-1');
    expect(rateLimitKey(undefined, '127.0.0.1', identify, 'random')).toBe('127.0.0.1');
    // The header wins: a wrong header is not rescued by a valid query token.
    expect(rateLimitKey(`Bearer ${'b'.repeat(64)}`, '127.0.0.1', identify, token)).toBe(
      '127.0.0.1',
    );
  });
});

describe('/health reports who hosts the server', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("says 'app' by default and 'service' when the Windows Service hosts it", async () => {
    app = await createServer({ dbPath: ':memory:', logger: false });
    expect((await app.inject({ url: '/health' })).json<{ mode: string }>().mode).toBe('app');
    await app.close();
    app = await createServer({ dbPath: ':memory:', logger: false, mode: 'service' });
    expect((await app.inject({ url: '/health' })).json<{ mode: string }>().mode).toBe('service');
  });
});

describe('/health reports the service account', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('includes serviceAccount when the Windows Service passes it', async () => {
    app = await createServer({
      dbPath: ':memory:',
      logger: false,
      mode: 'service',
      serviceAccount: 'localsystem',
    });
    const body = (await app.inject({ url: '/health' })).json<{ serviceAccount?: string }>();
    expect(body.serviceAccount).toBe('localsystem');
  });
});

// Review 2026-11-12 #99 / #194: a database the service must not run on stops
// the start with a stable code the app can tell apart from other failures.
describe('createServer on an unusable database', () => {
  it('rejects with DB_CORRUPT on a file that is not a database', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'svault-srv-corrupt-'));
    try {
      const dbPath = join(dir, 'syncvault.db');
      writeFileSync(dbPath, Buffer.alloc(8192, 0x5a));
      await expect(createServer({ dbPath, logger: false })).rejects.toMatchObject({
        code: 'DB_CORRUPT',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Review 2026-11-12 #72 / #166: a restore killed after it moved the live
// database aside left no syncvault.db, and the start created an empty one.
// Leftover restore copies and unscrubbed staging folders stayed for good.
describe('createServer on a data folder an interrupted restore left', () => {
  it('puts the previous database back, then sweeps old leftovers', async () => {
    const fs = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createDatabase } = await import('@syncvault/core');
    const dir = fs.mkdtempSync(join(tmpdir(), 'svault-srv-restore-'));
    let app: FastifyInstance | undefined;
    try {
      const dbPath = join(dir, 'syncvault.db');
      const pre = `${dbPath}.pre-restore-20261101-120000`;
      const seed = createDatabase(pre);
      seed.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('theme', 'LIVE');
      seed.pragma('journal_mode = DELETE');
      seed.close();
      fs.writeFileSync(`${dbPath}.restore-tmp-20261101-120000`, 'half-written copy');
      fs.writeFileSync(
        `${dbPath}.restore-pending`,
        JSON.stringify({
          preRestore: 'syncvault.db.pre-restore-20261101-120000',
          tmp: 'syncvault.db.restore-tmp-20261101-120000',
        }),
      );
      const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const stage = `${dbPath}.restore-stage-20261001-100000`;
      fs.writeFileSync(stage, 'stage');
      fs.utimesSync(stage, hourAgo, hourAgo);
      const staging = join(dir, '.backup-staging-abc123');
      fs.mkdirSync(staging);
      fs.writeFileSync(join(staging, 'syncvault.db'), 'unscrubbed');
      fs.utimesSync(staging, hourAgo, hourAgo);

      app = await createServer({ dbPath, logger: false });

      expect(app.repos.settings.get('theme')).toBe('LIVE');
      const left = fs.readdirSync(dir);
      expect(left).not.toContain('syncvault.db.restore-pending');
      expect(left).not.toContain('syncvault.db.restore-tmp-20261101-120000');
      expect(left).not.toContain('syncvault.db.restore-stage-20261001-100000');
      expect(left).not.toContain('.backup-staging-abc123');
    } finally {
      await app?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Review of fix run 4: when the moved-aside database cannot be put back
  // (a scanner holds it at boot), the open below created an EMPTY database
  // and the next start deleted the journal as "finished" — the #72 loss.
  it('opens nothing while the previous database cannot be put back', async () => {
    const fs = await import('node:fs');
    const fsp = (await import('node:fs/promises')).default;
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { vi } = await import('vitest');
    const dir = fs.mkdtempSync(join(tmpdir(), 'svault-srv-restore-busy-'));
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.pre-restore-')) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return realRename(from, to);
    });
    try {
      const dbPath = join(dir, 'syncvault.db');
      fs.writeFileSync(`${dbPath}.pre-restore-20261101-120000`, 'previous');
      fs.writeFileSync(
        `${dbPath}.restore-pending`,
        JSON.stringify({
          preRestore: 'syncvault.db.pre-restore-20261101-120000',
          tmp: 'syncvault.db.restore-tmp-20261101-120000',
        }),
      );

      await expect(createServer({ dbPath, logger: false })).rejects.toMatchObject({
        code: 'DB_UNAVAILABLE',
      });
      expect(fs.existsSync(dbPath)).toBe(false);
      expect(fs.existsSync(`${dbPath}.restore-pending`)).toBe(true);
    } finally {
      spy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
