// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP5b): `syncvault allow|disallow` and `run <job>`.
// ---------------------------------------------------------------------------
// In service mode the folder allowlist starts EMPTY and only the app edited
// it, so a job added from the CLI on a server without a GUI never ran. The
// CLI now edits the list — by the rule the app follows: GET the full
// effective list, PUT the full list (a delta would revoke the defaults), and
// let `POST /allowed-roots/check` decide membership. `fetch` is bridged to a
// REAL test server, so the bodies are judged by the real routes.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createProgram, cliPrompt } from './cli.js';
import { createTestServer } from '../test-helpers.js';
import { challengeMac } from '../auth.js';

const TOKEN = 'cli-allow-spec-token';
const DENIED = process.platform === 'win32' ? 'C:\\Windows' : '/etc';

let app: FastifyInstance;
let tmp: string;
let home: string;
const requests: Array<{ method: string; path: string; body: unknown }> = [];
const savedEnv = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] };

async function bridge(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  if (url.pathname === '/auth/challenge') {
    const mac = challengeMac(TOKEN, url.searchParams.get('nonce') ?? '');
    return new Response(JSON.stringify({ mac }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  const method = (init?.method ?? 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE';
  const body = typeof init?.body === 'string' ? init.body : undefined;
  requests.push({ method, path: url.pathname + url.search, body: body && JSON.parse(body) });
  const res = await app.inject({
    method,
    url: url.pathname + url.search,
    headers: { ...(init?.headers as Record<string, string>), host: '127.0.0.1:7432' },
    ...(body !== undefined ? { payload: body } : {}),
  });
  return new Response(res.statusCode === 204 ? null : res.body, {
    status: res.statusCode,
    headers: { 'content-type': 'application/json' },
  });
}

const mockExit = vi.spyOn(process, 'exit').mockImplementation(() => {
  throw new Error('process.exit called');
});
const logs: string[] = [];
const errors: string[] = [];
const originalLog = console.log;
const originalError = console.error;

async function run(args: string[]): Promise<void> {
  const program = createProgram();
  program.exitOverride();
  await program.parseAsync(['node', 'syncvault', ...args]);
}

async function runFails(args: string[]): Promise<void> {
  await expect(run(args)).rejects.toThrow(/process\.exit|commander/);
}

function storedRoots(): string[] | null {
  const raw = app.repos.settings.get('file_path_allowed_roots');
  return raw === null ? null : (JSON.parse(raw) as string[]);
}

function dir(...parts: string[]): string {
  const p = join(tmp, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
}

beforeEach(async () => {
  app = await createTestServer();
  tmp = mkdtempSync(join(tmpdir(), 'sv-cli-allow-'));
  // A fake profile, so the computed defaults are known: Documents + Pictures.
  home = dir('home');
  dir('home', 'Documents');
  dir('home', 'Pictures');
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  // Nothing stored: the service answers with the computed defaults.
  app.repos.settings.delete('file_path_allowed_roots');
  requests.length = 0;
  logs.length = 0;
  errors.length = 0;
  mockExit.mockClear();
  process.env['SYNCVAULT_TOKEN'] = TOKEN;
  vi.stubGlobal('fetch', vi.fn(bridge));
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => errors.push(a.map(String).join(' '));
  cliPrompt.interactive = () => false;
  cliPrompt.ask = () => Promise.reject(new Error('no prompt expected'));
});

afterEach(async () => {
  console.log = originalLog;
  console.error = originalError;
  delete process.env['SYNCVAULT_TOKEN'];
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.unstubAllGlobals();
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

const defaults = (): string[] => [join(home, 'Documents'), join(home, 'Pictures')];

// ── allow ────────────────────────────────────────────────────────────────

describe('syncvault allow', () => {
  it('PUTs the FULL effective list: the computed defaults stay, the folder is appended', async () => {
    const extra = dir('data');
    await run(['allow', extra]);

    expect(storedRoots()).toEqual([...defaults(), extra]);
    const put = requests.filter((r) => r.method === 'PUT');
    expect(put).toHaveLength(1);
    expect(put[0]?.body).toEqual({ roots: [...defaults(), extra] });
    // Membership was asked, not decided locally.
    expect(requests.some((r) => r.path === '/api/settings/allowed-roots/check')).toBe(true);
    expect(logs.join('\n')).toContain(extra);
  });

  it('adds several folders in one PUT and keeps a stored list', async () => {
    const a = dir('a');
    const b = dir('b');
    await run(['allow', a]);
    await run(['allow', b, a]);
    expect(storedRoots()).toEqual([...defaults(), a, b]);
  });

  it('writes nothing for a folder the list already covers', async () => {
    await run(['allow', dir('home', 'Documents', 'sub')]);
    expect(requests.some((r) => r.method === 'PUT')).toBe(false);
    expect(storedRoots()).toBeNull();
    expect(logs.join('\n')).toMatch(/already allowed/i);
  });

  it('refuses a denied folder with the server reason and writes nothing', async () => {
    const extra = dir('ok');
    await runFails(['allow', extra, DENIED]);
    expect(mockExit).toHaveBeenCalledWith(1);
    expect(requests.some((r) => r.method === 'PUT')).toBe(false);
    expect(storedRoots()).toBeNull();
    const out = errors.join('\n');
    expect(out).toContain(DENIED);
    expect(out).toContain('protected');
  });

  it('names service grant as the second step (NTFS rights are separate)', async () => {
    const extra = dir('data');
    await run(['allow', extra]);
    expect([...logs, ...errors].join('\n')).toContain(`syncvault service grant "${extra}"`);
  });

  it('without folders and without --list it refuses', async () => {
    await runFails(['allow']);
    expect(requests.some((r) => r.method === 'PUT')).toBe(false);
  });
});

describe('syncvault allow --list', () => {
  it('prints the computed defaults and says nothing is stored', async () => {
    await run(['allow', '--list']);
    const out = logs.join('\n');
    for (const root of defaults()) expect(out).toContain(root);
    expect(out).toMatch(/default/i);
    expect(requests.some((r) => r.method !== 'GET')).toBe(false);
  });

  it('says "stored" once a list was saved', async () => {
    const extra = dir('data');
    await run(['allow', extra]);
    logs.length = 0;
    await run(['allow', '--list']);
    const out = logs.join('\n');
    expect(out).toContain(extra);
    expect(out).toMatch(/stored/i);
    expect(out).not.toMatch(/default/i);
  });
});

// ── disallow ─────────────────────────────────────────────────────────────

describe('syncvault disallow', () => {
  it('removes only the named entry and keeps the rest (defaults included)', async () => {
    const extra = dir('data');
    await run(['allow', extra]);
    await run(['disallow', join(home, 'Pictures')]);
    expect(storedRoots()).toEqual([join(home, 'Documents'), extra]);
  });

  it('refuses a folder that is not an entry of the list and writes nothing', async () => {
    await runFails(['disallow', dir('elsewhere')]);
    expect(mockExit).toHaveBeenCalledWith(1);
    expect(requests.some((r) => r.method === 'PUT')).toBe(false);
    expect(storedRoots()).toBeNull();
  });
});

// ── run <job> ────────────────────────────────────────────────────────────

async function createJob(name: string): Promise<string> {
  // Folders inside the default list, so the job is valid.
  const base = `${name}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    payload: {
      name,
      type: 'backup',
      source: { type: 'local', path: dir('home', 'Documents', base, 'src') },
      destination: { type: 'local', path: dir('home', 'Documents', base, 'dst') },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ data: { id: string } }>().data.id;
}

describe('syncvault run <job>', () => {
  it('runs a job named by its exact name', async () => {
    const id = await createJob('Nightly');
    await run(['run', 'Nightly']);
    expect(requests.some((r) => r.method === 'POST' && r.path === `/api/jobs/${id}/run`)).toBe(
      true,
    );
  });

  it('runs a job named by a unique id prefix', async () => {
    const id = await createJob('Prefix');
    await run(['run', id.slice(0, 8)]);
    expect(requests.some((r) => r.method === 'POST' && r.path === `/api/jobs/${id}/run`)).toBe(
      true,
    );
  });

  it('refuses a name two jobs share and starts nothing', async () => {
    await createJob('Dup');
    await createJob('Dup');
    await runFails(['run', 'Dup']);
    expect(requests.some((r) => r.method === 'POST' && r.path.endsWith('/run'))).toBe(false);
    expect(errors.join('\n')).toMatch(/matches 2 jobs/);
  });
});
