// ---------------------------------------------------------------------------
// ENG-1: a job whose source and destination are the same folder or nested is
// refused when it is SAVED, with a code the UI can show next to the field.
// (The engine refuses to run such a job too — sync-engine-service.spec.ts.)
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createTestServer, makeJobPayload } from '../test-helpers.js';

describe('Job routes — overlapping source and destination (ENG-1)', () => {
  let app: FastifyInstance;
  let root: string;

  beforeEach(async () => {
    app = await createTestServer();
    root = mkdtempSync(join(tmpdir(), 'sv-job-overlap-'));
    mkdirSync(join(root, 'Docs', 'Mirror'), { recursive: true });
    mkdirSync(join(root, 'Backup'));
  });

  afterEach(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  function payload(source: string, dest: string): Record<string, unknown> {
    return makeJobPayload({
      type: 'sync-one',
      source: { type: 'local', path: source },
      destination: { type: 'local', path: dest },
      options: { conflictStrategy: 'newer-wins', deleteOrphans: true },
    });
  }

  // Resolved per test: `root` only exists once beforeEach has run.
  const cases: Record<string, () => [string, string]> = {
    'destination contains the source': () => [join(root, 'Docs'), root],
    'destination inside the source': () => [join(root, 'Docs'), join(root, 'Docs', 'Mirror')],
    'same folder': () => [join(root, 'Docs'), join(root, 'Docs') + '/'],
  };

  it.each(Object.keys(cases))('POST refuses: %s', async (label) => {
    const [source, dest] = cases[label]!();
    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: payload(source, dest),
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string; field: string }>()).toMatchObject({
      code: 'nested-sync-roots',
      field: 'destination',
    });
    const list = await app.inject({ method: 'GET', url: '/api/jobs' });
    expect(list.json<{ data: unknown[] }>().data).toEqual([]);
  });

  it('POST accepts sibling folders', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: payload(join(root, 'Docs'), join(root, 'Backup')),
    });
    expect(res.statusCode).toBe(201);
  });

  it('PUT refuses a destination change that nests the roots, merged with the stored source', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: payload(join(root, 'Docs'), join(root, 'Backup')),
    });
    const id = created.json<{ data: { id: string } }>().data.id;

    const res = await app.inject({
      method: 'PUT',
      url: `/api/jobs/${id}`,
      payload: { destination: { type: 'local', path: root } },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('nested-sync-roots');
    const stored = await app.inject({ method: 'GET', url: `/api/jobs/${id}` });
    expect(stored.json<{ data: { destination: { path: string } } }>().data.destination.path).toBe(
      join(root, 'Backup'),
    );
  });

  it('PUT that changes neither root still works on a legacy job that already overlaps', async () => {
    // A job saved before this check: the user must still be able to disable
    // or rename it. The engine refuses to RUN it.
    const legacy = app.repos.jobs.create({
      name: 'Legacy',
      description: '',
      type: 'sync-one' as never,
      source: { type: 'local', path: join(root, 'Docs') },
      destination: { type: 'local', path: root },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: true },
      enabled: true,
    });

    const res = await app.inject({
      method: 'PUT',
      url: `/api/jobs/${legacy.id}`,
      payload: { enabled: false },
    });
    expect(res.statusCode).toBe(200);
  });
});
