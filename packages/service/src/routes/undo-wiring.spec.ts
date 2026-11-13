// ---------------------------------------------------------------------------
// SyncVault — undo wiring, end to end through the service (TST-4)
// ---------------------------------------------------------------------------
// The executor only writes undo backups when the SERVICE hands it an undoDir,
// and the Undo page only works when the service persists the rows and the
// restore route accepts backups from that same directory (SVC-4). Each piece
// had unit tests; nothing proved they were connected. This spec runs a real
// overwriting sync through `createServer({ undoDir })` and restores through
// the HTTP route, asserting bytes on disk at every step.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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

  // Deleting a job deletes its restore copies (SyncEngineService.deleteJob):
  // the rows cascade with the runs, so a backup file left behind could never
  // be restored from the UI anyway. The Jobs page confirmation says so; this
  // pins that the Undo list really stops offering them.
  it('deleting the job removes its items from the Undo list and their backup files', async () => {
    writeFileSync(join(dst, 'report.txt'), 'OLD');
    utimesSync(join(dst, 'report.txt'), new Date(2020, 0, 1), new Date(2020, 0, 1));
    writeFileSync(join(src, 'report.txt'), 'NEW');
    const job = app.repos.jobs.create({
      name: 'Undo then delete',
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
    app.syncEngine.runJob(job.id);
    expect(await finished).toBe('success');

    const before = await app.inject({ method: 'GET', url: '/api/undo' });
    const listed = before.json<{ data: Array<{ id: string; backupPath: string }> }>().data;
    expect(listed).toHaveLength(1);
    const backupPath = listed[0]!.backupPath;
    expect(existsSync(backupPath)).toBe(true);

    const del = await app.inject({ method: 'DELETE', url: `/api/jobs/${job.id}` });
    expect(del.statusCode).toBe(204);

    const after = await app.inject({ method: 'GET', url: '/api/undo' });
    expect(after.json<{ data: unknown[] }>().data).toEqual([]);
    expect(existsSync(backupPath)).toBe(false);
    // The user's destination file itself is untouched by the job delete.
    expect(readFileSync(join(dst, 'report.txt'), 'utf-8')).toBe('NEW');
  });

  // Review 2026-11-12 #46: a workflow that replaced a destination file kept
  // no copy of the previous version. Now it goes to the same undo trash, with
  // a row on the workflow's run, and the Undo page restores it.
  describe('workflows (#46)', () => {
    function copyWorkflow(): string {
      return app.repos.workflows.create({
        name: 'Kopie',
        description: '',
        steps: [
          { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 'dest-1',
            type: 'destination',
            config: { path: dst },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' }],
        triggers: [],
        enabled: false,
      }).id;
    }

    async function run(workflowId: string): Promise<{ runId: string; status: string }> {
      const finished = new Promise<{ runId: string; status: string }>((resolve) => {
        app.syncEngine.once('workflow:finished', (e: { runId: string; status: string }) =>
          resolve(e),
        );
      });
      await app.syncEngine.runWorkflow(workflowId);
      return finished;
    }

    async function overwriteOnce(): Promise<{ workflowId: string; runId: string }> {
      writeFileSync(join(src, 'report.txt'), 'OLD version');
      const workflowId = copyWorkflow();
      expect((await run(workflowId)).status).toBe('success');
      writeFileSync(join(src, 'report.txt'), 'NEW version, longer');
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(src, 'report.txt'), later, later);
      const second = await run(workflowId);
      expect(second.status).toBe('success');
      expect(readFileSync(join(dst, 'report.txt'), 'utf-8')).toBe('NEW version, longer');
      return { workflowId, runId: second.runId };
    }

    it('keeps the replaced version with a row on the run, and restores it', async () => {
      const { runId } = await overwriteOnce();
      const items = app.repos.undo.findByRunId(runId);
      expect(items).toHaveLength(1);
      const item = items[0]!;
      expect(item.action).toBe('overwrite');
      expect(item.backupPath.startsWith(undoDir)).toBe(true);
      expect(readFileSync(item.backupPath, 'utf-8')).toBe('OLD version');

      const res = await app.inject({ method: 'POST', url: `/api/undo/${item.id}/restore` });
      expect(res.statusCode).toBe(200);
      expect(readFileSync(join(dst, 'report.txt'), 'utf-8')).toBe('OLD version');
      expect(app.repos.undo.findById(item.id)).toBeNull();
    });

    it('deleting the workflow removes its items from the Undo list and their backup files', async () => {
      const { workflowId, runId } = await overwriteOnce();
      const [item] = app.repos.undo.findByRunId(runId);
      expect(item).toBeDefined();
      expect(await app.syncEngine.deleteWorkflow(workflowId)).toBe('deleted');
      expect(app.repos.undo.findById(item!.id)).toBeNull();
      expect(existsSync(item!.backupPath)).toBe(false);
      expect(existsSync(join(undoDir, runId))).toBe(false);
      expect(readFileSync(join(dst, 'report.txt'), 'utf-8')).toBe('NEW version, longer');
    });

    // Follow-up of #46: a job run sweeps the trash after writing undo rows;
    // a workflow run did not, so the size limit (#13) waited for the timer.
    it('a workflow run that wrote undo rows sweeps the trash when it ends', async () => {
      writeFileSync(join(src, 'report.txt'), 'OLD version');
      const workflowId = copyWorkflow();
      expect((await run(workflowId)).status).toBe('success');
      writeFileSync(join(src, 'report.txt'), 'NEW version, longer');
      const later = new Date(Date.now() + 60_000);
      utimesSync(join(src, 'report.txt'), later, later);
      const sweep = vi.spyOn(
        app.syncEngine as unknown as { sweepExpiredUndo: () => Promise<void> },
        'sweepExpiredUndo',
      );
      expect((await run(workflowId)).status).toBe('success');
      await vi.waitFor(() => expect(sweep).toHaveBeenCalled());
    });

    // Follow-up of #46: the files went BEFORE the database delete; a failed
    // delete left rows that pointed at removed backups.
    it('a workflow delete that fails keeps the backup files', async () => {
      const { workflowId, runId } = await overwriteOnce();
      const [item] = app.repos.undo.findByRunId(runId);
      vi.spyOn(app.repos.workflows, 'delete').mockReturnValue(false);
      expect(await app.syncEngine.deleteWorkflow(workflowId)).toBe('not-found');
      expect(app.repos.undo.findById(item!.id)).not.toBeNull();
      expect(readFileSync(item!.backupPath, 'utf-8')).toBe('OLD version');
    });

    // Follow-up of #46: a builder save that changes the kind (APP-10)
    // deletes the old workflow. The previous versions #46 keeps must survive
    // that: `keepUndo` keeps the rows (without a run) and their files.
    it('a delete with keepUndo keeps the rows (without their run) and the files, restorable', async () => {
      const { workflowId, runId } = await overwriteOnce();
      const [item] = app.repos.undo.findByRunId(runId);

      const res = await app.inject({
        method: 'DELETE',
        url: `/api/workflows/${workflowId}?keepUndo=true`,
      });

      expect(res.statusCode).toBe(204);
      expect(app.repos.workflows.findById(workflowId)).toBeNull();
      const kept = app.repos.undo.findById(item!.id);
      expect(kept?.runId).toBeNull();
      expect(readFileSync(item!.backupPath, 'utf-8')).toBe('OLD version');
      const restore = await app.inject({ method: 'POST', url: `/api/undo/${item!.id}/restore` });
      expect(restore.statusCode).toBe(200);
      expect(readFileSync(join(dst, 'report.txt'), 'utf-8')).toBe('OLD version');
    });
  });
});
