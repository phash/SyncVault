// packages/core/src/workflow/workflow-executor.dest-space.spec.ts
// ---------------------------------------------------------------------------
// WorkflowExecutor — free-space precheck for UNPACKED Sicherungen
// (field feedback 2026-12, WP6)
// ---------------------------------------------------------------------------
// Field case: a dated run folder of ~130 GB per day on a NAS, no retention —
// after a week `ENOSPC` mid-copy. The unpacked backup now compares the bytes
// it will copy with the destination volume's free space BEFORE it writes
// anything. Real tmp dirs throughout; only `statfs` is stubbed, and every
// assertion is against the destination on disk and the ledger.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { StatsFs } from 'node:fs';
import fsp, { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowExecutor } from './workflow-executor.js';
import { createDatabase } from '../db/database.js';
import { BackupArtifactRepository } from '../db/repositories/backup-artifact-repository.js';
import type { StepLogEvent, Workflow, WorkflowStep } from './workflow-types.js';

function step(
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
): WorkflowStep {
  return { id, type, config, retryCount: 0, retryDelayMs: 0 };
}

const withFree = (bytes: number): StatsFs => ({
  type: 0,
  bsize: 1,
  frsize: 1,
  blocks: bytes,
  bfree: bytes,
  bavail: bytes,
  files: 0,
  ffree: 0,
});

let tempDir: string;
let src: string;
let dest: string;

/** 'Praxisdaten A' + 'Praxisdaten B' = 26 bytes of sources. */
const SOURCE_BYTES = 26;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wf-destspace-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  await mkdir(join(src, 'sub'), { recursive: true });
  await mkdir(dest);
  await writeFile(join(src, 'sub', 'a.txt'), 'Praxisdaten A');
  await writeFile(join(src, 'b.txt'), 'Praxisdaten B');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

function runFolderBackup(keepCount: number): Workflow {
  return {
    id: 'wf1',
    name: 't2backup',
    description: '',
    steps: [
      step('source-1', 'source', { path: src }),
      step('backup-1', 'backup', {
        destDir: dest,
        nameTemplate: '%YYYY-%MM-%DD_t2backup',
        packed: false,
      }),
      step('retention-1', 'retention', { destDir: dest, keepCount }),
    ],
    edges: [
      { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
      { id: 'e2', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
    ],
    triggers: [],
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe('unpacked Sicherung — free space on the destination (field feedback 2026-12)', () => {
  it('fails BEFORE writing when the destination cannot hold the sources', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    // An older, recorded run folder that keepCount 1 would delete.
    const old = join(dest, '2020-01-01_t2backup');
    await mkdir(old);
    await writeFile(join(old, 'b.txt'), 'old');
    ledger.insert({
      id: 'old',
      workflowId: 'wf1',
      runId: 'older-run',
      path: old,
      kind: 'directory',
      namePrefix: '',
      destDir: dest,
      size: 3,
      createdAt: 1,
    });
    vi.spyOn(fsp, 'statfs').mockResolvedValue(withFree(SOURCE_BYTES - 1));

    const executor = new WorkflowExecutor(undefined, ledger);
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(runFolderBackup(1), 'run-no-space');

    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'backup-1')?.success).toBe(false);
    expect(logs.some((l) => l.stepId === 'backup-1' && l.code === 'BACKUP_DEST_NO_SPACE')).toBe(
      true,
    );
    // Destination untouched: no run folder, no `.tmp`, the old one intact.
    expect(readdirSync(dest)).toEqual(['2020-01-01_t2backup']);
    expect(readFileSync(join(old, 'b.txt'), 'utf8')).toBe('old');
    expect(ledger.listByWorkflow('wf1').map((r) => r.id)).toEqual(['old']);
    // Retention hangs off on-success and never ran.
    expect(result.stepResults.find((r) => r.stepId === 'retention-1')).toBeUndefined();
    // Not retried: free space does not appear between two attempts.
    expect(
      logs.filter((l) => l.stepId === 'backup-1' && l.code === 'BACKUP_DEST_NO_SPACE'),
    ).toHaveLength(1);
    db.close();
  });

  it('writes the run folder when exactly enough space is free', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    vi.spyOn(fsp, 'statfs').mockResolvedValue(withFree(SOURCE_BYTES));

    const result = await new WorkflowExecutor(undefined, ledger).execute(
      runFolderBackup(0),
      'run-fits',
    );

    expect(result.success).toBe(true);
    const rows = ledger.listByWorkflow('wf1');
    expect(rows).toHaveLength(1);
    expect(readFileSync(join(rows[0]?.path ?? '', 'src', 'b.txt'), 'utf8')).toBe('Praxisdaten B');
    db.close();
  });

  it('still backs up when the volume cannot report its free space', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    vi.spyOn(fsp, 'statfs').mockRejectedValue(
      Object.assign(new Error('ENOSYS: function not implemented, statfs'), { code: 'ENOSYS' }),
    );
    const executor = new WorkflowExecutor(undefined, ledger);
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));

    const result = await executor.execute(runFolderBackup(0), 'run-no-statfs');

    expect(result.success).toBe(true);
    expect(ledger.listByWorkflow('wf1')).toHaveLength(1);
    db.close();
  });
});
