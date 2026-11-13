import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../database.js';
import { UndoRepository } from './undo-repository.js';
import { RunRepository } from './run-repository.js';
import { JobRepository } from './job-repository.js';
import { WorkflowRepository } from '../workflow-repository.js';
import { JobType, ConflictStrategy, TriggerType } from '../../models/types.js';
import type { Job, Trigger } from '../../models/types.js';

function makeJobInput(): Omit<Job, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    name: 'Test Job',
    description: '',
    type: JobType.Backup,
    source: { type: 'local', path: '/src' },
    destination: { type: 'local', path: '/dest' },
    triggers: [{ type: TriggerType.Manual }] as Trigger[],
    filters: { include: ['*'], exclude: [] },
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      deleteOrphans: false,
    },
    enabled: true,
  };
}

describe('UndoRepository', () => {
  let db: Database.Database;
  let undoRepo: UndoRepository;
  let runId: string;

  beforeEach(() => {
    db = createDatabase(':memory:');
    undoRepo = new UndoRepository(db);
    const jobRepo = new JobRepository(db);
    const runRepo = new RunRepository(db);
    const job = jobRepo.create(makeJobInput());
    const run = runRepo.create({ jobId: job.id });
    runId = run.id;
  });

  afterEach(() => {
    db.close();
  });

  describe('create', () => {
    it('should create an undo item with a generated id', () => {
      const item = undoRepo.create({
        runId,
        originalPath: '/dest/file.txt',
        backupPath: '/undo/file.txt.bak',
        action: 'overwrite',
        size: 1024,
        expiresAt: Date.now() + 86_400_000,
      });

      expect(item.id).toBeDefined();
      expect(item.id.length).toBeGreaterThan(0);
      expect(item.runId).toBe(runId);
      expect(item.originalPath).toBe('/dest/file.txt');
      expect(item.backupPath).toBe('/undo/file.txt.bak');
      expect(item.action).toBe('overwrite');
      expect(item.size).toBe(1024);
    });

    it('should create an undo item with delete action', () => {
      const item = undoRepo.create({
        runId,
        originalPath: '/dest/new-file.txt',
        backupPath: '/undo/new-file.txt.bak',
        action: 'delete',
        size: 0,
        expiresAt: Date.now() + 86_400_000,
      });

      expect(item.action).toBe('delete');
    });

    // Review 2026-11-12 #136: one per file sent to the undo trash. Each call
    // compiled the INSERT again and then a SELECT to read back a row whose
    // every field the caller had just handed in.
    it('prepares the INSERT once and does not read the row back', () => {
      const prepare = vi.spyOn(db, 'prepare');
      const items = Array.from({ length: 50 }, (_, i) =>
        undoRepo.create({
          runId,
          originalPath: `/dest/${i}`,
          backupPath: `/undo/${i}`,
          action: i % 2 === 0 ? 'overwrite' : 'delete',
          size: i,
          expiresAt: 9e12 + i,
        }),
      );
      const sqls = prepare.mock.calls.map((c) => String(c[0]));
      prepare.mockRestore();

      expect(sqls.filter((s) => s.includes('INSERT INTO undo_items')).length).toBeLessThanOrEqual(
        1,
      );
      expect(sqls.filter((s) => s.includes('SELECT'))).toEqual([]);
      for (const item of items) expect(undoRepo.findById(item.id)).toEqual(item);
    });
  });

  describe('createMany', () => {
    // Perf audit (2026-05) H2: the sync executor emits one undo-backup event
    // per overwritten/deleted file. Per-file `create()` ran each as its own
    // implicit WAL transaction (~1 fsync/file). createMany batches them into a
    // single transaction, mirroring LogRepository.createMany.
    it('inserts every item in the batch with unique generated ids', () => {
      const expiresAt = Date.now() + 86_400_000;
      undoRepo.createMany([
        {
          runId,
          originalPath: '/a',
          backupPath: '/a.bak',
          action: 'overwrite',
          size: 10,
          expiresAt,
        },
        { runId, originalPath: '/b', backupPath: '/b.bak', action: 'delete', size: 20, expiresAt },
        {
          runId,
          originalPath: '/c',
          backupPath: '/c.bak',
          action: 'overwrite',
          size: 30,
          expiresAt,
        },
      ]);

      const all = undoRepo.findAll();
      expect(all).toHaveLength(3);
      const ids = new Set(all.map((i) => i.id));
      expect(ids.size).toBe(3);
    });

    it('is a no-op for an empty batch', () => {
      undoRepo.createMany([]);
      expect(undoRepo.findAll()).toEqual([]);
    });

    it('rolls back the entire batch if any row fails (atomic transaction)', () => {
      const expiresAt = Date.now() + 86_400_000;
      // The second row references a non-existent run — with foreign_keys=ON
      // this throws. A per-row (non-transactional) insert would leave the
      // first row committed; a single transaction must roll back to zero.
      expect(() =>
        undoRepo.createMany([
          {
            runId,
            originalPath: '/ok',
            backupPath: '/ok.bak',
            action: 'overwrite',
            size: 10,
            expiresAt,
          },
          {
            runId: 'no-such-run',
            originalPath: '/bad',
            backupPath: '/bad.bak',
            action: 'delete',
            size: 20,
            expiresAt,
          },
        ]),
      ).toThrow();

      expect(undoRepo.findAll()).toHaveLength(0);
    });
  });

  describe('findAll', () => {
    it('should return empty array when no items', () => {
      expect(undoRepo.findAll()).toEqual([]);
    });

    it('should return all undo items', () => {
      undoRepo.create({
        runId,
        originalPath: '/a',
        backupPath: '/b',
        action: 'overwrite',
        size: 100,
        expiresAt: Date.now() + 86_400_000,
      });
      undoRepo.create({
        runId,
        originalPath: '/c',
        backupPath: '/d',
        action: 'delete',
        size: 200,
        expiresAt: Date.now() + 86_400_000,
      });

      expect(undoRepo.findAll()).toHaveLength(2);
    });

    // Review 2026-11-12 #14: the page loaded the 200 rows that expire FIRST,
    // so the files of the latest run were on no page.
    it('returns the newest entries first, page by page', () => {
      for (const [path, expiresAt] of [
        ['/old', 1000],
        ['/mid', 2000],
        ['/new', 3000],
      ] as const) {
        undoRepo.create({
          runId,
          originalPath: path,
          backupPath: path,
          action: 'overwrite',
          size: 1,
          expiresAt,
        });
      }
      expect(undoRepo.findAll({ limit: 2, offset: 0 }).map((i) => i.originalPath)).toEqual([
        '/new',
        '/mid',
      ]);
      expect(undoRepo.findAll({ limit: 2, offset: 2 }).map((i) => i.originalPath)).toEqual([
        '/old',
      ]);
      expect(undoRepo.findAll()[0]?.originalPath).toBe('/new');
    });

    it('keeps the write order for entries of one batch with the same expiry', () => {
      undoRepo.createMany(
        ['/1', '/2', '/3'].map((p) => ({
          runId,
          originalPath: p,
          backupPath: p,
          action: 'delete' as const,
          size: 1,
          expiresAt: 5000,
        })),
      );
      expect(undoRepo.findAll({ limit: 10 }).map((i) => i.originalPath)).toEqual([
        '/3',
        '/2',
        '/1',
      ]);
    });
  });

  // Review 2026-11-12 #13: the retention settings the Undo page saves.
  // Review 2026-11-12 #57 / #55: the Undo page needs when a file changed,
  // which job wrote it, a search, and whether the next run reverses a
  // restore.
  describe('findPage (#57, #55)', () => {
    let jobRepo: JobRepository;
    let runRepo: RunRepository;

    function entry(run: string, path: string, action: 'overwrite' | 'delete' = 'overwrite') {
      return undoRepo.create({
        runId: run,
        originalPath: path,
        backupPath: `/undo/${path.split('/').pop() ?? 'x'}.bak`,
        action,
        size: 10,
        expiresAt: Date.now() + 86_400_000,
      });
    }

    beforeEach(() => {
      jobRepo = new JobRepository(db);
      runRepo = new RunRepository(db);
    });

    it('carries the change time and the owning job', () => {
      entry(runId, '/dest/Angebot.docx');
      const [item] = undoRepo.findPage({ limit: 20, offset: 0 });
      expect(item?.changedAt).toEqual(expect.any(Number));
      expect(item?.ownerName).toBe('Test Job');
    });

    it('filters by path, ignoring case, and counts and sums only the matches', () => {
      entry(runId, '/dest/Angebot.docx');
      entry(runId, '/dest/Rechnung.pdf');
      entry(runId, '/dest/sub/angebot-alt.docx');
      const items = undoRepo.findPage({ limit: 20, offset: 0, q: 'ANGEBOT' });
      expect(items.map((i) => i.originalPath).sort()).toEqual([
        '/dest/Angebot.docx',
        '/dest/sub/angebot-alt.docx',
      ]);
      expect(undoRepo.countMatching({ q: 'angebot' })).toBe(2);
      expect(undoRepo.totalSizeMatching({ q: 'angebot' })).toBe(20);
      expect(undoRepo.countMatching({})).toBe(3);
    });

    it('ignores the case of umlauts too, not only of ASCII', () => {
      entry(runId, 'D:\\Praxisdaten\\Ärzte\\Übersicht.xlsx');
      entry(runId, 'D:\\Praxisdaten\\Rechnung.pdf');
      expect(undoRepo.countMatching({ q: 'ärzte' })).toBe(1);
      expect(
        undoRepo.findPage({ limit: 20, offset: 0, q: 'übersicht' }).map((i) => i.originalPath),
      ).toEqual(['D:\\Praxisdaten\\Ärzte\\Übersicht.xlsx']);
    });

    it('matches % and _ literally', () => {
      entry(runId, '/dest/100%_final.txt');
      entry(runId, '/dest/100x-final.txt');
      expect(
        undoRepo.findPage({ limit: 20, offset: 0, q: '100%_' }).map((i) => i.originalPath),
      ).toEqual(['/dest/100%_final.txt']);
    });

    // Review 2026-11-12 #57 (rest): "which job wrote it" as a filter, not
    // only as a column — a job's or a workflow's entries, alone.
    describe('owner filter', () => {
      let otherRun: string;
      let workflowRun: string;
      let workflowId: string;
      let otherJobId: string;

      beforeEach(() => {
        const other = jobRepo.create({ ...makeJobInput(), name: 'Anderer Job' });
        otherJobId = other.id;
        otherRun = runRepo.create({ jobId: other.id }).id;
        const wf = new WorkflowRepository(db).create({
          name: 'Ablauf',
          description: '',
          steps: [],
          edges: [],
          triggers: [],
          enabled: true,
        });
        workflowId = wf.id;
        workflowRun = runRepo.create({ workflowId: wf.id }).id;
        entry(runId, '/dest/Angebot.docx');
        entry(otherRun, '/other/Angebot.docx');
        entry(otherRun, '/other/Rechnung.pdf');
        entry(workflowRun, '/wf/Angebot.docx');
      });

      it("keeps only one job's entries, and counts and sums only those", () => {
        const items = undoRepo.findPage({ limit: 20, offset: 0, jobId: otherJobId });
        expect(items.map((i) => i.originalPath).sort()).toEqual([
          '/other/Angebot.docx',
          '/other/Rechnung.pdf',
        ]);
        expect(undoRepo.countMatching({ jobId: otherJobId })).toBe(2);
        expect(undoRepo.totalSizeMatching({ jobId: otherJobId })).toBe(20);
      });

      it("keeps only a workflow's entries", () => {
        expect(
          undoRepo.findPage({ limit: 20, offset: 0, jobId: workflowId }).map((i) => i.originalPath),
        ).toEqual(['/wf/Angebot.docx']);
      });

      it('combines the owner with the search', () => {
        expect(
          undoRepo
            .findPage({ limit: 20, offset: 0, q: 'angebot', jobId: otherJobId })
            .map((i) => i.originalPath),
        ).toEqual(['/other/Angebot.docx']);
        expect(undoRepo.countMatching({ q: 'angebot', jobId: otherJobId })).toBe(1);
      });

      it('lists every owner that has entries, with its count, by name', () => {
        expect(undoRepo.listOwners()).toEqual([
          { id: workflowId, name: 'Ablauf', count: 1 },
          { id: otherJobId, name: 'Anderer Job', count: 2 },
          { id: expect.any(String), name: 'Test Job', count: 1 },
        ]);
      });
    });

    it('marks entries the next run of a one-way job reverses', () => {
      const mirror = jobRepo.create({
        ...makeJobInput(),
        name: 'Spiegel',
        type: JobType.SyncOne,
        options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: true },
      });
      const plain = jobRepo.create({
        ...makeJobInput(),
        name: 'Einweg',
        type: JobType.SyncOne,
        options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
      });
      const twoWay = jobRepo.create({ ...makeJobInput(), name: 'Zweiweg', type: JobType.SyncTwo });
      const mRun = runRepo.create({ jobId: mirror.id }).id;
      const pRun = runRepo.create({ jobId: plain.id }).id;
      const tRun = runRepo.create({ jobId: twoWay.id }).id;
      entry(mRun, '/m/deleted.txt', 'delete');
      entry(mRun, '/m/overwritten.txt', 'overwrite');
      entry(pRun, '/p/deleted.txt', 'delete');
      entry(pRun, '/p/overwritten.txt', 'overwrite');
      entry(tRun, '/t/deleted.txt', 'delete');
      entry(tRun, '/t/overwritten.txt', 'overwrite');
      const flags = Object.fromEntries(
        undoRepo
          .findPage({ limit: 20, offset: 0 })
          .map((i) => [i.originalPath, i.reversedByNextRun]),
      );
      expect(flags).toEqual({
        '/m/deleted.txt': true,
        '/m/overwritten.txt': true,
        '/p/deleted.txt': false,
        '/p/overwritten.txt': true,
        '/t/deleted.txt': false,
        '/t/overwritten.txt': false,
      });
    });
  });

  describe('retention', () => {
    function runStartedAt(startedAt: number): string {
      const id = new RunRepository(db).create({
        jobId: new JobRepository(db).create(makeJobInput()).id,
      }).id;
      db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(startedAt, id);
      return id;
    }

    function entry(run: string, path: string, size = 1): void {
      undoRepo.create({
        runId: run,
        originalPath: path,
        backupPath: path,
        action: 'overwrite',
        size,
        expiresAt: 9e12,
      });
    }

    /** When the entry was written — the age the retention settings judge. */
    function writtenAt(path: string, at: number | null): void {
      db.prepare('UPDATE undo_items SET created_at = ? WHERE backup_path = ?').run(at, path);
    }

    it('purgeOlderThan removes the entries written before the cutoff', () => {
      const run = runStartedAt(1_000);
      entry(run, '/old');
      entry(run, '/new');
      writtenAt('/old', 1_500);
      writtenAt('/new', 5_000);

      expect(undoRepo.purgeOlderThan(2_000)).toEqual(['/old']);
      expect(undoRepo.findAll().map((i) => i.backupPath)).toEqual(['/new']);
    });

    // Review: a run resumed after a long pause keeps its first start. The
    // restore copies its resumed pass writes today are not "8 days old".
    it('purgeOlderThan keeps what a resumed run wrote today although the run started long ago', () => {
      const resumed = runStartedAt(1_000);
      entry(resumed, '/today');

      expect(undoRepo.purgeOlderThan(Date.now() - 7 * 86_400_000)).toEqual([]);
      expect(undoRepo.findAll().map((i) => i.backupPath)).toEqual(['/today']);
    });

    // Review 2026-11-12 #14: an entry from before the write time was stored
    // gets its run start once, in the V15 migration (database.spec.ts). An
    // entry without any write time is never purged by age, as before.
    it('an entry without a write time is never purged by age', () => {
      const run = runStartedAt(1_000);
      entry(run, '/unknown');
      writtenAt('/unknown', null);

      expect(undoRepo.purgeOlderThan(2_000)).toEqual([]);
      expect(undoRepo.findAll().map((i) => i.backupPath)).toEqual(['/unknown']);
    });

    // Review 2026-11-12 #14: these ran as a full scan of undo_items joined
    // with runs (plus a temp sort) at every engine start and after every run.
    it('the age sweep and the newest-first page use the write-time index', () => {
      const spy = vi.spyOn(db, 'prepare');
      undoRepo.findAll({ limit: 1, offset: 0 });
      undoRepo.purgeOlderThan(0);
      const sqls = spy.mock.calls.map((c) => String(c[0]));
      spy.mockRestore();
      for (const sql of sqls.filter((s) => s.startsWith('SELECT'))) {
        const params = (sql.match(/\?/g) ?? []).map(() => 0);
        const detail = (
          db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]
        )
          .map((r) => r.detail)
          .join(' | ');
        expect(detail, sql).toContain('idx_undo_created');
        expect(detail, sql).not.toContain('TEMP B-TREE');
        expect(detail, sql).not.toMatch(/\bruns\b/);
      }
    });

    it('purgeOldestUntilUnder drops the oldest entries until the rest fits', () => {
      const run = runStartedAt(1_000);
      // Written newest first, so write order alone would pick the wrong ones.
      entry(run, '/c', 1_000);
      entry(run, '/a', 1_000);
      entry(run, '/b', 1_000);
      writtenAt('/c', 3_000);
      writtenAt('/a', 1_000);
      writtenAt('/b', 2_000);

      expect(undoRepo.purgeOldestUntilUnder(5_000)).toEqual([]);
      expect(undoRepo.purgeOldestUntilUnder(1_500)).toEqual(['/a', '/b']);
      expect(undoRepo.findAll().map((i) => i.backupPath)).toEqual(['/c']);
      expect(undoRepo.totalSize()).toBe(1_000);
    });

    // Review 2026-11-12 #173: the rows went before the files. A file that
    // could not be removed at that moment stayed in the trash for good —
    // invisible, outside the size cap. The sweep now lists the candidates,
    // removes the files, and deletes only the rows whose file is gone.
    it('retentionCandidates lists what the purges would take, and deletes nothing', () => {
      const run = runStartedAt(1_000);
      entry(run, '/expired', 1_000);
      entry(run, '/old', 1_000);
      entry(run, '/big', 3_000);
      entry(run, '/keep', 1_000);
      db.prepare('UPDATE undo_items SET expires_at = 1 WHERE backup_path = ?').run('/expired');
      writtenAt('/expired', 9_000);
      writtenAt('/old', 1_500);
      writtenAt('/big', 3_000);
      writtenAt('/keep', 5_000);

      const candidates = undoRepo.retentionCandidates({ olderThan: 2_000, maxBytes: 1_500 });

      expect(candidates.map((c) => c.backupPath).sort()).toEqual(['/big', '/expired', '/old']);
      expect(new Set(candidates.map((c) => c.id)).size).toBe(3);
      expect(undoRepo.findAll()).toHaveLength(4);
    });

    it('deleteByIds removes only the given rows', () => {
      const run = runStartedAt(1_000);
      entry(run, '/a');
      entry(run, '/b');
      const ids = undoRepo.findAll().map((i) => ({ id: i.id, path: i.backupPath }));
      undoRepo.deleteByIds(ids.filter((i) => i.path === '/a').map((i) => i.id));
      expect(undoRepo.findAll().map((i) => i.backupPath)).toEqual(['/b']);
      undoRepo.deleteByIds([]);
      expect(undoRepo.findAll()).toHaveLength(1);
    });
  });

  describe('sortNewestFirst (#81)', () => {
    it('orders ids like findAll and keeps unknown ids at the end', () => {
      const a = undoRepo.create({
        runId,
        originalPath: '/a',
        backupPath: '/a',
        action: 'overwrite',
        size: 1,
        expiresAt: 9e12,
      });
      const b = undoRepo.create({
        runId,
        originalPath: '/b',
        backupPath: '/b',
        action: 'overwrite',
        size: 1,
        expiresAt: 1,
      });
      expect(undoRepo.sortNewestFirst([a.id, 'nope', b.id])).toEqual([b.id, a.id, 'nope']);
      expect(undoRepo.sortNewestFirst([])).toEqual([]);
    });
  });

  describe('totalSize', () => {
    it('is 0 without entries and the sum over all entries otherwise', () => {
      expect(undoRepo.totalSize()).toBe(0);
      for (const size of [100, 250, 4]) {
        undoRepo.create({
          runId,
          originalPath: '/x',
          backupPath: '/y',
          action: 'overwrite',
          size,
          expiresAt: 1,
        });
      }
      expect(undoRepo.totalSize()).toBe(354);
    });
  });

  describe('findById', () => {
    it('should return null for non-existent id', () => {
      expect(undoRepo.findById('nonexistent')).toBeNull();
    });

    it('should return the item with matching id', () => {
      const created = undoRepo.create({
        runId,
        originalPath: '/a',
        backupPath: '/b',
        action: 'overwrite',
        size: 100,
        expiresAt: Date.now() + 86_400_000,
      });

      const found = undoRepo.findById(created.id);
      expect(found).not.toBeNull();
      expect(found!.id).toBe(created.id);
    });
  });

  describe('findByRunId', () => {
    it('should return only items for the given run', () => {
      const jobRepo = new JobRepository(db);
      const runRepo = new RunRepository(db);
      const job2 = jobRepo.create({ ...makeJobInput(), name: 'Job 2' });
      const run2 = runRepo.create({ jobId: job2.id });

      undoRepo.create({
        runId,
        originalPath: '/a',
        backupPath: '/b',
        action: 'overwrite',
        size: 100,
        expiresAt: Date.now() + 86_400_000,
      });
      undoRepo.create({
        runId: run2.id,
        originalPath: '/c',
        backupPath: '/d',
        action: 'delete',
        size: 200,
        expiresAt: Date.now() + 86_400_000,
      });

      const items = undoRepo.findByRunId(runId);
      expect(items).toHaveLength(1);
      expect(items[0]!.originalPath).toBe('/a');
    });
  });

  describe('delete', () => {
    it('should delete the item', () => {
      const created = undoRepo.create({
        runId,
        originalPath: '/a',
        backupPath: '/b',
        action: 'overwrite',
        size: 100,
        expiresAt: Date.now() + 86_400_000,
      });

      undoRepo.delete(created.id);
      expect(undoRepo.findById(created.id)).toBeNull();
    });
  });

  // #46 follow-up: a cross-kind builder save deletes the old owner but keeps
  // its previous versions — the rows survive the run cascade without a run.
  describe('detachFromRuns', () => {
    it('detaches the rows so deleting the run keeps them', () => {
      const created = undoRepo.create({
        runId,
        originalPath: '/a',
        backupPath: '/b',
        action: 'overwrite',
        size: 100,
        expiresAt: Date.now() + 86_400_000,
      });

      expect(undoRepo.detachFromRuns([runId])).toBe(1);
      db.prepare('DELETE FROM runs WHERE id = ?').run(runId);

      expect(undoRepo.findById(created.id)).toMatchObject({ runId: null, backupPath: '/b' });
    });
  });

  describe('deleteExpired', () => {
    it('should delete items that have expired', () => {
      const pastTime = Date.now() - 1000;
      const futureTime = Date.now() + 86_400_000;

      undoRepo.create({
        runId,
        originalPath: '/expired1',
        backupPath: '/b1',
        action: 'overwrite',
        size: 100,
        expiresAt: pastTime,
      });
      undoRepo.create({
        runId,
        originalPath: '/expired2',
        backupPath: '/b2',
        action: 'delete',
        size: 200,
        expiresAt: pastTime,
      });
      undoRepo.create({
        runId,
        originalPath: '/valid',
        backupPath: '/b3',
        action: 'overwrite',
        size: 300,
        expiresAt: futureTime,
      });

      const deletedCount = undoRepo.deleteExpired();
      expect(deletedCount).toBe(2);

      const remaining = undoRepo.findAll();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.originalPath).toBe('/valid');
    });

    it('should return 0 when no items are expired', () => {
      const futureTime = Date.now() + 86_400_000;
      undoRepo.create({
        runId,
        originalPath: '/a',
        backupPath: '/b',
        action: 'overwrite',
        size: 100,
        expiresAt: futureTime,
      });

      const deletedCount = undoRepo.deleteExpired();
      expect(deletedCount).toBe(0);
    });

    it('should return 0 when no items exist', () => {
      expect(undoRepo.deleteExpired()).toBe(0);
    });
  });
});
