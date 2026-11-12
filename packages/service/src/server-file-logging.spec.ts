// ---------------------------------------------------------------------------
// SyncVault — errors reach the log FILE, also without a Fastify logger
// ---------------------------------------------------------------------------
// Review 2026-11-12 #71: the desktop app runs Fastify with `logger: false`,
// so every `app.log.error(…)` — all HTTP 500s, a failed "Jetzt starten", a
// failed undo restore, a scheduled Sicherung that could not even start — was
// written nowhere. A field report had nothing to go on.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from './server.js';
import { getFileLogger, logRouteError, logRouteWarn } from './logger.js';
import { applyTestAllowlist, makeJobPayload } from './test-helpers.js';

async function readLogs(logDir: string, prefix: 'error-' | 'app-'): Promise<string> {
  const names = (await readdir(logDir)).filter((n) => n.startsWith(prefix) && n.endsWith('.log'));
  const parts = await Promise.all(names.map((n) => readFile(path.join(logDir, n), 'utf8')));
  return parts.join('');
}

/** Winston writes asynchronously: wait until `needle` is in the file. */
async function waitForLog(
  logDir: string,
  prefix: 'error-' | 'app-',
  needle: string,
): Promise<string> {
  const deadline = Date.now() + 3_000;
  let text = '';
  while (Date.now() < deadline) {
    text = await readLogs(logDir, prefix).catch(() => '');
    if (text.includes(needle)) return text;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return text;
}

/** A marker line: everything logged before it has been flushed. */
async function settleLog(logDir: string): Promise<string> {
  const marker = `marker-${Math.random().toString(36).slice(2)}`;
  getFileLogger().error(marker);
  return waitForLog(logDir, 'error-', marker);
}

describe('file logging without a Fastify logger (embedded mode)', () => {
  let logDir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    logDir = await mkdtemp(path.join(tmpdir(), 'sv-filelog-'));
    app = await createServer({ dbPath: ':memory:', logger: false, logDir, enableAuth: false });
    app.get('/api/__boom/:id', () => {
      throw Object.assign(new Error('boom at /secret/path/file.txt'), { code: 'EPERM' });
    });
    app.get('/api/__teapot', () => {
      throw Object.assign(new Error('not for you'), { statusCode: 418 });
    });
    await app.ready();
    applyTestAllowlist(app);
  });

  afterEach(async () => {
    await app.close();
    await rm(logDir, { recursive: true, force: true });
  });

  it('an unhandled 500 is written to the error log; the response stays path-free', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/__boom/42?token=sekret' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Internal server error', code: 'EPERM' });

    const text = await waitForLog(logDir, 'error-', 'Unhandled request error');
    expect(text).toContain('Unhandled request error');
    // The matched route pattern — never the raw URL with its query (SVC-19).
    expect(text).toContain('/api/__boom/:id');
    expect(text).not.toContain('sekret');
    expect(text).toContain('EPERM');
    expect(text).toContain('boom at /secret/path/file.txt');
  });

  it('a 4xx is not written to the error log', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/__teapot' });
    expect(res.statusCode).toBe(418);
    const text = await settleLog(logDir);
    expect(text).not.toContain('Unhandled request error');
  });

  it('a route-level failure (job run) is written with its job id', async () => {
    const original = app.syncEngine.runJob.bind(app.syncEngine);
    app.syncEngine.runJob = (): string => {
      throw Object.assign(new Error('EACCES: /srv/data'), { code: 'EACCES' });
    };
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/jobs',
        payload: makeJobPayload(),
      });
      expect(created.statusCode, created.body).toBeLessThan(300);
      const jobId = created.json<{ data: { id: string } }>().data.id;
      const res = await app.inject({ method: 'POST', url: `/api/jobs/${jobId}/run` });
      expect(res.statusCode).toBe(500);
      expect(res.body).not.toContain('/srv/data');
      const text = await waitForLog(logDir, 'error-', 'Job run failed');
      expect(text).toContain('Job run failed');
      expect(text).toContain(jobId);
      expect(text).toContain('EACCES');
    } finally {
      app.syncEngine.runJob = original;
    }
  });

  it('a triggered Sicherung that cannot start is written with its workflow id', async () => {
    app.syncEngine.start();
    app.syncEngine.triggerWorkflowDebounced('wf-does-not-exist', 0);
    const text = await waitForLog(logDir, 'error-', 'Workflow file-watcher trigger error');
    expect(text).toContain('Workflow file-watcher trigger error');
    expect(text).toContain('wf-does-not-exist');
  });

  it('a trigger that fires after the engine stopped is not an error', async () => {
    app.syncEngine.start();
    app.syncEngine.stop();
    // Runs synchronously into ENGINE_STOPPED (expected during shutdown).
    await app.syncEngine.runWorkflow('wf-any').catch(() => undefined);
    app.syncEngine.triggerWorkflowDebounced('wf-after-stop', 0);
    // It is still noted — in the app log, at info level …
    const all = await waitForLog(logDir, 'app-', 'wf-after-stop');
    expect(all).toContain('the engine is stopped');
    // … but not as an error.
    const text = await settleLog(logDir);
    expect(text).not.toContain('wf-after-stop');
  });
});

describe('logRouteError / logRouteWarn', () => {
  let logDir: string;
  let app: FastifyInstance;

  beforeEach(async () => {
    logDir = await mkdtemp(path.join(tmpdir(), 'sv-filelog-'));
    app = await createServer({ dbPath: ':memory:', logger: false, logDir, enableAuth: false });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await rm(logDir, { recursive: true, force: true });
  });

  it('writes to the Fastify logger AND the file', async () => {
    const calls: Array<[string, object, string]> = [];
    const log = {
      error: (obj: object, msg: string): void => void calls.push(['error', obj, msg]),
      warn: (obj: object, msg: string): void => void calls.push(['warn', obj, msg]),
    };
    logRouteError(log, 'Restore failed here', { undoId: 'u1', err: new Error('EBUSY x') });
    logRouteWarn(log, 'Leftover copy', { undoId: 'u2' });
    expect(calls.map(([level, , msg]) => [level, msg])).toEqual([
      ['error', 'Restore failed here'],
      ['warn', 'Leftover copy'],
    ]);
    const errors = await waitForLog(logDir, 'error-', 'Restore failed here');
    expect(errors).toContain('"undoId":"u1"');
    expect(errors).toContain('EBUSY x');
    expect(errors).not.toContain('Leftover copy');
    const all = await waitForLog(logDir, 'app-', 'Leftover copy');
    expect(all).toContain('"undoId":"u2"');
  });
});
