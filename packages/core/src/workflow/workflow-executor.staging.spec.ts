// packages/core/src/workflow/workflow-executor.staging.spec.ts
// ---------------------------------------------------------------------------
// WorkflowExecutor — Sicherung through the work folder (0.10.4 §C.2 / §C.3)
// ---------------------------------------------------------------------------
// Ledger and disk, never just a status flag: the ledger's sha256 must be the
// hash of the file that is REALLY on the destination, and a mismatching copy
// must leave no row, no artifact and every older backup in place.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fsp, { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowExecutor } from './workflow-executor.js';
import { createDatabase } from '../db/database.js';
import { BackupArtifactRepository } from '../db/repositories/backup-artifact-repository.js';
import type { StepLogEvent, Workflow, WorkflowStep } from './workflow-types.js';
import { stagingWorkDirName } from './operations/backup-staging.js';

function makeWorkflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf1',
    name: 'Staging',
    description: '',
    steps: [],
    edges: [],
    triggers: [],
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function step(
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
): WorkflowStep {
  return { id, type, config, retryCount: 0, retryDelayMs: 0 };
}

let tempDir: string;
let src: string;
let dest: string;
let staging: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wf-staging-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  staging = join(tempDir, 'arbeitsordner');
  await mkdir(join(src, 'sub'), { recursive: true });
  await mkdir(dest);
  await writeFile(join(src, 'sub', 'a.txt'), 'Praxisdaten A');
  await writeFile(join(src, 'b.txt'), 'Praxisdaten B');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

function sicherung(keepCount: number): Workflow {
  return makeWorkflow({
    steps: [
      step('source-1', 'source', { path: src }),
      step('backup-1', 'backup', {
        destDir: dest,
        nameTemplate: 'sich_%YYYY%MM%DD_%HH%mm%ss',
        packed: true,
        format: 'zip',
      }),
      step('retention-1', 'retention', { destDir: dest, keepCount }),
    ],
    edges: [
      { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
      { id: 'e2', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
    ],
  });
}

describe('Sicherung with a work folder (0.10.4 §C)', () => {
  it('records the SHA-256 of the archive as it is on the destination', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger, { stagingRoot: staging });

    const result = await executor.execute(sicherung(0), 'run-staging-ok');

    expect(result.success).toBe(true);
    const rows = ledger.listByWorkflow('wf1');
    expect(rows).toHaveLength(1);
    const row = rows[0];
    const onDisk = createHash('sha256')
      .update(readFileSync(row?.path ?? ''))
      .digest('hex');
    expect(row?.sha256).toBe(onDisk);
    expect(readdirSync(dest)).toEqual([basename(row?.path ?? '')]);
    // Only SyncVault's own locked folder remains in the work folder, empty.
    expect(readdirSync(staging)).toEqual([stagingWorkDirName()]);
    expect(readdirSync(join(staging, stagingWorkDirName()))).toEqual([]);
    db.close();
  });

  it('a mismatching copy records nothing, keeps older backups and does not run retention', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    // One older COMPLETE backup, recorded and on disk. keepCount 1 below
    // would let a retention pass delete it.
    const old = join(dest, 'sich_20200101_000000.zip');
    await writeFile(old, 'complete');
    ledger.insert({
      id: 'old',
      workflowId: 'wf1',
      runId: 'older-run',
      path: old,
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: dest,
      size: 8,
      createdAt: 1,
    });
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const p = String(file);
      if (flags === 'r' && p.includes(`.zip.tmp${sep}`)) {
        const bytes = await fsp.readFile(p);
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        await fsp.writeFile(p, bytes);
      }
      return realOpen(file, flags, mode);
    });

    const executor = new WorkflowExecutor(undefined, ledger, { stagingRoot: staging });
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(sicherung(1), 'run-staging-mismatch');

    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'backup-1')?.success).toBe(false);
    expect(logs.some((l) => l.stepId === 'backup-1' && l.code === 'BACKUP_VERIFY_MISMATCH')).toBe(
      true,
    );
    // No ledger row for the failed run, the older one untouched.
    expect(ledger.listByWorkflow('wf1').map((r) => r.id)).toEqual(['old']);
    expect(readdirSync(dest)).toEqual(['sich_20200101_000000.zip']);
    expect(readFileSync(old, 'utf8')).toBe('complete');
    // Retention hangs off on-success and never ran.
    expect(result.stepResults.find((r) => r.stepId === 'retention-1')).toBeUndefined();
    expect(logs.some((l) => l.stepId === 'retention-1')).toBe(false);
    expect(readdirSync(join(staging, stagingWorkDirName()))).toEqual([]);
    db.close();
  });

  // Final review I-6: a copy that came back with other bytes and then matched
  // on the next attempt is evidence that the path to the destination corrupts
  // data. It must leave a trace and must not end as a plain green run.
  it('a mismatch that recovers on the next copy leaves a warn line and ends the run partial', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const old = join(dest, 'sich_20200101_000000.zip');
    await writeFile(old, 'complete');
    ledger.insert({
      id: 'old',
      workflowId: 'wf1',
      runId: 'older-run',
      path: old,
      kind: 'archive',
      namePrefix: 'sich_',
      destDir: dest,
      size: 8,
      createdAt: 1,
    });
    let corrupted = false;
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const p = String(file);
      if (flags === 'r' && p.includes(`.zip.tmp${sep}`) && !corrupted) {
        corrupted = true;
        const bytes = await fsp.readFile(p);
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        await fsp.writeFile(p, bytes);
      }
      return realOpen(file, flags, mode);
    });

    const executor = new WorkflowExecutor(undefined, ledger, { stagingRoot: staging });
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const summaries: Array<{ success: boolean; partial?: boolean }> = [];
    executor.on('run:summary', (e: { success: boolean; partial?: boolean }) => summaries.push(e));
    const result = await executor.execute(sicherung(1), 'run-staging-recovered');

    expect(result.success).toBe(true);
    expect(result.partial).toBe(true);
    expect(summaries[0]).toMatchObject({ success: true, partial: true });
    const warns = logs.filter((l) => l.stepId === 'backup-1' && l.level === 'warn');
    expect(warns.some((l) => /did not match.*attempt 1 of 3/.test(l.message))).toBe(true);
    // The archive itself is complete and verified: recorded with the hash on disk.
    const rows = ledger.listByWorkflow('wf1').filter((r) => r.id !== 'old');
    expect(rows).toHaveLength(1);
    const onDisk = createHash('sha256')
      .update(readFileSync(rows[0]?.path ?? ''))
      .digest('hex');
    expect(rows[0]?.sha256).toBe(onDisk);
    // Partial: retention keeps the older backup instead of pruning it.
    expect(readFileSync(old, 'utf8')).toBe('complete');
    db.close();
  });

  it('a copy that failed once and then succeeded is a warn line, not a partial run', async () => {
    const db = createDatabase(':memory:');
    let failed = false;
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      if (flags === 'wx' && String(file).includes(`.zip.tmp${sep}`) && !failed) {
        failed = true;
        throw Object.assign(new Error('EIO: i/o error, the share dropped'), { code: 'EIO' });
      }
      return realOpen(file, flags, mode);
    });
    const executor = new WorkflowExecutor(undefined, new BackupArtifactRepository(db), {
      stagingRoot: staging,
    });
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));

    const result = await executor.execute(sicherung(0), 'run-staging-retry');

    expect(result.success).toBe(true);
    expect(result.partial).toBe(false);
    const warns = logs.filter((l) => l.stepId === 'backup-1' && l.level === 'warn');
    expect(
      warns.some((l) => /attempt 1 of 3/.test(l.message) && l.message.includes('share dropped')),
    ).toBe(true);
    db.close();
  });

  it('says in the run log that it copies and verifies — no silent minutes after packing', async () => {
    const db = createDatabase(':memory:');
    const executor = new WorkflowExecutor(undefined, new BackupArtifactRepository(db), {
      stagingRoot: staging,
    });
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));

    const result = await executor.execute(sicherung(0), 'run-transfer-log');

    expect(result.success).toBe(true);
    const msgs = logs.filter((l) => l.stepId === 'backup-1').map((l) => l.message);
    const copyAt = msgs.findIndex((m) => m.startsWith('Copying the archive to the destination'));
    const verifyAt = msgs.findIndex((m) =>
      m.startsWith('Verifying the archive on the destination'),
    );
    const confirmAt = msgs.findIndex((m) =>
      m.startsWith('Checking the archive under its final name'),
    );
    const createdAt = msgs.findIndex((m) => m.startsWith('Created backup:'));
    expect(copyAt).toBeGreaterThanOrEqual(0);
    expect(verifyAt).toBeGreaterThan(copyAt);
    expect(confirmAt).toBeGreaterThan(verifyAt);
    expect(createdAt).toBeGreaterThan(confirmAt);
    db.close();
  });
});
