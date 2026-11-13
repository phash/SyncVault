// ---------------------------------------------------------------------------
// Review 2026-11-12 #10: GET /api/jobs/:id/compare — the read-only preview of
// what the next run of a sync job does. Same scan and diff as a run, nothing
// executed: the folders are checked on disk afterwards, and no run row exists.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ConflictStrategy, JobType } from '@syncvault/core';
import type { ComparePreview } from '@syncvault/core';
import { createTestServer, makeJobPayload } from '../test-helpers.js';
import type { PreviewOutcome } from '../services/sync-engine-service.js';

// The time limit is two minutes in production; one second here.
vi.mock('../constants.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../constants.js')>()),
  COMPARE_PREVIEW_TIMEOUT_MS: 1000,
}));

interface Dirs {
  root: string;
  src: string;
  dst: string;
}

function makeDirs(): Dirs {
  const root = mkdtempSync(join(tmpdir(), 'sv-compare-'));
  const src = join(root, 'src');
  const dst = join(root, 'dst');
  mkdirSync(src);
  mkdirSync(dst);
  return { root, src, dst };
}

function listing(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) out[name] = readFileSync(join(dir, name), 'utf8');
  return out;
}

describe('GET /api/jobs/:id/compare (#10)', () => {
  let app: FastifyInstance;
  let dirs: Dirs;

  beforeEach(async () => {
    app = await createTestServer();
    dirs = makeDirs();
  });

  afterEach(async () => {
    await app.close();
    rmSync(dirs.root, { recursive: true, force: true });
  });

  async function createMirror(overrides: Record<string, unknown> = {}): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: makeJobPayload({
        type: JobType.SyncOne,
        source: { type: 'local', path: dirs.src },
        destination: { type: 'local', path: dirs.dst },
        options: { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: true },
        ...overrides,
      }),
    });
    expect(res.statusCode).toBe(201);
    return res.json<{ data: { id: string } }>().data.id;
  }

  it('lists a new file, an overwrite and an orphan — and changes nothing on disk', async () => {
    writeFileSync(join(dirs.src, 'neu.txt'), 'neu');
    writeFileSync(join(dirs.src, 'geaendert.txt'), 'neue Fassung');
    writeFileSync(join(dirs.dst, 'geaendert.txt'), 'alt');
    utimesSync(join(dirs.dst, 'geaendert.txt'), 1_000, 1_000);
    writeFileSync(join(dirs.dst, 'waise.txt'), 'waise');
    const before = { src: listing(dirs.src), dst: listing(dirs.dst) };
    const id = await createMirror();

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    expect(res.statusCode).toBe(200);
    const preview = res.json<{ data: ComparePreview }>().data;
    expect(preview.items).toEqual([
      { path: 'waise.txt', kind: 'delete', side: 'destination', size: 5 },
      { path: 'geaendert.txt', kind: 'overwrite', side: 'destination', size: 12 },
      { path: 'neu.txt', kind: 'new', side: 'destination', size: 3 },
    ]);
    expect(preview.totals).toMatchObject({ new: 1, overwrite: 1, delete: 1, unchanged: 0 });
    expect(preview.truncated).toBe(false);
    // Nothing ran: both folders as before, no history row.
    expect({ src: listing(dirs.src), dst: listing(dirs.dst) }).toEqual(before);
    expect(app.repos.runs.findByJobId(id)).toEqual([]);
  });

  it('uses the job filters like a run does', async () => {
    writeFileSync(join(dirs.src, 'keep.txt'), 'k');
    writeFileSync(join(dirs.src, 'skip.tmp'), 's');
    const id = await createMirror({ filters: { exclude: ['*.tmp'] } });

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    expect(res.json<{ data: ComparePreview }>().data.items.map((i) => i.path)).toEqual([
      'keep.txt',
    ]);
  });

  it('shows no deletion when the source is empty (ENG-4) and counts what is held back', async () => {
    writeFileSync(join(dirs.dst, 'bleibt.txt'), 'b');
    const id = await createMirror();

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    const preview = res.json<{ data: ComparePreview }>().data;
    expect(preview.items).toEqual([]);
    expect(preview.totals.withheldDeletes).toBe(1);
    expect(listing(dirs.dst)).toEqual({ 'bleibt.txt': 'b' });
  });

  it('answers 404 for an unknown job', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/jobs/nope/compare' });
    expect(res.statusCode).toBe(404);
    expect(res.json<{ code?: string }>().code).toBe('job-not-found');
  });

  it('refuses nested roots with nested-sync-roots, like a run', async () => {
    const inner = join(dirs.src, 'inner');
    mkdirSync(inner);
    // Saved before the save-time check existed: straight into the DB.
    const job = app.repos.jobs.create({
      name: 'legacy',
      description: '',
      type: JobType.SyncOne,
      source: { type: 'local', path: dirs.src },
      destination: { type: 'local', path: inner },
      triggers: [],
      filters: {},
      options: { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: true },
      enabled: true,
    });

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${job.id}/compare` });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code?: string }>().code).toBe('nested-sync-roots');
  });

  it('refuses a folder outside the allowed folders with the policy code and no path', async () => {
    const id = await createMirror();
    app.repos.settings.set('file_path_allowed_roots', JSON.stringify([join(dirs.root, 'other')]));

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    expect(res.statusCode).toBe(403);
    const body = res.json<{ code?: string; error: string }>();
    expect(body.code).toBe('PATH_NOT_ALLOWED');
    expect(body.error).not.toContain(dirs.root);
  });

  it('answers 409 root-unreachable when a drive does not answer', async () => {
    const id = await createMirror();
    app.syncEngine.useRootProber(async (paths) => ({
      unreachable: [...paths],
      isReachable: () => false,
    }));

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    expect(res.statusCode).toBe(409);
    expect(res.json<{ code?: string }>().code).toBe('root-unreachable');
  });

  it('answers 409 scan-failed when the source folder is gone', async () => {
    const id = await createMirror();
    rmSync(dirs.src, { recursive: true });

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    expect(res.statusCode).toBe(409);
    const body = res.json<{ code?: string; error: string }>();
    expect(body.code).toBe('scan-failed');
    expect(body.error).not.toContain(dirs.root);
  });

  it('gives up with 504 compare-timeout when the drive check never ends', async () => {
    const id = await createMirror();
    app.syncEngine.useRootProber(() => new Promise(() => undefined));

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    expect(res.statusCode).toBe(504);
    expect(res.json<{ code?: string }>().code).toBe('compare-timeout');
  });

  it('stops the scan when the client goes away', async () => {
    const id = await createMirror();
    let seen: AbortSignal | undefined;
    vi.spyOn(app.syncEngine, 'previewJob').mockImplementation(
      (_jobId: string, signal: AbortSignal): Promise<PreviewOutcome> => {
        seen = signal;
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ kind: 'aborted' }));
        });
      },
    );
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');

    const req = httpRequest({
      host: '127.0.0.1',
      port: address.port,
      path: `/api/jobs/${id}/compare`,
    });
    req.on('error', () => undefined);
    req.end();
    await vi.waitFor(() => expect(seen).toBeDefined());
    expect(seen?.aborted).toBe(false);
    req.destroy();

    await vi.waitFor(() => expect(seen?.aborted).toBe(true));
  });

  // Follow-up: a verifyIntegrity job in its steady state is almost only
  // equal-size pairs; hashing them all made every real preview read both
  // folders in full and end as a 504 after two minutes. The preview leaves
  // the content check to the run and says so.
  it('does not hash equal-size pairs of a verifyIntegrity job and says the run checks content', async () => {
    writeFileSync(join(dirs.src, 'gleich.txt'), 'AAAA');
    writeFileSync(join(dirs.dst, 'gleich.txt'), 'BBBB');
    utimesSync(join(dirs.src, 'gleich.txt'), 5_000, 5_000);
    utimesSync(join(dirs.dst, 'gleich.txt'), 5_000, 5_000);
    const id = await createMirror({
      options: {
        conflictStrategy: ConflictStrategy.SourceWins,
        deleteOrphans: true,
        verifyIntegrity: true,
      },
    });

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    expect(res.statusCode).toBe(200);
    const preview = res.json<{ data: ComparePreview }>().data;
    expect(preview.contentCheckedAtRun).toBe(true);
    expect(preview.totals).toMatchObject({ overwrite: 0, unchanged: 1 });
  });

  it('carries no content-check note for a job without integrity checking', async () => {
    writeFileSync(join(dirs.src, 'a.txt'), 'a');
    const id = await createMirror();

    const res = await app.inject({ method: 'GET', url: `/api/jobs/${id}/compare` });

    expect(res.json<{ data: ComparePreview }>().data.contentCheckedAtRun).toBeUndefined();
  });

  // Follow-up: stop() aborted runs and workflows, never an open preview —
  // it kept scanning (and hashing) past before-quit against a closed DB.
  it('stop() ends a preview in flight', async () => {
    const id = await createMirror();
    app.syncEngine.useRootProber(() => new Promise(() => undefined));

    const pending = app.syncEngine.previewJob(id, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    app.syncEngine.stop();

    await expect(pending).resolves.toEqual({ kind: 'aborted' });
  });
});
