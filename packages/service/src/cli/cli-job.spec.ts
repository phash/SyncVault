// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP5): `syncvault job add|remove|set|show`,
// `workflow remove` and `import --replace`.
// ---------------------------------------------------------------------------
// Admins on a server without a logged-in user had `list`, `run`, `export` and
// `import` only: deleting worked in the GUI, creating through a hand-built
// import file. Every command here goes through `apiFetch` (token + identity
// check). `fetch` is bridged to a REAL test server (`app.inject`), so the
// bodies the CLI sends are judged by the real routes and schemas — a partial
// body that drops fields, or a default that the schema refuses, shows up here.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  JobType,
  NEW_JOB_DEFAULTS,
  newJobDeleteOrphans,
  newJobFilters,
  triggersForWatchEvents,
} from '@syncvault/core';
import { createProgram, cliPrompt } from './cli.js';
import { hasUnsafeChars } from './safe-text.js';
import { createTestServer } from '../test-helpers.js';
import { challengeMac } from '../auth.js';

const TOKEN = 'cli-job-spec-token';

let app: FastifyInstance;
let tmp: string;
const requests: Array<{ method: string; path: string; body: unknown }> = [];

/** `fetch` → the test server; answers the identity challenge like the service. */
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

interface StoredJob {
  id: string;
  name: string;
  description: string;
  type: string;
  enabled: boolean;
  source: { type: string; path: string };
  destination: { type: string; path: string };
  triggers: Array<{ type: string; cron?: string }>;
  filters: Record<string, unknown>;
  options: { conflictStrategy: string; deleteOrphans: boolean; verifyIntegrity?: boolean };
  createdAt: unknown;
  updatedAt: unknown;
}

async function jobs(): Promise<StoredJob[]> {
  const res = await app.inject({ method: 'GET', url: '/api/jobs' });
  return res.json<{ data: StoredJob[] }>().data;
}

/** A folder pair inside the test allowlist (the temp dir). */
function folders(name: string): { src: string; dst: string } {
  const src = join(tmp, `${name}-src`);
  const dst = join(tmp, `${name}-dst`);
  mkdirSync(src, { recursive: true });
  mkdirSync(dst, { recursive: true });
  return { src, dst };
}

async function createJob(name: string, extra: Record<string, unknown> = {}): Promise<StoredJob> {
  const { src, dst } = folders(`${name}-${Math.random().toString(36).slice(2, 8)}`);
  const res = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    payload: {
      name,
      type: 'sync-one',
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      options: { conflictStrategy: 'source-wins', deleteOrphans: true, verifyIntegrity: true },
      description: 'kept',
      filters: { exclude: ['*.tmp'] },
      triggers: [{ type: 'schedule', cron: '0 4 * * *' }, { type: 'system-start' }],
      ...extra,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ data: StoredJob }>().data;
}

beforeEach(async () => {
  app = await createTestServer();
  tmp = mkdtempSync(join(tmpdir(), 'sv-cli-job-'));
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
  vi.unstubAllGlobals();
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

// ── job add ─────────────────────────────────────────────────────────────

describe('syncvault job add', () => {
  it('creates a job with the SAME defaults as the app builder (core NEW_JOB_DEFAULTS)', async () => {
    const { src, dst } = folders('add');
    await run(['job', 'add', '--name', 'Docs', '--source', src, '--dest', dst]);

    const [job] = await jobs();
    expect(job).toBeDefined();
    if (job === undefined) return;
    expect(job.type).toBe(NEW_JOB_DEFAULTS.type);
    expect(job.enabled).toBe(true);
    expect(job.source).toEqual({ type: 'local', path: src });
    expect(job.destination).toEqual({ type: 'local', path: dst });
    expect(job.options.conflictStrategy).toBe(NEW_JOB_DEFAULTS.conflictStrategy);
    expect(job.options.deleteOrphans).toBe(newJobDeleteOrphans(NEW_JOB_DEFAULTS.type));
    expect(job.filters).toEqual(newJobFilters(NEW_JOB_DEFAULTS.type));
    expect(job.triggers).toEqual(triggersForWatchEvents(NEW_JOB_DEFAULTS.watchEvents));
    expect(logs.join('\n')).toContain(job.id);
  });

  it('--type sync-one is a mirror (deletes orphans) unless --no-delete-orphans', async () => {
    const a = folders('mirror');
    await run([
      'job',
      'add',
      '--name',
      'M',
      '--source',
      a.src,
      '--dest',
      a.dst,
      '--type',
      'sync-one',
    ]);
    const b = folders('nodel');
    await run([
      'job',
      'add',
      '--name',
      'N',
      '--source',
      b.src,
      '--dest',
      b.dst,
      '--type',
      'sync-one',
      '--no-delete-orphans',
    ]);
    const byName = new Map((await jobs()).map((j) => [j.name, j]));
    expect(byName.get('M')?.options.deleteOrphans).toBe(true);
    expect(byName.get('M')?.filters).toEqual(newJobFilters(JobType.SyncOne));
    expect(byName.get('N')?.options.deleteOrphans).toBe(false);
  });

  it('--cron, --disabled and --conflict reach the stored job', async () => {
    const { src, dst } = folders('cron');
    await run([
      'job',
      'add',
      '--name',
      'Nightly',
      '--source',
      src,
      '--dest',
      dst,
      '--cron',
      '0 1 * * *',
      '--disabled',
      '--conflict',
      'source-wins',
    ]);
    const [job] = await jobs();
    expect(job?.triggers).toEqual([{ type: 'schedule', cron: '0 1 * * *' }]);
    expect(job?.enabled).toBe(false);
    expect(job?.options.conflictStrategy).toBe('source-wins');
  });

  it('refuses a cron the scheduler cannot run before anything is sent', async () => {
    const { src, dst } = folders('badcron');
    await runFails([
      'job',
      'add',
      '--name',
      'X',
      '--source',
      src,
      '--dest',
      dst,
      '--cron',
      '99 * * *',
    ]);
    expect(mockExit).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toMatch(/cron/i);
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('refuses an unknown --type', async () => {
    const { src, dst } = folders('badtype');
    await runFails([
      'job',
      'add',
      '--name',
      'X',
      '--source',
      src,
      '--dest',
      dst,
      '--type',
      'mirror',
    ]);
    expect(await jobs()).toHaveLength(0);
  });

  it('prints the server refusal (nested-sync-roots) and exits non-zero', async () => {
    const { src } = folders('nested');
    await runFails(['job', 'add', '--name', 'X', '--source', src, '--dest', join(src, 'inner')]);
    expect(mockExit).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toContain('nested-sync-roots');
    expect(await jobs()).toHaveLength(0);
  });

  // Review C1/D1: without --cron the job watched its source — on a share
  // that never runs. Refused before anything is sent, with the fix to type.
  it('refuses a UNC --source without --cron and names the --cron fix', async () => {
    await runFails([
      'job',
      'add',
      '--name',
      'NAS',
      '--source',
      '\\\\nas\\daten',
      '--dest',
      '/tmp/sv-c1-dst',
    ]);
    expect(mockExit).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toContain('--cron "0 1 * * *"');
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('warns with the grant hint when a folder is not in the service allowlist', async () => {
    await run([
      'job',
      'add',
      '--name',
      'Outside',
      '--source',
      '/opt/sv-wp5-not-allowed-src',
      '--dest',
      '/opt/sv-wp5-not-allowed-dst',
    ]);
    expect(await jobs()).toHaveLength(1);
    const out = [...logs, ...errors].join('\n');
    expect(out).toContain('/opt/sv-wp5-not-allowed-src');
    // WP5b: both steps as exact commands — SyncVault's list AND the NTFS rights.
    expect(out).toContain('syncvault allow "/opt/sv-wp5-not-allowed-src"');
    expect(out).toContain('syncvault service grant "/opt/sv-wp5-not-allowed-src"');
  });
});

// ── job remove / workflow remove ─────────────────────────────────────────

describe('syncvault job remove', () => {
  it('refuses on a non-interactive console without --yes, and deletes nothing', async () => {
    const job = await createJob('Gone');
    await runFails(['job', 'remove', job.id]);
    expect(mockExit).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toContain('--yes');
    expect(await jobs()).toHaveLength(1);
  });

  it('removes by exact name with --yes', async () => {
    await createJob('Gone');
    await run(['job', 'remove', 'Gone', '--yes']);
    expect(await jobs()).toHaveLength(0);
  });

  it('removes by the 8-character id `list` shows', async () => {
    const job = await createJob('Short');
    await run(['job', 'remove', job.id.slice(0, 8), '--yes']);
    expect(await jobs()).toHaveLength(0);
  });

  it('refuses an ambiguous name and lists the ids', async () => {
    const a = await createJob('Twin');
    const b = await createJob('Twin');
    await runFails(['job', 'remove', 'Twin', '--yes']);
    const out = errors.join('\n');
    expect(out).toContain(a.id);
    expect(out).toContain(b.id);
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false);
    expect(await jobs()).toHaveLength(2);
  });

  it('says so when nothing matches', async () => {
    await runFails(['job', 'remove', 'nope', '--yes']);
    expect(errors.join('\n')).toMatch(/no job/i);
  });

  it('asks interactively: y removes, anything else keeps', async () => {
    await createJob('Ask');
    cliPrompt.interactive = () => true;
    cliPrompt.ask = () => Promise.resolve('n');
    await runFails(['job', 'remove', 'Ask']);
    expect(await jobs()).toHaveLength(1);

    cliPrompt.ask = () => Promise.resolve('y');
    await run(['job', 'remove', 'Ask']);
    expect(await jobs()).toHaveLength(0);
  });
});

// Review B6 (pre-0.12.0): DELETE without keepUndo deletes the entry's undo
// trash — the prompt said nothing about it. It says so (with the count the
// service reports) and `--keep-undo` keeps the trash.
// Security review S3: a name from the database is printed escaped — an ESC /
// CR / bidi sequence in a job name cannot rewrite the question.
describe('job remove — the name in the question (S3)', () => {
  it('shows control characters in the name escaped, never raw', async () => {
    const job = await createJob('Plain');
    app.repos.jobs.update(job.id, { name: 'Harmlos\u001b[2K\rAlles löschen\u202e' });
    const questions: string[] = [];
    cliPrompt.interactive = () => true;
    cliPrompt.ask = (q) => {
      questions.push(q);
      return Promise.resolve('n');
    };
    await runFails(['job', 'remove', job.id]);
    expect(questions[0]).toContain('"Harmlos\\u001b[2K\\u000dAlles löschen\\u202e"');
    expect(hasUnsafeChars(questions[0] ?? '')).toBe(false);
  });
});

describe('job remove — the undo trash (review B6)', () => {
  function trash(jobId: string, files: number): void {
    const run = app.repos.runs.create({ jobId });
    for (let i = 0; i < files; i++) {
      app.repos.undo.create({
        runId: run.id,
        originalPath: `/orig/f-${i}.txt`,
        backupPath: `/backup/f-${i}.txt`,
        action: 'overwrite',
        size: 1,
        expiresAt: Date.now() + 60_000,
      });
    }
  }

  it('names the undo trash and its file count in the question', async () => {
    const job = await createJob('Trash');
    trash(job.id, 3);
    const questions: string[] = [];
    cliPrompt.interactive = () => true;
    cliPrompt.ask = (q) => {
      questions.push(q);
      return Promise.resolve('n');
    };
    await runFails(['job', 'remove', 'Trash']);
    expect(questions[0]).toMatch(/undo trash \(3 files\) is deleted too/);
    expect(questions[0]).toContain('--keep-undo');
  });

  it('names the undo trash without a count when there is none to report', async () => {
    await createJob('NoTrash');
    const questions: string[] = [];
    cliPrompt.interactive = () => true;
    cliPrompt.ask = (q) => {
      questions.push(q);
      return Promise.resolve('n');
    };
    await runFails(['job', 'remove', 'NoTrash']);
    expect(questions[0]).toMatch(/its undo trash is deleted too/);
  });

  it('deletes the trash by default and says so with --yes', async () => {
    const job = await createJob('Bye');
    trash(job.id, 2);
    await run(['job', 'remove', 'Bye', '--yes']);
    const del = requests.find((r) => r.method === 'DELETE');
    expect(del?.path).toBe(`/api/jobs/${job.id}`);
    expect(logs.join('\n')).toMatch(/undo trash \(2 files\) deleted/);
  });

  it('--keep-undo keeps the trash (keepUndo=true) and asks accordingly', async () => {
    const job = await createJob('Keep');
    trash(job.id, 2);
    const questions: string[] = [];
    cliPrompt.interactive = () => true;
    cliPrompt.ask = (q) => {
      questions.push(q);
      return Promise.resolve('y');
    };
    await run(['job', 'remove', 'Keep', '--keep-undo']);
    expect(questions[0]).toMatch(/undo trash \(2 files\) is kept/);
    const del = requests.find((r) => r.method === 'DELETE');
    expect(del?.path).toBe(`/api/jobs/${job.id}?keepUndo=true`);
  });

  it('workflow remove takes --keep-undo too', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: {
        name: 'KeepFlow',
        steps: [{ id: 's1', type: 'source', config: { path: tmp } }],
        edges: [],
        triggers: [],
      },
    });
    const id = res.json<{ data: { id: string } }>().data.id;
    await run(['workflow', 'remove', 'KeepFlow', '--yes', '--keep-undo']);
    expect(requests.find((r) => r.method === 'DELETE')?.path).toBe(
      `/api/workflows/${id}?keepUndo=true`,
    );
  });
});

describe('syncvault workflow remove', () => {
  it('removes a workflow by name with --yes, refuses without on a non-TTY', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: {
        name: 'Flow',
        steps: [{ id: 's1', type: 'source', config: { path: tmp } }],
        edges: [],
        triggers: [],
      },
    });
    expect(res.statusCode, res.body).toBe(201);

    await runFails(['workflow', 'remove', 'Flow']);
    const list = await app.inject({ method: 'GET', url: '/api/workflows' });
    expect(list.json<{ data: unknown[] }>().data).toHaveLength(1);

    await run(['workflow', 'remove', 'Flow', '--yes']);
    const after = await app.inject({ method: 'GET', url: '/api/workflows' });
    expect(after.json<{ data: unknown[] }>().data).toHaveLength(0);
  });
});

// ── workflow set (round 4, U9) ───────────────────────────────────────────
// The "not done" text of a foreign migration says how to switch entries on;
// workflows had no CLI command for it.

describe('syncvault workflow set', () => {
  async function createWorkflow(name: string, enabled: boolean): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: {
        name,
        steps: [{ id: 's1', type: 'source', config: { path: tmp } }],
        edges: [],
        triggers: [],
        enabled,
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<{ data: { id: string } }>().data.id;
  }
  async function stored(id: string): Promise<Record<string, unknown>> {
    const res = await app.inject({ method: 'GET', url: `/api/workflows/${id}` });
    return res.json<{ data: Record<string, unknown> }>().data;
  }

  it('--enabled true switches a workflow on with a PATCH of that field only', async () => {
    const id = await createWorkflow('Aus', false);
    const before = await stored(id);
    requests.length = 0;
    await run(['workflow', 'set', 'Aus', '--enabled', 'true']);
    const patch = requests.find((r) => r.method === 'PATCH');
    expect(patch?.path).toBe(`/api/workflows/${id}`);
    expect(patch?.body).toEqual({ enabled: true });
    const after = await stored(id);
    expect(after['enabled']).toBe(true);
    expect(after['steps']).toEqual(before['steps']);
  });

  it('--enabled false switches it off; a bad value or no change is refused', async () => {
    const id = await createWorkflow('An', true);
    await run(['workflow', 'set', id, '--enabled', 'false']);
    expect((await stored(id))['enabled']).toBe(false);
    requests.length = 0;
    await runFails(['workflow', 'set', 'An', '--enabled', 'maybe']);
    await runFails(['workflow', 'set', 'An']);
    expect(requests.some((r) => r.method === 'PATCH')).toBe(false);
  });
});

// ── job set ──────────────────────────────────────────────────────────────

describe('syncvault job set', () => {
  /** Everything but the fields the command changed. */
  function unchanged(job: StoredJob, ...changed: Array<keyof StoredJob>): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...job };
    for (const k of [...changed, 'updatedAt' as const]) delete copy[k];
    return copy;
  }

  it('--enabled false changes enabled only — no other field is dropped', async () => {
    const before = await createJob('Keep');
    await run(['job', 'set', 'Keep', '--enabled', 'false']);
    const [after] = await jobs();
    expect(after?.enabled).toBe(false);
    expect(after && unchanged(after, 'enabled')).toEqual(unchanged(before, 'enabled'));
  });

  it('--cron replaces the schedule and keeps the other triggers', async () => {
    const before = await createJob('Cron');
    await run(['job', 'set', before.id, '--cron', '30 1 * * *']);
    const [after] = await jobs();
    expect(after?.triggers).toEqual([
      { type: 'schedule', cron: '30 1 * * *' },
      { type: 'system-start' },
    ]);
    expect(after && unchanged(after, 'triggers')).toEqual(unchanged(before, 'triggers'));
  });

  it('--name renames', async () => {
    await createJob('Old');
    await run(['job', 'set', 'Old', '--name', 'New']);
    expect((await jobs())[0]?.name).toBe('New');
  });

  // Round 3, T2: grants and readiness count switched-on entries only, so a
  // job switched on later must say what its folders still need.
  it('--enabled true names what the folders still need (allow + service grant)', async () => {
    await run([
      'job',
      'add',
      '--name',
      'Later',
      '--source',
      '/opt/sv-t2-later-src',
      '--dest',
      '/opt/sv-t2-later-dst',
      '--disabled',
    ]);
    logs.length = 0;
    errors.length = 0;
    await run(['job', 'set', 'Later', '--enabled', 'true']);
    expect((await jobs())[0]?.enabled).toBe(true);
    const out = [...logs, ...errors].join('\n');
    expect(out).toContain('syncvault allow "/opt/sv-t2-later-src"');
    expect(out).toContain('syncvault service grant "/opt/sv-t2-later-dst"');
  });

  it('--enabled false checks no folders', async () => {
    await createJob('Off');
    requests.length = 0;
    await run(['job', 'set', 'Off', '--enabled', 'false']);
    expect(requests.some((r) => r.path.includes('allowed-roots/check'))).toBe(false);
  });

  it('refuses a bad --enabled value and a set without any change', async () => {
    await createJob('Bad');
    await runFails(['job', 'set', 'Bad', '--enabled', 'maybe']);
    await runFails(['job', 'set', 'Bad']);
    expect(requests.some((r) => r.method === 'PUT')).toBe(false);
  });
});

// ── job show ─────────────────────────────────────────────────────────────

describe('syncvault job show', () => {
  it('prints the job as JSON', async () => {
    const job = await createJob('Shown');
    await run(['job', 'show', 'Shown']);
    const printed = JSON.parse(logs.join('\n')) as StoredJob;
    expect(printed.id).toBe(job.id);
    expect(printed.options.verifyIntegrity).toBe(true);
  });
});

// ── import --replace ─────────────────────────────────────────────────────

describe('syncvault import --replace', () => {
  function importFile(entries: unknown[]): string {
    const file = join(tmp, 'import.json');
    writeFileSync(file, JSON.stringify({ formatVersion: 1, jobs: entries, workflows: [] }));
    return file;
  }

  function entryFor(job: StoredJob, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      name: job.name,
      type: 'backup',
      source: job.source,
      destination: job.destination,
      options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
      triggers: [{ type: 'schedule', cron: '0 5 * * *' }],
      ...over,
    };
  }

  it('replaces an existing job in place: same id, the file decides every field', async () => {
    const before = await createJob('Replace me');
    await run(['import', importFile([entryFor(before)]), '--replace']);

    const all = await jobs();
    expect(all).toHaveLength(1);
    const after = all[0];
    expect(after?.id).toBe(before.id);
    expect(after?.type).toBe('backup');
    expect(after?.triggers).toEqual([{ type: 'schedule', cron: '0 5 * * *' }]);
    // Absent in the file → the create defaults, not the old values.
    expect(after?.description).toBe('');
    expect(after?.filters).toEqual({});
    expect(after?.options.verifyIntegrity).toBe(false);
    expect(logs.join('\n')).toMatch(/1 replaced/);
  });

  it('is refused for a job that is running, and changes nothing', async () => {
    const before = await createJob('Busy');
    vi.spyOn(app.syncEngine, 'getRunningJobs').mockReturnValue([before.id]);

    await runFails(['import', importFile([entryFor(before)]), '--replace']);

    expect(mockExit).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toMatch(/running/);
    const [after] = await jobs();
    expect(after?.type).toBe('sync-one');
  });

  it('still creates entries whose name is new', async () => {
    const { src, dst } = folders('fresh');
    const file = importFile([
      {
        name: 'Fresh',
        type: 'backup',
        source: { type: 'local', path: src },
        destination: { type: 'local', path: dst },
        options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
      },
    ]);
    await run(['import', file, '--replace']);
    expect((await jobs()).map((j) => j.name)).toEqual(['Fresh']);
  });

  it('prints the watch-on-network-share refusal for an entry that watches a share (review C1)', async () => {
    const file = importFile([
      {
        name: 'Share watch',
        type: 'backup',
        source: { type: 'local', path: '\\\\nas\\daten' },
        destination: { type: 'local', path: '/tmp/sv-c1-imp' },
        options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
        triggers: [{ type: 'file-watcher' }],
      },
    ]);
    await runFails(['import', file]);
    expect(errors.join('\n')).toContain('watch-on-network-share');
    expect(await jobs()).toHaveLength(0);
  });

  it('refuses to guess when the name exists twice in the service', async () => {
    const a = await createJob('Twin');
    await createJob('Twin');
    await runFails(['import', importFile([entryFor(a)]), '--replace']);
    expect(requests.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('cannot be combined with --allow-duplicates', async () => {
    const before = await createJob('Both');
    await runFails(['import', importFile([entryFor(before)]), '--replace', '--allow-duplicates']);
    expect(requests.some((r) => r.method !== 'GET')).toBe(false);
  });
});

// ── completion ───────────────────────────────────────────────────────────

describe('completion lists the new commands', () => {
  for (const shell of ['bash', 'zsh', 'powershell']) {
    it(shell, async () => {
      await run(['completion', shell]);
      const out = logs.join('\n');
      for (const cmd of ['job', 'workflow', 'backup', 'restore', 'allow', 'disallow']) {
        expect(out).toContain(cmd);
      }
      if (shell !== 'powershell') expect(out).toMatch(/add.*remove.*set.*show/);
    });
  }
});
