// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP7): `service install` takes over the desktop
// app's jobs and workflows.
// ---------------------------------------------------------------------------
// The app database is a REAL one (createDatabase + the core repositories),
// read without being written. The import goes through `fetch` bridged to a
// REAL test server, so every body is judged by the real routes and schemas.

import { SecurityUnreadableError } from '../windows-acl.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import {
  ConflictStrategy,
  JobType,
  TriggerType,
  createDatabase,
  JobRepository,
  LATEST_SCHEMA_VERSION,
  SettingsRepository,
  WorkflowRepository,
  RunRepository,
} from '@syncvault/core';
import {
  chooseDesktopMigration,
  cliPrompt,
  foreignMigrationStep,
  foreignDbOnNetworkPath,
  foreignDbImport,
  importFileFactsScript,
  importFolderStrangers,
  isForeignImportPath,
  machineProgramData,
  migrateDesktopConfig,
  readDesktopDbCopy,
  type MigrationResult,
} from './cli.js';
import { DesktopDbError, readDesktopConfig, leftBehindLines } from './desktop-migration.js';
import { hasUnsafeChars } from './safe-text.js';
import { createTestServer } from '../test-helpers.js';
import { challengeMac } from '../auth.js';

const TOKEN = 'cli-migrate-spec-token';

let app: FastifyInstance;
let tmp: string;
const requests: Array<{ method: string; path: string; body: unknown }> = [];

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

vi.spyOn(process, 'exit').mockImplementation(() => {
  throw new Error('process.exit called');
});
const logs: string[] = [];
const errors: string[] = [];
const originalLog = console.log;
const originalError = console.error;

function dir(name: string): string {
  const p = join(tmp, name);
  mkdirSync(p, { recursive: true });
  return p;
}

const savedImport = { ...foreignDbImport };
afterEach(() => {
  Object.assign(foreignDbImport, savedImport);
});

/** The import folder, stood in below the temp dir; returns its path. */
function useImportDir(over: Partial<typeof foreignDbImport> = {}): string {
  Object.assign(foreignDbImport, {
    programData: () => dir('programdata'),
    prepare: (d: string) => mkdirSync(d, { recursive: true }),
    facts: async () => ({ adminOwned: true, reparsePoint: false }),
    win32: false,
    ...over,
  });
  return join(tmp, 'programdata', 'SyncVault-import');
}

/** A foreign app database copied into the (stood-in) import folder. */
function importDb(fill: (db: Database.Database) => void = () => undefined): string {
  const file = join(useImportDir(), 'fremd.db');
  mkdirSync(join(file, '..'), { recursive: true });
  const db = createDatabase(file);
  try {
    fill(db);
  } finally {
    db.close();
  }
  return file;
}

/** A desktop app database as the app writes it: real schema, real repositories. */
function appDb(fill: (db: Database.Database) => void): string {
  const appDir = dir('appdata');
  const file = join(appDir, 'syncvault.db');
  const db = createDatabase(file);
  try {
    fill(db);
  } finally {
    db.close();
  }
  return file;
}

function localJob(name: string, src: string, dst: string) {
  return {
    name,
    description: 'from the app',
    type: JobType.Backup,
    source: { type: 'local' as const, path: src },
    destination: { type: 'local' as const, path: dst },
    triggers: [{ type: TriggerType.Schedule, cron: '0 2 * * *' }],
    filters: { exclude: ['*.tmp'] },
    options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
    enabled: true,
  };
}

function sha(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function serviceJobs(): Promise<Array<Record<string, unknown>>> {
  const res = await app.inject({ method: 'GET', url: '/api/jobs' });
  return res.json<{ data: Array<Record<string, unknown>> }>().data;
}

async function serviceWorkflows(): Promise<Array<Record<string, unknown>>> {
  const res = await app.inject({ method: 'GET', url: '/api/workflows' });
  return res.json<{ data: Array<Record<string, unknown>> }>().data;
}

beforeEach(async () => {
  app = await createTestServer();
  tmp = mkdtempSync(join(tmpdir(), 'sv-cli-migrate-'));
  requests.length = 0;
  logs.length = 0;
  errors.length = 0;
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

describe('readDesktopConfig — the app database is only read', () => {
  it('returns jobs, workflows, the stored allowlist and what stays behind', () => {
    const src = dir('docs');
    const dst = dir('backup');
    const root = dir('granted');
    const file = appDb((db) => {
      const job = new JobRepository(db).create(localJob('Dokumente', src, dst));
      new WorkflowRepository(db).create({
        name: 'Sicherung',
        description: '',
        steps: [
          { id: 's1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
          { id: 'd1', type: 'destination', config: { path: dst }, retryCount: 0, retryDelayMs: 0 },
        ],
        edges: [{ id: 'e1', from: 's1', to: 'd1', condition: 'always' }],
        triggers: [],
        enabled: true,
      });
      new SettingsRepository(db).set('file_path_allowed_roots', JSON.stringify([root]));
      new RunRepository(db).create({ jobId: job.id });
    });

    const config = readDesktopConfig(file);

    expect(config.jobs.map((j) => j.name)).toEqual(['Dokumente']);
    expect(config.workflows.map((w) => w.name)).toEqual(['Sicherung']);
    expect(config.allowedRoots).toEqual([root]);
    expect(config.leftBehind.runs).toBe(1);
    expect(leftBehindLines(config).join('\n')).toContain('run history (1 run(s))');
  });

  // Review D7: shares and their passwords are not migrated (a DPAPI blob is
  // the app user's, unreadable for the service) — the summary says that the
  // jobs on a share need the share registered in the SERVICE.
  it('names the network shares the migrated jobs use: to be registered in the service', () => {
    const lines = leftBehindLines({
      dbPath: 'C:\\Users\\m\\syncvault.db',
      jobs: [
        localJob('NAS', 'D:\\praxisdaten', '\\\\NAS\\backup\\praxis') as never,
        localJob('Lokal', 'D:\\a', 'D:\\b') as never,
      ],
      workflows: [],
      allowedRoots: [],
      effectiveRoots: [],
      leftBehind: { runs: 0, undoItems: 0, backupArtifacts: 0 },
    }).join('\n');
    expect(lines).toContain('\\\\NAS\\backup');
    expect(lines).toMatch(/registered in the service/i);
    expect(lines).toMatch(/not taken over/i);
    expect(
      leftBehindLines({
        dbPath: 'x',
        jobs: [localJob('Lokal', 'D:\\a', 'D:\\b') as never],
        workflows: [],
        allowedRoots: [],
        effectiveRoots: [],
        leftBehind: { runs: 0, undoItems: 0, backupArtifacts: 0 },
      }).join('\n'),
    ).not.toMatch(/network share/i);
  });

  it('never writes the app database: same bytes, no new files beside it', () => {
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('A', dir('a'), dir('b')));
    });
    const before = sha(file);
    const listing = readdirSync(join(tmp, 'appdata')).sort();

    readDesktopConfig(file);

    expect(sha(file)).toBe(before);
    expect(readdirSync(join(tmp, 'appdata')).sort()).toEqual(listing);
  });

  it('refuses a missing file, a foreign database and a newer schema', () => {
    expect(() => readDesktopConfig(join(tmp, 'nope.db'))).toThrow(DesktopDbError);

    const foreign = join(tmp, 'foreign.db');
    const f = new Database(foreign);
    f.exec('CREATE TABLE t (x)');
    f.close();
    try {
      readDesktopConfig(foreign);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DesktopDbError);
      expect((err as DesktopDbError).reason).toBe('not-a-syncvault-db');
    }

    const file = appDb(() => undefined);
    const db = new Database(file);
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(LATEST_SCHEMA_VERSION + 1);
    db.close();
    try {
      readDesktopConfig(file);
      expect.unreachable();
    } catch (err) {
      expect((err as DesktopDbError).reason).toBe('schema-too-new');
    }
  });
});

describe('migrateDesktopConfig — through the real service API', () => {
  it('creates the jobs and workflows the real routes accept, unchanged', async () => {
    const src = dir('docs');
    const dst = dir('backup');
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('Dokumente', src, dst));
      new WorkflowRepository(db).create({
        name: 'Sicherung',
        description: 'nightly',
        steps: [
          { id: 's1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
          { id: 'd1', type: 'destination', config: { path: dst }, retryCount: 0, retryDelayMs: 0 },
        ],
        edges: [{ id: 'e1', from: 's1', to: 'd1', condition: 'always' }],
        triggers: [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
        enabled: true,
      });
    });

    const result = await migrateDesktopConfig(readDesktopConfig(file));

    expect(result.jobs).toEqual({ imported: 1, skipped: 0, failed: 0 });
    expect(result.workflows).toEqual({ imported: 1, skipped: 0, failed: 0 });
    const [job] = await serviceJobs();
    expect(job).toMatchObject({
      name: 'Dokumente',
      description: 'from the app',
      type: 'backup',
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
      filters: { exclude: ['*.tmp'] },
      options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
      enabled: true,
    });
    const [wf] = await serviceWorkflows();
    expect(wf).toMatchObject({
      name: 'Sicherung',
      description: 'nightly',
      edges: [{ id: 'e1', from: 's1', to: 'd1', condition: 'always' }],
      triggers: [{ type: 'schedule', cron: '0 3 * * *' }],
    });
    // Only the create API was used for the entries — no PUT over a job.
    expect(requests.filter((r) => r.method === 'PUT' && r.path.startsWith('/api/jobs'))).toEqual(
      [],
    );
  });

  it('skips a name the service already has, and reports a job it refuses', async () => {
    const src = dir('docs');
    const dst = dir('backup');
    await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: localJob('Dokumente', src, dst),
    });
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('Dokumente', src, dst));
      // A job of a removed adapter (FTP) reads as `unsupported`: the service refuses it.
      db.prepare(
        `INSERT INTO jobs (id, name, description, type, source, destination, triggers, filters,
           options, enabled, created_at, updated_at)
         VALUES ('ftp1', 'Alt-FTP', '', 'backup', ?, ?, '[]', '{}', ?, 1, 1, 1)`,
      ).run(
        JSON.stringify({ type: 'local', path: src }),
        JSON.stringify({ type: 'ftp', host: 'nas', path: '/x', password: 'secret' }),
        JSON.stringify({ conflictStrategy: 'newer-wins', deleteOrphans: false }),
      );
    });

    const result = await migrateDesktopConfig(readDesktopConfig(file));

    expect(result.jobs).toEqual({ imported: 0, skipped: 1, failed: 1 });
    expect((await serviceJobs()).map((j) => j.name)).toEqual(['Dokumente']);
    expect(errors.join('\n')).toContain('Alt-FTP');
    // The stored FTP password never left the app database.
    expect(JSON.stringify(requests)).not.toContain('secret');
  });

  it("merges the app's stored allowlist into the service's — the FULL list is sent", async () => {
    const before = (await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' })).json<{
      data: string[];
    }>().data;
    // One entry the service already covers (inside /tmp), one it does not.
    const covered = dir('app-granted');
    const extra = join('/', 'sv-wp7-app-root');
    const file = appDb((db) => {
      new SettingsRepository(db).set('file_path_allowed_roots', JSON.stringify([covered, extra]));
    });

    const result = await migrateDesktopConfig(readDesktopConfig(file));

    const after = (await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' })).json<{
      data: string[];
    }>().data;
    expect(after).toEqual([...before, extra]);
    expect(result.allowlistAdded).toEqual([extra]);
  });

  it('names the migrated folders the service may not use yet', async () => {
    // Outside the test allowlist (the temp dir and /tmp).
    const outside = join('/', 'sv-wp7-not-allowed-src');
    const dst = dir('backup');
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('Fremd', outside, dst));
    });

    const result = await migrateDesktopConfig(readDesktopConfig(file));

    expect(result.jobs.imported).toBe(1);
    expect(result.notAllowed).toEqual([outside]);
  });
});

// Review B4 (pre-0.12.0): in service mode the default allowlist is empty, so
// a migrated job on the app user's Documents ran in the app (computed default)
// and failed silently in the service. The migration takes over the app's
// EFFECTIVE decision for the folders the jobs use — the narrow job folder.
describe("migrateDesktopConfig — the app's effective allowlist (review B4)", () => {
  /** An app database in `<home>/AppData/Roaming/@syncvault/app`, as on Windows. */
  function appDbIn(home: string, fill: (db: Database.Database) => void): string {
    const appDir = join(home, 'AppData', 'Roaming', '@syncvault', 'app');
    mkdirSync(appDir, { recursive: true });
    const file = join(appDir, 'syncvault.db');
    const db = createDatabase(file);
    try {
      fill(db);
    } finally {
      db.close();
    }
    return file;
  }
  async function narrowServiceList(roots: string[]): Promise<void> {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings/allowed-roots',
      payload: { roots },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
  }
  async function serviceList(): Promise<string[]> {
    const res = await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' });
    return res.json<{ data: string[] }>().data;
  }

  it("reads the app's effective list: its computed defaults for the app user's home", () => {
    const home = dir('home');
    const docs = dir('home/Documents');
    const file = appDbIn(home, () => undefined);
    expect(readDesktopConfig(file).effectiveRoots).toEqual([docs]);
  });

  it('allows the job folders the app allowed by default — the folder, not the root', async () => {
    const elsewhere = dir('elsewhere');
    await narrowServiceList([elsewhere]);
    const home = dir('home');
    dir('home/Documents');
    const src = dir('home/Documents/Praxis');
    const dst = dir('nas');
    const file = appDbIn(home, (db) => {
      new JobRepository(db).create(localJob('Praxis', src, dst));
    });

    const result = await migrateDesktopConfig(readDesktopConfig(file));

    expect(result.foldersAdded).toEqual([src]);
    expect(result.notAllowed).toEqual([dst]);
    expect(await serviceList()).toEqual([elsewhere, src]);
    expect(result.errors).toEqual([]);
  });

  it('a stored app list is the effective one: the defaults are not used then', async () => {
    const elsewhere = dir('elsewhere');
    await narrowServiceList([elsewhere]);
    const home = dir('home');
    dir('home/Documents');
    const src = dir('home/Documents/Praxis');
    const file = appDbIn(home, (db) => {
      new JobRepository(db).create(localJob('Praxis', src, elsewhere));
      new SettingsRepository(db).set('file_path_allowed_roots', JSON.stringify([elsewhere]));
    });

    const result = await migrateDesktopConfig(readDesktopConfig(file));

    expect(result.foldersAdded).toEqual([]);
    expect(result.notAllowed).toEqual([src]);
  });
});

// Review B5 (pre-0.12.0): a refused request inside the migration called
// process.exit and so skipped pairing and the summary. It is returned.
describe('migrateDesktopConfig — errors are returned, never exit (review B5)', () => {
  it('reports a failed allowlist request and still imports the jobs', async () => {
    const src = dir('docs');
    const dst = dir('backup');
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('Dokumente', src, dst));
      new SettingsRepository(db).set('file_path_allowed_roots', JSON.stringify([src]));
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) =>
        new URL(String(input)).pathname === '/api/settings/allowed-roots'
          ? Promise.resolve(
              new Response(JSON.stringify({ error: 'boom' }), {
                status: 500,
                headers: { 'content-type': 'application/json' },
              }),
            )
          : bridge(input, init),
      ),
    );

    const result = await migrateDesktopConfig(readDesktopConfig(file));

    expect(result.jobs.imported).toBe(1);
    expect(result.errors.join('\n')).toContain('boom');
  });

  it('reports a failed listing of the existing entries instead of exiting', async () => {
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('Dokumente', dir('docs'), dir('backup')));
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) =>
        new URL(String(input)).pathname === '/api/jobs' && (init?.method ?? 'GET') === 'GET'
          ? Promise.resolve(
              new Response(JSON.stringify({ error: 'list down' }), {
                status: 500,
                headers: { 'content-type': 'application/json' },
              }),
            )
          : bridge(input, init),
      ),
    );

    const result = await migrateDesktopConfig(readDesktopConfig(file));

    expect(result.jobs.imported).toBe(0);
    expect(result.errors.join('\n')).toContain('list down');
  });
});

// WP8: the setup's "Als Windows-Dienst einrichten" runs `service install
// --migrate-desktop-jobs-if-present` without a console. A fresh install has
// no app database at all — that must not refuse the install, the way an
// explicit `--migrate-desktop-jobs` with an unreadable path does.
describe('chooseDesktopMigration — if-present (the setup option, WP8)', () => {
  const platform = process.platform;
  let savedXdg: string | undefined;
  beforeEach(() => {
    savedXdg = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = dir('xdg');
  });
  afterEach(() => {
    if (savedXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = savedXdg;
  });

  it.skipIf(platform !== 'linux')(
    'takes nothing over and goes on when no app database exists',
    async () => {
      await expect(chooseDesktopMigration(undefined, { ifPresent: true })).resolves.toBeNull();
      expect(errors).toEqual([]);
      expect(logs.join('\n')).toContain('no desktop app database');
    },
  );

  it.skipIf(platform !== 'linux')(
    'takes the jobs over without asking when the database has some',
    async () => {
      const appDir = dir('xdg/@syncvault/app');
      const db = createDatabase(join(appDir, 'syncvault.db'));
      try {
        new JobRepository(db).create(localJob('Dokumente', dir('docs'), dir('backup')));
      } finally {
        db.close();
      }
      const config = await chooseDesktopMigration(undefined, { ifPresent: true });
      expect(config?.jobs.map((j) => j.name)).toEqual(['Dokumente']);
    },
  );

  it.skipIf(platform !== 'linux')('still refuses an app database it cannot read', async () => {
    const appDir = dir('xdg/@syncvault/app');
    const f = new Database(join(appDir, 'syncvault.db'));
    f.exec('CREATE TABLE t (x)');
    f.close();
    await expect(chooseDesktopMigration(undefined, { ifPresent: true })).rejects.toThrow(
      'process.exit called',
    );
    expect(errors.join('\n')).toContain('Nothing was changed');
  });
});

// Review round 2, R1: `--migrate-desktop-jobs=<path>` read any database and let
// it vouch for itself — its allowlist went into the service's list and its
// job folders got NTFS grants, without a word. A database that is not the
// installing user's own app database is FOREIGN now: its jobs are imported,
// but nothing is allowed or granted unless an interactive console confirms
// after seeing every root, folder and grant. A UNC path is refused unread.
describe('a foreign desktop database (review round 2, R1)', () => {
  const platform = process.platform;
  let savedXdg: string | undefined;
  beforeEach(() => {
    savedXdg = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = dir('xdg');
  });
  afterEach(() => {
    if (savedXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = savedXdg;
  });

  /** The installing user's own app database (Linux: under XDG_CONFIG_HOME). */
  function ownDb(fill: (db: Database.Database) => void = () => undefined): string {
    const file = join(dir('xdg/@syncvault/app'), 'syncvault.db');
    const db = createDatabase(file);
    try {
      fill(db);
    } finally {
      db.close();
    }
    return file;
  }

  it.skipIf(platform !== 'linux')(
    'an explicit path that is not the own app database is foreign; its roots are never effective',
    async () => {
      const file = importDb((db) => {
        new SettingsRepository(db).set('file_path_allowed_roots', JSON.stringify(['/opt/x']));
      });
      const config = await chooseDesktopMigration(file);
      expect(config?.foreign).toBe(true);
      expect(config?.effectiveRoots).toEqual([]);
      // The own database, spelt explicitly: not foreign.
      const own = ownDb();
      expect((await chooseDesktopMigration(join(own, '..', 'syncvault.db')))?.foreign).toBe(false);
      expect((await chooseDesktopMigration(true))?.foreign).toBe(false);
    },
  );

  it('a UNC database path is refused before anything is read', async () => {
    const facts = vi.fn(async () => ({ adminOwned: true, reparsePoint: false }));
    useImportDir({ facts });
    for (const p of ['\\\\attacker\\share\\syncvault.db', '//attacker/share/syncvault.db']) {
      errors.length = 0;
      await expect(chooseDesktopMigration(p)).rejects.toThrow('process.exit called');
      expect(errors.join('\n')).toMatch(/network/i);
    }
    expect(facts).not.toHaveBeenCalled();
  });

  it('imports the jobs of a foreign database but adds nothing to the allowlist', async () => {
    const before = (await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' })).json<{
      data: string[];
    }>().data;
    const outside = join('/', 'sv-r1-foreign-src');
    const extra = join('/', 'sv-r1-foreign-root');
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('Fremd', outside, dir('backup')));
      new SettingsRepository(db).set('file_path_allowed_roots', JSON.stringify([extra]));
    });
    const config = { ...readDesktopConfig(file), foreign: true, effectiveRoots: [extra] };

    const result = await migrateDesktopConfig(config);

    expect(result.jobs.imported).toBe(1);
    expect(result.allowlistAdded).toEqual([]);
    expect(result.foldersAdded).toEqual([]);
    expect(result.pending).toMatchObject({ roots: [extra], folders: [outside] });
    expect(requests.filter((r) => r.method === 'PUT')).toEqual([]);
    const after = (await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' })).json<{
      data: string[];
    }>().data;
    expect(after).toEqual(before);
  });

  // Round 3, T1: a foreign entry ran WITHOUT the "y" — e.g. a foreign
  // `delete` Sicherung on a folder the service already allows. Every entry
  // of a foreign database is imported switched off; the step switches on
  // only what an interactive "y" confirmed.
  it('imports every entry of a foreign database switched off and lists them to switch on (T1)', async () => {
    const src = dir('docs');
    const dst = dir('backup');
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('Fremd', src, dst));
      new JobRepository(db).create({ ...localJob('Aus', src, dst), enabled: false });
      new WorkflowRepository(db).create({
        name: 'Löschen',
        description: '',
        steps: [
          { id: 's1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
          { id: 'd1', type: 'destination', config: { path: dst }, retryCount: 0, retryDelayMs: 0 },
        ],
        edges: [{ id: 'e1', from: 's1', to: 'd1', condition: 'always' }],
        triggers: [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
        enabled: true,
      });
    });
    const config = { ...readDesktopConfig(file), foreign: true, effectiveRoots: [] };

    const result = await migrateDesktopConfig(config);

    expect(result.jobs.imported).toBe(2);
    expect(result.workflows.imported).toBe(1);
    expect((await serviceJobs()).map((j) => j['enabled'])).toEqual([false, false]);
    expect((await serviceWorkflows()).map((w) => w['enabled'])).toEqual([false]);
    // Only what was switched on in the foreign database is offered.
    const enable = result.pending?.enable ?? [];
    expect(enable.map((e) => `${e.kind}:${e.name}`).sort()).toEqual([
      'job:Fremd',
      'workflow:Löschen',
    ]);
    for (const e of enable) expect(e.folders).toEqual(expect.arrayContaining([src, dst]));
  });

  describe('foreignMigrationStep — switching foreign entries on (T1)', () => {
    async function imported(): Promise<NonNullable<MigrationResult['pending']>> {
      const src = dir('docs');
      const file = appDb((db) => {
        new JobRepository(db).create(localJob('Fremd', src, dir('backup')));
      });
      const result = await migrateDesktopConfig({
        ...readDesktopConfig(file),
        foreign: true,
        effectiveRoots: [],
      });
      if (result.pending === undefined) throw new Error('no pending');
      return result.pending;
    }
    const noGrants = () => ({
      previewGrants: vi.fn(async (_folders: readonly string[]) => []),
      applyGrants: vi.fn(async () => ({ lines: [], incomplete: false })),
    });

    it('without a console the entries stay off, and the summary says how to switch them on', async () => {
      const pending = await imported();
      const out = await foreignMigrationStep('/x/foreign.db', pending, noGrants());
      expect(out.incomplete).toBe(true);
      expect((await serviceJobs())[0]?.['enabled']).toBe(false);
      expect(out.lines.join('\n')).toMatch(/not done: switch on job "Fremd"/);
    });

    it('asks even when nothing is to be allowed or granted, and "y" switches them on', async () => {
      const pending = await imported();
      const asked: string[] = [];
      cliPrompt.interactive = () => true;
      cliPrompt.ask = async (q: string) => {
        asked.push(q);
        return 'y';
      };
      const out = await foreignMigrationStep('/x/foreign.db', pending, noGrants());
      expect(asked).toHaveLength(1);
      expect(logs.join('\n')).toContain('switch on job "Fremd"');
      expect(out.incomplete).toBe(false);
      expect((await serviceJobs())[0]?.['enabled']).toBe(true);
    });

    it('"n" leaves them off', async () => {
      const pending = await imported();
      cliPrompt.interactive = () => true;
      cliPrompt.ask = async () => 'n';
      await foreignMigrationStep('/x/foreign.db', pending, noGrants());
      expect((await serviceJobs())[0]?.['enabled']).toBe(false);
    });

    it('previews the grants for the folders of the entries to switch on, and grants after switching on', async () => {
      const pending = await imported();
      cliPrompt.interactive = () => true;
      cliPrompt.ask = async () => 'y';
      const order: string[] = [];
      const d = {
        previewGrants: vi.fn(async (_folders: readonly string[]) => [
          { folder: 'D:\\Praxis', right: 'Modify' },
        ]),
        applyGrants: vi.fn(async (folders: readonly string[]) => {
          order.push(`grant while enabled=${String((await serviceJobs())[0]?.['enabled'])}`);
          return { lines: folders.map((f) => `granted ${f}`), incomplete: false };
        }),
      };
      await foreignMigrationStep('/x/foreign.db', pending, d);
      expect(d.previewGrants).toHaveBeenCalledWith(
        expect.arrayContaining(pending.enable?.[0]?.folders ?? ['?']),
      );
      expect(order).toEqual(['grant while enabled=true']);
    });
  });

  // Security review S3: folder and entry names from a foreign database were
  // printed raw before the "y" — an ESC / CR / bidi sequence could hide an
  // entry. Such entries are refused (never applied) and shown escaped.
  describe('foreignMigrationStep — control characters (S3)', () => {
    it('refuses roots, folders, grants and entries holding control characters, even after "y"', async () => {
      const asked: string[] = [];
      cliPrompt.interactive = () => true;
      cliPrompt.ask = async (q: string) => {
        asked.push(q);
        return 'y';
      };
      const evilRoot = '/sv-s3-root\u001b[2K\r/sv-s3-fake';
      const applyGrants = vi.fn(async (folders: readonly string[]) => ({
        lines: folders.map((f) => `granted ${f}`),
        incomplete: false,
      }));
      const out = await foreignMigrationStep(
        '/x/foreign.db',
        {
          roots: [evilRoot, '/sv-s3-good'],
          folders: ['/sv-s3-folder\u202e'],
          enable: [{ kind: 'job', id: 'nope', name: 'Fremd\u2066', folders: ['/sv-s3-good'] }],
        },
        {
          previewGrants: vi.fn(async () => [
            { folder: 'D:\\Böse\u0085', right: 'Modify' },
            { folder: 'D:\\Gut', right: 'Modify' },
          ]),
          applyGrants,
        },
      );
      // Nothing unsafe reached the console.
      for (const line of [...logs, ...errors, ...asked, ...out.lines])
        expect(hasUnsafeChars(line), line).toBe(false);
      // Refused and named (escaped), never applied.
      const text = out.lines.join('\n');
      expect(text).toContain('\\u001b[2K');
      expect(text).toMatch(/refused/i);
      expect(applyGrants).toHaveBeenCalledWith(['D:\\Gut']);
      const list = (await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' })).json<{
        data: string[];
      }>().data;
      expect(list).toContain('/sv-s3-good');
      expect(list).not.toContain(evilRoot);
      expect(list.some((r) => r.startsWith('/sv-s3-folder'))).toBe(false);
      expect(out.incomplete).toBe(true);
    });
  });

  // Round 4, U4: an entry refused for its name was never switched on, but its
  // folders were still allowed (pending.folders) and previewed for a grant.
  describe('foreignMigrationStep — folders of a refused entry (U4)', () => {
    it('neither allows nor grants the folders only a refused entry uses', async () => {
      cliPrompt.interactive = () => true;
      cliPrompt.ask = async () => 'y';
      const previewGrants = vi.fn(async (folders: readonly string[]) =>
        folders.map((folder) => ({ folder, right: 'Modify' })),
      );
      const applyGrants = vi.fn(async (folders: readonly string[]) => ({
        lines: folders.map((f) => `granted ${f}`),
        incomplete: false,
      }));
      const out = await foreignMigrationStep(
        '/x/foreign.db',
        {
          roots: [],
          folders: ['/sv-u4-only', '/sv-u4-ok'],
          enable: [
            { kind: 'job', id: 'evil', name: 'Böse\u202e', folders: ['/sv-u4-only'] },
            { kind: 'job', id: 'ok', name: 'Gut', folders: ['/sv-u4-ok'] },
          ],
        },
        { previewGrants, applyGrants },
      );
      expect(previewGrants).toHaveBeenCalledWith(['/sv-u4-ok']);
      expect(applyGrants).toHaveBeenCalledWith(['/sv-u4-ok']);
      const list = (await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' })).json<{
        data: string[];
      }>().data;
      expect(list).toContain('/sv-u4-ok');
      expect(list).not.toContain('/sv-u4-only');
      expect(out.lines.join('\n')).toMatch(/refused: switch on job/);
    });
  });

  describe('foreignMigrationStep', () => {
    const pending = { roots: ['/sv-r1-root'], folders: ['/sv-r1-folder'] };
    const grants = [{ folder: 'D:\\Praxis', right: 'Modify' }];

    function deps() {
      return {
        previewGrants: vi.fn(async () => grants),
        applyGrants: vi.fn(async (folders: readonly string[]) => ({
          lines: folders.map((f) => `Rights:   granted Modify to ${f}`),
          incomplete: false,
        })),
      };
    }

    it('without a console: nothing allowed or granted; every item named; incomplete', async () => {
      const d = deps();
      const out = await foreignMigrationStep('/x/foreign.db', pending, d);
      expect(out.incomplete).toBe(true);
      const text = out.lines.join('\n');
      for (const item of ['/sv-r1-root', '/sv-r1-folder', 'D:\\Praxis'])
        expect(text).toContain(item);
      expect(text).toMatch(/nothing was allowed, switched on or granted/);
      expect(d.applyGrants).not.toHaveBeenCalled();
      expect(requests.filter((r) => r.method === 'PUT')).toEqual([]);
    });

    it('an interactive "y" after the full list: allowed and granted, and the summary says so', async () => {
      const asked: string[] = [];
      cliPrompt.interactive = () => true;
      cliPrompt.ask = async (q: string) => {
        asked.push(q);
        return 'y';
      };
      const d = deps();
      const out = await foreignMigrationStep('/x/foreign.db', pending, d);
      const shown = [...logs, ...asked].join('\n');
      for (const item of ['/sv-r1-root', '/sv-r1-folder', 'D:\\Praxis'])
        expect(shown).toContain(item);
      expect(out.incomplete).toBe(false);
      expect(d.applyGrants).toHaveBeenCalledWith(['D:\\Praxis']);
      const list = (await app.inject({ method: 'GET', url: '/api/settings/allowed-roots' })).json<{
        data: string[];
      }>().data;
      expect(list).toEqual(expect.arrayContaining(['/sv-r1-root', '/sv-r1-folder']));
      const text = out.lines.join('\n');
      expect(text).toContain('Allowed:');
      expect(text).toContain('/sv-r1-root');
      expect(text).toContain('granted Modify to D:\\Praxis');
    });

    it('an interactive "n": like no console', async () => {
      cliPrompt.interactive = () => true;
      cliPrompt.ask = async () => 'n';
      const d = deps();
      const out = await foreignMigrationStep('/x/foreign.db', pending, d);
      expect(out.incomplete).toBe(true);
      expect(d.applyGrants).not.toHaveBeenCalled();
    });

    it('nothing to allow or grant: no question, complete', async () => {
      cliPrompt.interactive = () => true;
      const d = { ...deps(), previewGrants: vi.fn(async () => []) };
      const out = await foreignMigrationStep('/x/foreign.db', { roots: [], folders: [] }, d);
      expect(out.incomplete).toBe(false);
    });
  });
});

// Round 3, T3: a database behind a mapped drive (`M:\x.db`) passed the
// network check (the link walk skips mapped drives), and a junction swapped
// in after the check was followed by every later open by path. The drive
// root is resolved first; the database is read from a private copy made
// through ONE handle that is re-checked after it was opened.
describe('foreign database location (T3)', () => {
  const probe = (over: {
    root?: (r: string) => Promise<string>;
    leads?: (p: string) => Promise<boolean>;
  }) => ({
    platform: 'win32' as const,
    driveRoot: over.root ?? (async (r: string) => r),
    linkLeadsOntoShare: over.leads ?? (async () => false),
  });

  it('refuses a database on a mapped network drive', async () => {
    const p = probe({ root: async (r) => (r === 'M:\\' ? '\\\\nas\\daten\\' : r) });
    expect(await foreignDbOnNetworkPath('M:\\fremd\\syncvault.db', p)).toBe(true);
    expect(await foreignDbOnNetworkPath('D:\\lokal\\syncvault.db', p)).toBe(false);
  });

  it('fails closed when the drive root or the link walk cannot be answered', async () => {
    const noRoot = probe({ root: async () => Promise.reject(new Error('EIO')) });
    expect(await foreignDbOnNetworkPath('D:\\x.db', noRoot)).toBe(true);
    const noWalk = probe({ leads: async () => Promise.reject(new Error('EIO')) });
    expect(await foreignDbOnNetworkPath('D:\\x.db', noWalk)).toBe(true);
  });

  it('refuses a local path whose links lead onto a share, and every UNC spelling', async () => {
    const p = probe({ leads: async (x) => x.toLowerCase().startsWith('c:\\junction') });
    expect(await foreignDbOnNetworkPath('C:\\junction\\x.db', p)).toBe(true);
    for (const unc of ['\\\\nas\\s\\x.db', '//nas/s/x.db'])
      expect(await foreignDbOnNetworkPath(unc, p)).toBe(true);
  });
});

describe('readDesktopDbCopy (T3)', () => {
  function foreignDb(): string {
    return appDb((db) => {
      new JobRepository(db).create(localJob('Fremd', dir('docs'), dir('backup')));
    });
  }
  const tempLeft = (): string[] =>
    readdirSync(tmpdir()).filter((n) => n.startsWith('syncvault-migrate-'));

  it('reads the database from a private copy and removes the copy', async () => {
    const file = foreignDb();
    const before = new Set(tempLeft());
    const config = await readDesktopDbCopy(file, async () => false);
    expect(config.jobs.map((j) => j.name)).toEqual(['Fremd']);
    expect(config.dbPath).toBe(file);
    expect(tempLeft().filter((n) => !before.has(n))).toEqual([]);
  });

  it('refuses when the path leads onto a share once it is open', async () => {
    const file = foreignDb();
    let calls = 0;
    // Local at the check before the open, on a share once it is open.
    await expect(readDesktopDbCopy(file, async () => calls++ > 0)).rejects.toThrow(/network/i);
  });

  it('refuses when the path names another file after it was opened (swap)', async () => {
    const file = foreignDb();
    const other = join(dir('other'), 'syncvault.db');
    createDatabase(other).close();
    let calls = 0;
    await expect(
      readDesktopDbCopy(file, async () => {
        if (calls++ === 1) {
          renameSync(file, `${file}.old`);
          copyFileSync(other, file);
        }
        return false;
      }),
    ).rejects.toThrow(/changed/i);
  });
});

// Security review on T3 (second pass): vetting an arbitrary folder chain kept
// leaking — a stat before the vetting, create-child rights on the folder, a
// planted -wal. A FOREIGN database is read ONLY from the administrators-only
// `<ProgramData>\SyncVault-import`, prepared first; any other path is
// refused before it is touched.
describe('foreign database only from the import folder (T3, security review)', () => {
  let savedXdg: string | undefined;
  beforeEach(() => {
    savedXdg = process.env['XDG_CONFIG_HOME'];
    process.env['XDG_CONFIG_HOME'] = dir('xdg');
  });
  afterEach(() => {
    if (savedXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = savedXdg;
    vi.restoreAllMocks();
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called');
    });
  });

  it('accepts exactly <import folder>\\<name>.db, lexically (Windows)', () => {
    const dir = 'C:\\ProgramData\\SyncVault-import';
    expect(isForeignImportPath(`${dir}\\fremd.db`, dir, true)).toBe(true);
    expect(isForeignImportPath('c:/programdata/syncvault-import/Fremd.DB', dir, true)).toBe(true);
    for (const bad of [
      `${dir}\\sub\\fremd.db`,
      `${dir}\\..\\SyncVault-import\\fremd.db`,
      `${dir}\\.\\fremd.db`,
      `${dir}\\\\fremd.db`,
      `${dir}\\fremd.db:stream.db`,
      `${dir}\\fremd.txt`,
      `${dir}\\fremd.db.`,
      `${dir}\\fre\u202emd.db`,
      '\\\\?\\C:\\ProgramData\\SyncVault-import\\fremd.db',
      '\\\\nas\\s\\SyncVault-import\\fremd.db',
      'C:\\Users\\fremd\\AppData\\Roaming\\@syncvault\\app\\syncvault.db',
      'SyncVault-import\\fremd.db',
      'C:\\ProgramData\\SyncVault-import2\\fremd.db',
    ]) {
      expect(isForeignImportPath(bad, dir, true), bad).toBe(false);
    }
  });

  it('refuses a database elsewhere before touching it, naming the import folder', async () => {
    const file = appDb((db) => {
      new JobRepository(db).create(localJob('Fremd', dir('docs'), dir('backup')));
    });
    const facts = vi.fn(async () => ({ adminOwned: true, reparsePoint: false }));
    const importDir = useImportDir({ facts });
    const open = vi.spyOn(fsPromises, 'open');
    const lstat = vi.spyOn(fsPromises, 'lstat');
    await expect(chooseDesktopMigration(file)).rejects.toThrow('process.exit called');
    expect(facts).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain(importDir);
    expect(errors.join('\n')).toMatch(/closed database/i);
  });

  it('accepts a closed, administrator-owned database in the import folder, prepared first', async () => {
    const order: string[] = [];
    const file = importDb((db) => {
      new JobRepository(db).create(localJob('Fremd', dir('docs'), dir('backup')));
    });
    const importDir = useImportDir({
      prepare: (d) => {
        order.push(`prepare ${d}`);
        mkdirSync(d, { recursive: true });
      },
      facts: async (f) => {
        order.push(`facts ${f}`);
        return { adminOwned: true, reparsePoint: false };
      },
    });
    const config = await chooseDesktopMigration(file);
    expect(config?.foreign).toBe(true);
    expect(config?.jobs.map((j) => j.name)).toEqual(['Fremd']);
    expect(order).toEqual([`prepare ${importDir}`, `facts ${file}`]);
  });

  it('refuses when the import folder cannot be prepared administrators-only', async () => {
    const file = importDb();
    const facts = vi.fn(async () => ({ adminOwned: true, reparsePoint: false }));
    useImportDir({
      prepare: () => {
        throw new Error('owned by another user');
      },
      facts,
    });
    await expect(chooseDesktopMigration(file)).rejects.toThrow('process.exit called');
    expect(facts).not.toHaveBeenCalled();
    expect(errors.join('\n')).toMatch(/administrators-only/);
  });

  it('refuses a file not owned by SYSTEM / Administrators, a reparse point, a missing file', async () => {
    const file = importDb();
    for (const facts of [
      { adminOwned: false, reparsePoint: false },
      { adminOwned: true, reparsePoint: true },
      null,
    ]) {
      errors.length = 0;
      useImportDir({ facts: async () => facts });
      const open = vi.spyOn(fsPromises, 'open');
      await expect(chooseDesktopMigration(file)).rejects.toThrow('process.exit called');
      expect(open).not.toHaveBeenCalled();
      open.mockRestore();
    }
  });

  it('refuses a database with a -wal or -shm file beside it: copy a closed database', async () => {
    for (const side of ['-wal', '-shm']) {
      const file = importDb();
      writeFileSync(`${file}${side}`, 'planted');
      errors.length = 0;
      const open = vi.spyOn(fsPromises, 'open');
      await expect(chooseDesktopMigration(file)).rejects.toThrow('process.exit called');
      expect(open).not.toHaveBeenCalled();
      expect(errors.join('\n')).toContain(side);
      open.mockRestore();
      rmSync(`${file}${side}`);
    }
  });

  it("does not vet the installing user's own default app database", async () => {
    const own = join(dir('xdg/@syncvault/app'), 'syncvault.db');
    createDatabase(own).close();
    useImportDir({
      prepare: () => {
        throw new Error('not asked for the own database');
      },
    });
    expect((await chooseDesktopMigration(own))?.foreign).toBe(false);
  });
});

// Security review on T3 (third pass): the probe reads the attributes WITHOUT
// following a link and stops at a reparse point before anything that follows
// one; a stranger's entry in the import folder refuses the run (never deleted).
describe('import folder probe and strangers (T3, security review)', () => {
  it('reads the attributes without following links and stops at a reparse point first', () => {
    const script = importFileFactsScript();
    const attrs = script.indexOf('[System.IO.File]::GetAttributes(');
    const stop = script.indexOf('-band 0x400');
    const follow = script.indexOf('GetAccessControl');
    expect(attrs).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(attrs);
    expect(follow).toBeGreaterThan(stop);
    expect(script.indexOf('Get-Item')).toBeGreaterThan(stop);
  });

  it('names entries that are links or not owned by SYSTEM / Administrators', () => {
    const owners: Record<string, string | null> = {
      'D\\ok.db': 'S-1-5-32-544',
      'D\\sys.db': 'S-1-5-18',
      'D\\user.db': 'S-1-5-21-1-2-3-1001',
      'D\\link.db': 'S-1-5-32-544',
    };
    expect(
      importFolderStrangers('D', {
        list: () => Object.keys(owners),
        isLink: (p) => p.endsWith('link.db'),
        ownerOf: (p) => owners[p] ?? null,
      }),
    ).toEqual(['D\\user.db', 'D\\link.db']);
  });

  // VM smoke before 0.12.0: an owner that could not be read (timeout) is not
  // "an entry another user placed — remove it". Still refused, named as such.
  it('refuses an entry whose owner could not be read as unreadable, with the cause', () => {
    const run = (): string[] =>
      importFolderStrangers('D', {
        list: () => ['D\\ok.db', 'D\\slow.db'],
        isLink: () => false,
        ownerOf: (p) => (p === 'D\\slow.db' ? null : 'S-1-5-32-544'),
        readFailure: () => 'timeout',
      });
    expect(run).toThrow(SecurityUnreadableError);
    expect(run).toThrow(/D\\slow\.db could not be read \(timeout\)/);
  });
});

// Round 4, U6: the import folder followed SV_MACHINE_DATA_DIR from the
// environment — which HKCU\Environment can set for the elevated admin. The
// folder is always the known folder (CommonApplicationData), and a known
// folder on a mapped network drive is refused.
describe('machineProgramData (U6)', () => {
  it('ignores SV_MACHINE_DATA_DIR and asks Windows for the known folder', () => {
    const knownFolder = vi.fn(() => 'C:\\ProgramData');
    expect(
      machineProgramData({
        platform: 'win32',
        env: { SV_MACHINE_DATA_DIR: 'D:\\Evil' },
        knownFolder,
        driveRoot: (root) => root,
      }),
    ).toBe('C:\\ProgramData');
    expect(knownFolder).toHaveBeenCalled();
  });

  it('refuses a known folder on a mapped network drive', () => {
    expect(() =>
      machineProgramData({
        platform: 'win32',
        env: {},
        knownFolder: () => 'P:\\ProgramData',
        driveRoot: () => '\\\\nas\\share\\',
      }),
    ).toThrow(/network/i);
  });

  it('refuses an answer that is not a drive path', () => {
    expect(() =>
      machineProgramData({
        platform: 'win32',
        env: {},
        knownFolder: () => '\\\\nas\\pd',
        driveRoot: (root) => root,
      }),
    ).toThrow();
  });
});
