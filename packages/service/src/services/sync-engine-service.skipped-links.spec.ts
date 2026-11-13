// ---------------------------------------------------------------------------
// SyncVault — a link in the source is still named after the copy (review 2026-11-12 #101, #102)
// ---------------------------------------------------------------------------
// The run no longer keeps the scanned trees until it ends; only the source's
// skipped links are kept for the run log. This pins that the log still names
// them (ENG-3) and the copy still lands.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

// A stand-in for the Winston file logger (see sync-engine-service.spec.ts).
const fileLoggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logger.js')>();
  return {
    ...actual,
    getFileLogger: () => fileLoggerMock as unknown as ReturnType<typeof actual.getFileLogger>,
  };
});

describe('SyncEngineService — skipped source links after the copy (#101)', () => {
  let app: FastifyInstance;
  let base: string;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    app = await createTestServer();
    base = mkdtempSync(join(tmpdir(), 'sv-links-'));
    src = join(base, 'src');
    dst = join(base, 'dst');
    mkdirSync(src);
    mkdirSync(dst);
  });

  afterEach(async () => {
    await app.close();
    rmSync(base, { recursive: true, force: true });
  });

  it('logs the link that was not followed and copies the file', async () => {
    writeFileSync(join(src, 'a.txt'), 'A');
    mkdirSync(join(base, 'elsewhere'));
    symlinkSync(join(base, 'elsewhere'), join(src, 'link'));
    const jobId = app.repos.jobs.create({
      name: 'Links',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    }).id;

    const settled = new Promise<void>((resolve) => {
      app.syncEngine.on('job:finished', (e) => {
        if (e.jobId === jobId) resolve();
      });
      app.syncEngine.on('job:error', (e) => {
        if (e.jobId === jobId) resolve();
      });
    });
    const runId = app.syncEngine.runJob(jobId);
    await settled;

    expect(readFileSync(join(dst, 'a.txt'), 'utf-8')).toBe('A');
    const messages = app.repos.logs
      .findByRunId(runId, { limit: 200, offset: 0 })
      .map((l) => l.message);
    expect(messages).toContain('Link / junction in the source not followed: link');
    // #102: the scanner reports to the app's file log, once per scan, and
    // not to the console line by line.
    expect(fileLoggerMock.info).toHaveBeenCalledWith(
      expect.stringContaining('not followed'),
      expect.objectContaining({ root: src, links: 1, errors: 0 }),
    );
  });
});
