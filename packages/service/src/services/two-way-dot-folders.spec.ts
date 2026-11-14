// ---------------------------------------------------------------------------
// Follow-up of review 2026-11-12 #50: a NEW two-way job leaves out names that
// start with a dot (the builder's default, `includeHidden` absent). Real
// engine, real folders: a NAS destination's .snapshot / .@__thumb trees must
// not be copied back into the user's local folder, while ordinary
// destination-only files still are.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { ConflictStrategy, JobType } from '@syncvault/core';
import { createTestServer } from '../test-helpers.js';

describe('two-way job without dot names (#50 follow-up)', () => {
  let app: FastifyInstance;
  let root: string;
  let src: string;
  let dst: string;

  beforeEach(async () => {
    app = await createTestServer();
    root = mkdtempSync(join(tmpdir(), 'sv-twoway-dot-'));
    src = join(root, 'local');
    dst = join(root, 'nas');
    mkdirSync(src);
    mkdirSync(join(dst, '.snapshot', 'daily.0'), { recursive: true });
    mkdirSync(join(dst, '.@__thumb'), { recursive: true });
  });

  afterEach(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('copies the ordinary destination file back and leaves .snapshot and .@__thumb on the NAS', async () => {
    writeFileSync(join(dst, '.snapshot', 'daily.0', 'old.docx'), 'snapshot copy');
    writeFileSync(join(dst, '.@__thumb', 'photo.jpg'), 'thumb');
    writeFileSync(join(dst, 'brief.docx'), 'from the NAS');
    writeFileSync(join(src, 'local.txt'), 'local');
    const job = app.repos.jobs.create({
      name: 'Two-way',
      description: '',
      type: JobType.SyncTwo,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
      enabled: true,
    });

    const done = new Promise<void>((resolve) => {
      app.syncEngine.once('job:finished', () => resolve());
      app.syncEngine.once('job:error', () => resolve());
    });
    app.syncEngine.runJob(job.id);
    await done;

    expect(readFileSync(join(src, 'brief.docx'), 'utf8')).toBe('from the NAS');
    expect(readFileSync(join(dst, 'local.txt'), 'utf8')).toBe('local');
    expect(existsSync(join(src, '.snapshot'))).toBe(false);
    expect(existsSync(join(src, '.@__thumb'))).toBe(false);
    expect(readFileSync(join(dst, '.snapshot', 'daily.0', 'old.docx'), 'utf8')).toBe(
      'snapshot copy',
    );
  });
});
