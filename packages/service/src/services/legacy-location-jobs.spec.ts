// ---------------------------------------------------------------------------
// A job saved with an FTP / SFTP location before those adapters were removed
// (adapters 2026-10-03, location schemas field feedback 2026-12).
//
// Such a row is the user's data: it stays listed and editable, it is never
// dropped, and the engine start does not trip over it. It is not runnable —
// a run of it ends as an error with the stable code
// `LOCATION_TYPE_UNSUPPORTED` (a schedule tick leaves that row in the
// history too) — and nothing of the old connection (host, user, password,
// private key) leaves the service.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RunStatus, LOCATION_TYPE_UNSUPPORTED_CODE } from '@syncvault/core';
import { createTestServer, makeJobPayload } from '../test-helpers.js';

const FTP_SOURCE = {
  type: 'ftp',
  host: 'ftp.example.com',
  port: 21,
  username: 'alice',
  password: 'hunter2-ftp',
  path: '/backup',
  secure: false,
};
const SFTP_DEST = {
  type: 'sftp',
  host: 'sftp.example.com',
  port: 22,
  username: 'bob',
  password: 'hunter2-sftp',
  privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----SECRET',
  path: '/remote',
};

function insertLegacyJob(
  app: FastifyInstance,
  id: string,
  source: unknown,
  destination: unknown,
): void {
  app.db
    .prepare(
      `INSERT INTO jobs (id, name, description, type, source, destination, triggers, filters, options, enabled, created_at, updated_at)
       VALUES (?, ?, NULL, 'backup', ?, ?, ?, '{}', '{"conflictStrategy":"newer-wins","deleteOrphans":false}', 1, ?, ?)`,
    )
    .run(
      id,
      `Legacy ${id}`,
      JSON.stringify(source),
      JSON.stringify(destination),
      JSON.stringify([{ type: 'schedule', cron: '0 2 * * *' }]),
      1,
      1,
    );
}

async function waitForFinishedRun(
  app: FastifyInstance,
  jobId: string,
): Promise<{ status: string; errorCode?: string | null; errorMessage: string | null }> {
  for (let i = 0; i < 100; i++) {
    const run = app.repos.runs.findByJobId(jobId).find((r) => r.status !== RunStatus.Running);
    if (run) return run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no finished run for ${jobId}`);
}

describe('a stored job with a removed location type (ftp / sftp)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    app?.syncEngine.stop();
    await app?.close();
    app = undefined;
  });

  it('does not stop the engine start; the job is listed without any connection data', async () => {
    app = await createTestServer();
    const good = await app.inject({ method: 'POST', url: '/api/jobs', payload: makeJobPayload() });
    expect(good.statusCode).toBe(201);
    insertLegacyJob(app, 'legacy-ftp', FTP_SOURCE, { type: 'local', path: '/tmp/dst' });
    insertLegacyJob(app, 'legacy-sftp', { type: 'local', path: '/tmp/src' }, SFTP_DEST);

    expect(() => app?.syncEngine.start({ fireSystemStart: false })).not.toThrow();

    const res = await app.inject({ method: 'GET', url: '/api/jobs' });
    expect(res.statusCode).toBe(200);
    const jobs = res.json<{ data: Array<{ id: string; source: unknown; destination: unknown }> }>()
      .data;
    expect(jobs).toHaveLength(3);
    expect(jobs.find((j) => j.id === 'legacy-ftp')?.source).toEqual({
      type: 'unsupported',
      adapter: 'ftp',
    });
    expect(jobs.find((j) => j.id === 'legacy-sftp')?.destination).toEqual({
      type: 'unsupported',
      adapter: 'sftp',
    });
    const detail = await app.inject({ method: 'GET', url: '/api/jobs/legacy-sftp' });
    for (const body of [res.body, detail.body]) {
      for (const secret of ['hunter2', 'SECRET', 'alice', 'bob', 'example.com']) {
        expect(body).not.toContain(secret);
      }
    }
  });

  it('a run of it ends as an error with LOCATION_TYPE_UNSUPPORTED, naming the type', async () => {
    app = await createTestServer();
    insertLegacyJob(app, 'legacy-ftp', FTP_SOURCE, { type: 'local', path: '/tmp/dst' });

    const res = await app.inject({ method: 'POST', url: '/api/jobs/legacy-ftp/run' });
    expect(res.statusCode).toBe(202);

    const run = await waitForFinishedRun(app, 'legacy-ftp');
    expect(run.status).toBe(RunStatus.Error);
    expect(run.errorCode).toBe(LOCATION_TYPE_UNSUPPORTED_CODE);
    expect(run.errorMessage).toContain('"ftp"');
    expect(LOCATION_TYPE_UNSUPPORTED_CODE).toBe('LOCATION_TYPE_UNSUPPORTED');
  });

  it('stays editable: disabling it keeps the stored row, a local folder makes it runnable', async () => {
    app = await createTestServer();
    insertLegacyJob(app, 'legacy-ftp', FTP_SOURCE, { type: 'local', path: '/tmp/dst' });

    const disable = await app.inject({
      method: 'PUT',
      url: '/api/jobs/legacy-ftp',
      payload: { enabled: false },
    });
    expect(disable.statusCode).toBe(200);
    const row = app.db.prepare('SELECT source FROM jobs WHERE id = ?').get('legacy-ftp') as {
      source: string;
    };
    expect(JSON.parse(row.source)).toEqual(FTP_SOURCE);

    const fix = await app.inject({
      method: 'PUT',
      url: '/api/jobs/legacy-ftp',
      payload: { source: { type: 'local', path: '/tmp/src' } },
    });
    expect(fix.statusCode).toBe(200);
    expect(app.repos.jobs.findById('legacy-ftp')?.source).toEqual({
      type: 'local',
      path: '/tmp/src',
    });
  });

  it('can be deleted', async () => {
    app = await createTestServer();
    insertLegacyJob(app, 'legacy-ftp', FTP_SOURCE, SFTP_DEST);

    const res = await app.inject({ method: 'DELETE', url: '/api/jobs/legacy-ftp' });

    expect(res.statusCode).toBe(204);
    expect(app.repos.jobs.findById('legacy-ftp')).toBeNull();
  });
});
