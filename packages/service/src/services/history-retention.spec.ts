// ---------------------------------------------------------------------------
// SyncVault — the run history is pruned (review 2026-11-12 #37)
// ---------------------------------------------------------------------------
// Every run wrote one log row per copied file and nothing ever removed them.
// Finished runs older than the setting (default 90 days, 0 = for ever) are
// pruned at start and once a day, in chunks with the event loop turning in
// between.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { HISTORY_RETENTION_DAYS_KEY } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';

const DAY = 24 * 60 * 60 * 1000;

describe('history retention (review 2026-11-12 #37)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
    app.db
      .prepare(
        `INSERT INTO jobs (id,name,type,source,destination,triggers,filters,options,created_at,updated_at)
         VALUES ('job-a','A','backup','{}','{}','[]','{}','{}',1,1)`,
      )
      .run();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
  });

  function seedRun(id: string, ageDays: number, logs: number): void {
    const started = Date.now() - ageDays * DAY;
    app.db
      .prepare(
        `INSERT INTO runs (id, job_id, status, started_at, finished_at) VALUES (?, 'job-a', 'success', ?, ?)`,
      )
      .run(id, started, started + 1000);
    const ins = app.db.prepare(
      `INSERT INTO logs (run_id, level, message, timestamp) VALUES (?, 'info', 'copied', ?)`,
    );
    app.db.transaction(() => {
      for (let i = 0; i < logs; i++) ins.run(id, started);
    })();
  }

  const runIds = (): string[] =>
    (app.db.prepare('SELECT id FROM runs ORDER BY id').all() as { id: string }[]).map((r) => r.id);

  it('prunes finished runs older than 90 days by default, with their logs', async () => {
    seedRun('old', 120, 10);
    seedRun('recent', 5, 10);

    expect(await app.syncEngine.pruneHistory()).toBe(1);

    expect(runIds()).toEqual(['recent']);
    expect(app.db.prepare(`SELECT COUNT(*) AS n FROM logs WHERE run_id = 'old'`).get()).toEqual({
      n: 0,
    });
  });

  it('follows the setting, and 0 keeps the history for ever', async () => {
    seedRun('a', 40, 1);
    seedRun('b', 20, 1);
    seedRun('c', 1, 1);
    app.repos.settings.set(HISTORY_RETENTION_DAYS_KEY, '0');
    expect(await app.syncEngine.pruneHistory()).toBe(0);
    expect(runIds()).toEqual(['a', 'b', 'c']);

    app.repos.settings.set(HISTORY_RETENTION_DAYS_KEY, '30');
    expect(await app.syncEngine.pruneHistory()).toBe(1);
    expect(runIds()).toEqual(['b', 'c']);
  });

  it('works in chunks and lets the event loop turn between them', async () => {
    seedRun('old', 200, 12_000);
    seedRun('recent', 1, 1);

    const pending = app.syncEngine.pruneHistory();
    // Only the first chunk ran synchronously: the old run is still there.
    expect(runIds()).toContain('old');
    let turned = false;
    setImmediate(() => {
      turned = true;
    });

    expect(await pending).toBe(1);
    expect(turned).toBe(true);
    expect(runIds()).toEqual(['recent']);
  });

  it('runs shortly after start and then once a day', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    const spy = vi.spyOn(app.syncEngine, 'pruneHistory').mockResolvedValue(0);

    app.syncEngine.start();
    expect(spy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(spy).toHaveBeenCalledTimes(2);

    app.syncEngine.stop();
    await vi.advanceTimersByTimeAsync(DAY);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a failure is logged and leaves the engine running', async () => {
    seedRun('old', 120, 1);
    vi.spyOn(app.repos.runs, 'pruneHistoryChunk').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    await expect(app.syncEngine.pruneHistory()).resolves.toBe(0);
    expect(runIds()).toEqual(['old']);
  });

  it('the settings route refuses a value it cannot apply and prunes after a valid change', async () => {
    seedRun('old', 40, 1);
    seedRun('new', 1, 1);
    const bad = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { [HISTORY_RETENTION_DAYS_KEY]: '-3' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ code: string }>().code).toBe('invalid-history-retention');

    const ok = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { [HISTORY_RETENTION_DAYS_KEY]: '30' },
    });
    expect(ok.statusCode).toBe(200);
    await vi.waitFor(() => expect(runIds()).toEqual(['new']));
  });
});
