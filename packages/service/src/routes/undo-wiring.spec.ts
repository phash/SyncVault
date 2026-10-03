// ---------------------------------------------------------------------------
// SyncVault — undo wiring, end to end through the service (TST-4)
// ---------------------------------------------------------------------------
// The executor only writes undo backups when the SERVICE hands it an undoDir,
// and the Undo page only works when the service persists the rows and the
// restore route accepts backups from that same directory (SVC-4). Each piece
// had unit tests; nothing proved they were connected. This spec runs a real
// overwriting sync through `createServer({ undoDir })` and restores through
// the HTTP route, asserting bytes on disk at every step.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

describe('undo wiring (TST-4)', () => {
  let app: FastifyInstance;
  let src: string;
  let dst: string;
  let undoDir: string;

  beforeEach(async () => {
    src = mkdtempSync(join(tmpdir(), 'sv-undo-src-'));
    dst = mkdtempSync(join(tmpdir(), 'sv-undo-dst-'));
    undoDir = mkdtempSync(join(tmpdir(), 'sv-undo-trash-'));
    app = await createTestServer({ undoDir });
  });

  afterEach(async () => {
    await app.close();
    for (const d of [src, dst, undoDir]) rmSync(d, { recursive: true, force: true });
  });

  it('an overwrite leaves an undo row + backup file, and restore brings the old bytes back', async () => {
    writeFileSync(join(dst, 'report.txt'), 'OLD version in the backup');
    utimesSync(join(dst, 'report.txt'), new Date(2020, 0, 1), new Date(2020, 0, 1));
    writeFileSync(join(src, 'report.txt'), 'NEW version from the source');

    const job = app.repos.jobs.create({
      name: 'Undo wiring',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: {
        conflictStrategy: 'newer-wins' as never,
        retryCount: 0,
        retryDelayMs: 0,
        versionBackup: false,
        deleteOrphans: false,
      },
      enabled: true,
    });
    const finished = new Promise<string>((resolve) => {
      app.syncEngine.once('job:finished', (e) => resolve(e.status));
      app.syncEngine.once('job:error', () => resolve('error'));
    });
    const runId = app.syncEngine.runJob(job.id);
    expect(await finished).toBe('success');
    expect(readFileSync(join(dst, 'report.txt'), 'utf-8')).toBe('NEW version from the source');

    const items = app.repos.undo.findByRunId(runId);
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.action).toBe('overwrite');
    expect(item.backupPath.startsWith(undoDir)).toBe(true);
    expect(readFileSync(item.backupPath, 'utf-8')).toBe('OLD version in the backup');

    const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });

    expect(res.statusCode).toBe(200);
    expect(readFileSync(join(dst, 'report.txt'), 'utf-8')).toBe('OLD version in the backup');
    expect(existsSync(item.backupPath)).toBe(false);
    expect(app.repos.undo.findById(item.id)).toBeNull();
  });
});
