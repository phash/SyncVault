// ---------------------------------------------------------------------------
// SyncVault — undo retention settings, applied (review 2026-11-12 #13)
// ---------------------------------------------------------------------------
// "Wiederherstellen > Automatische Bereinigung" saved a maximum age and size
// and confirmed it — and nothing read them: every undo copy was kept exactly
// 30 days, with no size limit. Real syncs, real files in the undo-trash.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const KB = 1024;

describe('undo retention settings (review 2026-11-12 #13)', () => {
  let app: FastifyInstance;
  let src: string;
  let dst: string;
  let undoDir: string;

  beforeEach(async () => {
    src = mkdtempSync(join(tmpdir(), 'sv-ret-src-'));
    dst = mkdtempSync(join(tmpdir(), 'sv-ret-dst-'));
    undoDir = mkdtempSync(join(tmpdir(), 'sv-ret-trash-'));
    app = await createTestServer({ undoDir });
  });

  afterEach(async () => {
    await app.close();
    for (const d of [src, dst, undoDir]) rmSync(d, { recursive: true, force: true });
  });

  /** Destination files older than the source ones, so the run overwrites them. */
  function prepareOverwrites(files: Record<string, number>): void {
    for (const [name, size] of Object.entries(files)) {
      writeFileSync(join(dst, name), Buffer.alloc(size, 'o'));
      utimesSync(join(dst, name), new Date(2020, 0, 1), new Date(2020, 0, 1));
      writeFileSync(join(src, name), Buffer.alloc(size, 'n'));
    }
  }

  async function runOverwritingJob(): Promise<string> {
    const job = app.repos.jobs.create({
      name: 'Retention',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    });
    const finished = new Promise<string>((resolve) => {
      app.syncEngine.once('job:finished', (e) => resolve(e.status));
      app.syncEngine.once('job:error', () => resolve('error'));
    });
    const runId = app.syncEngine.runJob(job.id);
    expect(await finished).toBe('success');
    return runId;
  }

  async function putSettings(values: Record<string, string>): Promise<number> {
    const res = await app.inject({ method: 'PUT', url: '/api/settings', payload: values });
    return res.statusCode;
  }

  it('writes new undo entries with the age the user set', async () => {
    expect(await putSettings({ undoAgeLimitDays: '1' })).toBe(200);
    prepareOverwrites({ 'a.txt': 10 });

    const runId = await runOverwritingJob();

    const [item] = app.repos.undo.findByRunId(runId);
    expect(item).toBeDefined();
    expect(Math.abs(item!.expiresAt - (Date.now() + DAY))).toBeLessThan(60_000);
  });

  it('keeps the undo copies under the size limit, oldest removed first, on disk too', async () => {
    expect(await putSettings({ undoMaxSizeMb: '1' })).toBe(200);
    prepareOverwrites({ 'one.bin': 600 * KB, 'two.bin': 600 * KB, 'three.bin': 600 * KB });

    const runId = await runOverwritingJob();

    await vi.waitFor(() => expect(app.repos.undo.findByRunId(runId)).toHaveLength(1), {
      timeout: 5_000,
    });
    expect(app.repos.undo.totalSize()).toBeLessThanOrEqual(1024 * KB);
    const kept = app.repos.undo.findByRunId(runId)[0]!;
    expect(existsSync(kept.backupPath)).toBe(true);
    // The removed copies are gone from the undo-trash as well.
    const present = (): string[] =>
      ['one.bin', 'two.bin', 'three.bin'].filter((f) => existsSync(join(undoDir, runId, f)));
    await vi.waitFor(() => expect(present()).toHaveLength(1), { timeout: 5_000 });
    const files = present();
    expect(kept.backupPath).toBe(join(undoDir, runId, files[0]!));

    // The one that is left still restores.
    const name = files[0]!;
    const res = await app.inject({ method: 'POST', url: `/api/undo/${kept.id}/restore` });
    expect(res.statusCode).toBe(200);
    expect(readFileSync(join(dst, name)).every((b) => b === 'o'.charCodeAt(0))).toBe(true);
  }, 15_000);

  it('a lowered age removes older entries and their files right away', async () => {
    const job = app.repos.jobs.create({
      name: 'Old run',
      description: '',
      type: 'backup' as never,
      source: { type: 'local', path: src },
      destination: { type: 'local', path: dst },
      triggers: [],
      filters: {},
      options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
      enabled: true,
    });
    const run = app.repos.runs.create({ jobId: job.id });
    const backupPath = join(undoDir, run.id, 'old.txt');
    mkdirSync(join(undoDir, run.id), { recursive: true });
    writeFileSync(backupPath, 'old copy');
    const item = app.repos.undo.create({
      runId: run.id,
      originalPath: join(dst, 'old.txt'),
      backupPath,
      action: 'delete',
      size: 8,
      expiresAt: Date.now() + 27 * DAY,
    });
    // Written three days ago — the age the retention judges (not the run start).
    app.db
      .prepare('UPDATE undo_items SET created_at = ? WHERE id = ?')
      .run(Date.now() - 3 * DAY, item.id);

    expect(await putSettings({ undoAgeLimitDays: '2' })).toBe(200);

    await vi.waitFor(() => expect(app.repos.undo.findById(item.id)).toBeNull(), { timeout: 5_000 });
    await vi.waitFor(() => expect(existsSync(backupPath)).toBe(false), { timeout: 5_000 });
  }, 15_000);

  // Review 2026-11-12 #14: the sweep ran synchronously inside start() — in
  // embedded mode on the Electron main thread, before the window was ready.
  describe('the sweep at engine start', () => {
    afterEach(() => {
      app.syncEngine.stop();
      vi.useRealTimers();
    });

    it('runs a few seconds after start, not inside it', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const purge = vi.spyOn(app.repos.undo, 'retentionCandidates');

      app.syncEngine.start();
      expect(purge).not.toHaveBeenCalled();

      vi.advanceTimersByTime(5_000);
      expect(purge).toHaveBeenCalledTimes(1);
    });

    it('does not run when the engine stops first', () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const purge = vi.spyOn(app.repos.undo, 'retentionCandidates');

      app.syncEngine.start();
      app.syncEngine.stop();
      vi.advanceTimersByTime(10_000);
      expect(purge).not.toHaveBeenCalled();
    });
  });

  // Review 2026-11-12 #151: a restored config DB can name any path in an undo
  // row. The sweep and the job-delete cleanup deleted whatever it named.
  describe('only ever deletes inside the undo-trash', () => {
    let outside: string;
    beforeEach(() => {
      outside = mkdtempSync(join(tmpdir(), 'sv-ret-outside-'));
    });
    afterEach(() => {
      rmSync(outside, { recursive: true, force: true });
    });

    function jobWithRun(runId?: string): { jobId: string; runId: string } {
      const job = app.repos.jobs.create({
        name: 'Crafted',
        description: '',
        type: 'backup' as never,
        source: { type: 'local', path: src },
        destination: { type: 'local', path: dst },
        triggers: [],
        filters: {},
        options: { conflictStrategy: 'newer-wins' as never, deleteOrphans: false },
        enabled: true,
      });
      const run = app.repos.runs.create({ jobId: job.id });
      if (runId === undefined) return { jobId: job.id, runId: run.id };
      app.db.prepare('UPDATE runs SET id = ? WHERE id = ?').run(runId, run.id);
      return { jobId: job.id, runId };
    }

    function expiredRow(runId: string, backupPath: string): string {
      return app.repos.undo.create({
        runId,
        originalPath: join(dst, 'x'),
        backupPath,
        action: 'delete',
        size: 1,
        expiresAt: Date.now() - DAY,
      }).id;
    }

    it('drops a row that names a file outside the trash and leaves the file', async () => {
      const keep = join(outside, 'keep.txt');
      writeFileSync(keep, 'thesis');
      const id = expiredRow(jobWithRun().runId, keep);

      await app.syncEngine.applyUndoRetention();

      expect(app.repos.undo.findById(id)).toBeNull();
      expect(existsSync(keep)).toBe(true);
      expect(existsSync(outside)).toBe(true);
    });

    it('still removes an expired copy inside the trash and its empty run folder', async () => {
      const { runId } = jobWithRun();
      mkdirSync(join(undoDir, runId));
      const copy = join(undoDir, runId, 'a.txt');
      writeFileSync(copy, 'old');
      expiredRow(runId, copy);

      await app.syncEngine.applyUndoRetention();

      expect(existsSync(copy)).toBe(false);
      expect(existsSync(join(undoDir, runId))).toBe(false);
      expect(existsSync(undoDir)).toBe(true);
    });

    it.skipIf(process.platform === 'win32')(
      'does not follow a link in the trash to a file outside it',
      async () => {
        const { symlinkSync } = await import('node:fs');
        const keep = join(outside, 'keep.txt');
        writeFileSync(keep, 'thesis');
        const { runId } = jobWithRun();
        mkdirSync(join(undoDir, runId));
        const link = join(undoDir, runId, 'link');
        symlinkSync(keep, link);
        expiredRow(runId, link);

        await app.syncEngine.applyUndoRetention();

        expect(existsSync(keep)).toBe(true);
      },
    );

    // Review 2026-11-12 #173: the rows went first. A copy that could not be
    // removed at that moment (held open by a scanner, a backup agent) lost its
    // row and stayed in the trash for good — invisible and outside the cap.
    const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0;

    it.runIf(posixUser)('keeps the row of a copy it could not remove, and retries', async () => {
      const { runId } = jobWithRun();
      const folder = join(undoDir, runId);
      mkdirSync(folder);
      const stuck = join(folder, 'stuck.txt');
      writeFileSync(stuck, 'held open');
      const idStuck = expiredRow(runId, stuck);
      const other = join(undoDir, 'other');
      mkdirSync(other);
      const free = join(other, 'free.txt');
      writeFileSync(free, 'free');
      const idFree = expiredRow(runId, free);
      chmodSync(folder, 0o555); // the unlink fails, like a file held open
      try {
        await app.syncEngine.applyUndoRetention();
      } finally {
        chmodSync(folder, 0o755);
      }

      expect(app.repos.undo.findById(idStuck)).not.toBeNull();
      expect(existsSync(stuck)).toBe(true);
      expect(app.repos.undo.findById(idFree)).toBeNull();
      expect(existsSync(free)).toBe(false);

      await app.syncEngine.applyUndoRetention();

      expect(app.repos.undo.findById(idStuck)).toBeNull();
      expect(existsSync(stuck)).toBe(false);
    });

    it.runIf(posixUser)('keeps the row when the copy cannot even be looked at', async () => {
      const { runId } = jobWithRun();
      const folder = join(undoDir, runId);
      mkdirSync(folder);
      const copy = join(folder, 'a.txt');
      writeFileSync(copy, 'old');
      const id = expiredRow(runId, copy);
      chmodSync(folder, 0o000); // lstat fails with EACCES — not "outside the trash"
      try {
        await app.syncEngine.applyUndoRetention();
      } finally {
        chmodSync(folder, 0o755);
      }
      expect(app.repos.undo.findById(id)).not.toBeNull();
      expect(existsSync(copy)).toBe(true);
    });

    it('deleting a job never removes the trash itself or what lies beside it', async () => {
      // Its own server whose trash sits inside `outside`: a run id of '..'
      // must never reach anything above that folder, even with the bug.
      await app.close();
      const trash = join(outside, 'trash');
      mkdirSync(trash);
      app = await createTestServer({ undoDir: trash });
      const sentinel = join(outside, 'sentinel.txt');
      writeFileSync(sentinel, 'keep');
      const { jobId, runId } = jobWithRun('..');
      expect(app.repos.runs.findByJobId(jobId).map((r) => r.id)).toEqual([runId]);

      const res = await app.inject({ method: 'DELETE', url: `/api/jobs/${jobId}` });
      expect(res.statusCode).toBeLessThan(300);

      expect(existsSync(trash)).toBe(true);
      expect(existsSync(sentinel)).toBe(true);
    });
  });

  it('refuses values the engine could not apply', async () => {
    expect(await putSettings({ undoMaxSizeMb: 'abc' })).toBe(400);
    expect(await putSettings({ undoMaxSizeMb: '0' })).toBe(400);
    expect(await putSettings({ undoAgeLimitDays: '400' })).toBe(400);
    expect(app.repos.settings.get('undoMaxSizeMb')).toBeNull();
  });
});
