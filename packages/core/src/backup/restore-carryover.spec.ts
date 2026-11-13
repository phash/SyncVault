// ---------------------------------------------------------------------------
// Review 2026-11-12 #96: a config restore brings back jobs and settings — it
// never rolls the backup ledger or the undo table back to the snapshot.
// Real temp-file databases, migrated like the live one.
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createConsoleLogger } from '../logging/structured-logger.js';
import { ConfigBackupService } from './config-backup-service.js';
import { createDatabase } from '../db/database.js';

const logger = createConsoleLogger('restore-carryover-spec');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'svault-carryover-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function addJob(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO jobs (id,name,type,source,destination,triggers,filters,options,created_at,updated_at)
     VALUES (?, ?, 'backup', '{}', '{}', '[]', '{}', '{}', 1, 1)`,
  ).run(id, `Job ${id}`);
}

function addWorkflow(db: Database.Database, id: string): void {
  db.prepare(
    `INSERT INTO workflows (id,name,steps_json,edges_json,triggers_json,created_at,updated_at)
     VALUES (?, ?, '[]', '[]', '[]', 1, 1)`,
  ).run(id, `Sicherung ${id}`);
}

function addJobRun(db: Database.Database, id: string, jobId: string): void {
  db.prepare(
    `INSERT INTO runs (id,job_id,status,started_at,finished_at) VALUES (?,?,'success',10,20)`,
  ).run(id, jobId);
}

function addArtifact(db: Database.Database, id: string, workflowId: string, file: string): void {
  db.prepare(
    `INSERT INTO backup_artifacts (id,workflow_id,run_id,path,kind,name_prefix,dest_dir,size,created_at,sha256)
     VALUES (?, ?, 'wr', ?, 'archive', 'SV', ?, 3, 100, 'abc')`,
  ).run(id, workflowId, join(dir, 'dest', file), join(dir, 'dest'));
}

function addUndo(db: Database.Database, id: string, runId: string | null): void {
  db.prepare(
    `INSERT INTO undo_items (id,run_id,original_path,backup_path,action,size,expires_at,created_at)
     VALUES (?, ?, ?, ?, 'delete', 5, 9999999999999, 500)`,
  ).run(id, runId, join(dir, 'src', `${id}.txt`), join(dir, 'trash', id));
}

function ids(db: Database.Database, table: string): string[] {
  return (db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map(
    (r) => r.id,
  );
}

async function snapshotOf(db: Database.Database): Promise<string> {
  const svc = new ConfigBackupService(db, logger);
  const res = await svc.createBackup({
    destDir: join(dir, 'backups'),
    reason: 'manual',
    appVersion: '0.10.8',
  });
  return res.backupDir;
}

describe('restoreBackup keeps the live backup ledger and undo table (#96)', () => {
  it('carries the live rows over and drops the snapshot-only ones; jobs come from the snapshot', async () => {
    const dbPath = join(dir, 'syncvault.db');
    const live = createDatabase(dbPath);
    addJob(live, 'job-a');
    addWorkflow(live, 'wf-1');
    addJobRun(live, 'run-old', 'job-a');
    addArtifact(live, 'art-gone', 'wf-1', 'SV-old.zip'); // retention deleted it after the snapshot
    addUndo(live, 'undo-old', 'run-old');
    const snapshot = await snapshotOf(live);

    // After the snapshot: retention removed art-gone, a new archive, a new
    // job with a run that wrote an undo entry, and an undo entry of job-a.
    live.prepare(`DELETE FROM backup_artifacts WHERE id = 'art-gone'`).run();
    addArtifact(live, 'art-new', 'wf-1', 'SV-new.zip');
    addJob(live, 'job-b');
    addJobRun(live, 'run-b', 'job-b');
    addUndo(live, 'undo-b', 'run-b');
    addJobRun(live, 'run-a2', 'job-a');
    addUndo(live, 'undo-a2', 'run-a2');
    live.close();

    const res = await ConfigBackupService.restoreBackup({ source: snapshot, dbPath, logger });
    expect(res.operationalState).toBe('carried-over');

    const restored = createDatabase(dbPath);
    try {
      expect(ids(restored, 'jobs')).toEqual(['job-a']);
      expect(ids(restored, 'backup_artifacts')).toEqual(['art-new']);
      expect(
        restored.prepare(`SELECT sha256, path FROM backup_artifacts WHERE id = 'art-new'`).get(),
      ).toEqual({ sha256: 'abc', path: join(dir, 'dest', 'SV-new.zip') });
      expect(ids(restored, 'undo_items')).toEqual(['undo-a2', 'undo-b', 'undo-old']);
      // job-a's run is carried with its undo entry; job-b is not restored, so
      // its entry stays restorable without a run.
      expect(
        restored.prepare(`SELECT run_id, created_at FROM undo_items WHERE id = ?`).get('undo-a2'),
      ).toEqual({
        run_id: 'run-a2',
        created_at: 500,
      });
      expect(restored.prepare(`SELECT run_id FROM undo_items WHERE id = ?`).get('undo-b')).toEqual({
        run_id: null,
      });
      expect(ids(restored, 'runs')).toEqual(['run-a2', 'run-old']);
      expect(restored.pragma('foreign_key_check')).toEqual([]);
    } finally {
      restored.close();
    }
  });

  it('undoRestore after the carry-over gives the original database back unchanged', async () => {
    const dbPath = join(dir, 'syncvault.db');
    const live = createDatabase(dbPath);
    addJob(live, 'job-a');
    const snapshot = await snapshotOf(live);
    addWorkflow(live, 'wf-1');
    addArtifact(live, 'art-new', 'wf-1', 'SV-new.zip');
    live.close();
    const before = createHash('sha256').update(readFileSync(dbPath)).digest('hex');

    const res = await ConfigBackupService.restoreBackup({ source: snapshot, dbPath, logger });
    await ConfigBackupService.undoRestore({
      dbPath,
      preRestoreBackup: res.preRestoreBackup,
      logger,
    });

    expect(createHash('sha256').update(readFileSync(dbPath)).digest('hex')).toBe(before);
    const back = createDatabase(dbPath);
    try {
      expect(ids(back, 'workflows')).toEqual(['wf-1']);
      expect(ids(back, 'backup_artifacts')).toEqual(['art-new']);
    } finally {
      back.close();
    }
  });

  it('a live database that cannot be read keeps the snapshot rows and still restores', async () => {
    const dbPath = join(dir, 'syncvault.db');
    const source = createDatabase(join(dir, 'source.db'));
    addJob(source, 'job-a');
    addWorkflow(source, 'wf-1');
    addArtifact(source, 'art-snap', 'wf-1', 'SV-snap.zip');
    const snapshot = await snapshotOf(source);
    source.close();
    writeFileSync(dbPath, Buffer.alloc(8192, 0x5a)); // the damaged live DB (#99)

    const res = await ConfigBackupService.restoreBackup({ source: snapshot, dbPath, logger });
    expect(res.operationalState).toBe('kept-from-snapshot');
    const restored = createDatabase(dbPath);
    try {
      expect(ids(restored, 'jobs')).toEqual(['job-a']);
      expect(ids(restored, 'backup_artifacts')).toEqual(['art-snap']);
    } finally {
      restored.close();
    }
  });
});
