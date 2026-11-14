// ---------------------------------------------------------------------------
// Review 2026-11-12 #195: one job or Sicherung whose JSON column could not be
// parsed made findEnabled()/findAll() throw in SyncEngineService.start() —
// the service crash-looped and the embedded app had no backend. The damaged
// row is now skipped and named in an error line; the healthy ones run.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { JobType, ConflictStrategy, TriggerType } from '@syncvault/core';
import type { Job } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';

describe('a damaged job or Sicherung row (#195)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    app?.syncEngine.stop();
    await app?.close();
    app = undefined;
  });

  it('does not stop the engine start, and the damaged entries are named in an error line', async () => {
    app = await createTestServer();
    const jobInput: Omit<Job, 'id' | 'createdAt' | 'updatedAt' | 'name'> = {
      description: '',
      type: JobType.Backup,
      source: { type: 'local', path: '/tmp/src' },
      destination: { type: 'local', path: '/tmp/dst' },
      triggers: [{ type: TriggerType.Manual }],
      filters: { include: ['*'], exclude: [] },
      options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
      enabled: true,
    };
    const good = app.repos.jobs.create({ ...jobInput, name: 'Good' });
    const bad = app.repos.jobs.create({ ...jobInput, name: 'Bad' });
    const wf = app.repos.workflows.create({
      name: 'Broken Sicherung',
      description: '',
      steps: [],
      edges: [],
      triggers: [],
      enabled: true,
    });
    app.db.prepare('UPDATE jobs SET triggers = ? WHERE id = ?').run('[', bad.id);
    app.db.prepare('UPDATE workflows SET edges_json = ? WHERE id = ?').run('{', wf.id);
    const errorSpy = vi.spyOn(app.log, 'error');

    expect(() => app?.syncEngine.start()).not.toThrow();

    const lines = errorSpy.mock.calls.map((c) => JSON.stringify(c));
    expect(lines.some((l) => l.includes(bad.id) && l.includes('triggers'))).toBe(true);
    expect(lines.some((l) => l.includes(wf.id) && l.includes('edges_json'))).toBe(true);
    // The API still lists the healthy job.
    const res = await app.inject({ method: 'GET', url: '/api/jobs' });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).toContain(good.id);
  });
});
