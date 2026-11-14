// ---------------------------------------------------------------------------
// WorkflowExecutor — engine review 2026-10-04 (ENG-3 source walk, ENG-9
// retention leaf links). Asserts against the filesystem and the ledger.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp, { mkdtemp, rm, mkdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { existsSync, readdirSync, type Dirent, type Stats } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowExecutor } from './workflow-executor.js';
import { createDatabase } from '../db/database.js';
import { BackupArtifactRepository } from '../db/repositories/backup-artifact-repository.js';
import type { Workflow, WorkflowStep, StepLogEvent } from './workflow-types.js';

function makeWorkflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf1',
    name: 'Review',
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

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'sv-wf-eng-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  await mkdir(src, { recursive: true });
  await mkdir(dest, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

function sourceThenCopy(): Workflow {
  return makeWorkflow({
    steps: [step('source-1', 'source', { path: src }), step('copy-1', 'copy', { destPath: dest })],
    edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
  });
}

/** Rewrite the dirents of `dir` as links — what Windows reports for every reparse point. */
function readdirReportsLinksIn(dir: string): void {
  const realReaddir = fsp.readdir.bind(fsp);
  vi.spyOn(fsp, 'readdir').mockImplementation((async (p: unknown, opts?: unknown) => {
    const entries = (await realReaddir(p as string, opts as undefined)) as unknown as Dirent[];
    if (p !== dir) return entries;
    return entries.map((e) =>
      Object.assign(Object.create(Object.getPrototypeOf(e) as object) as Dirent, e, {
        isFile: () => false,
        isDirectory: () => false,
        isSymbolicLink: () => true,
      }),
    );
  }) as typeof fsp.readdir);
}

describe('ENG-3 — source walk never drops entries that are neither file nor folder', () => {
  it('copies a reparse-point file (readdir says link, lstat says file)', async () => {
    await writeFile(join(src, 'cloud.docx'), 'placeholder content');
    readdirReportsLinksIn(src);

    const result = await new WorkflowExecutor().execute(sourceThenCopy(), 'run-eng3');

    expect(result.success).toBe(true);
    expect(await readFile(join(dest, 'cloud.docx'), 'utf8')).toBe('placeholder content');
  });

  it('reports a FIFO/socket/device and marks the run partial', async () => {
    await writeFile(join(src, 'ok.txt'), 'ok');
    await writeFile(join(src, 'weird'), 'stand-in');
    readdirReportsLinksIn(src);
    const realLstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, 'lstat').mockImplementation(async (p: unknown, opts?: unknown) => {
      const st = await realLstat(p as string, opts as undefined);
      if (p !== join(src, 'weird')) return st;
      return Object.assign(Object.create(Object.getPrototypeOf(st) as object) as Stats, st, {
        isFile: () => false,
        isDirectory: () => false,
        isSymbolicLink: () => false,
      });
    });

    const executor = new WorkflowExecutor();
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(sourceThenCopy(), 'run-eng3b');

    expect(await readFile(join(dest, 'ok.txt'), 'utf8')).toBe('ok');
    expect(existsSync(join(dest, 'weird'))).toBe(false);
    expect(result.partial).toBe(true);
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('weird'))).toBe(true);
  });

  const itLink = process.platform !== 'win32' ? it : it.skip;
  itLink('does not follow a real symlink, but names it in the log', async () => {
    await mkdir(join(tempDir, 'elsewhere'));
    await writeFile(join(tempDir, 'elsewhere', 'x.txt'), 'outside');
    await writeFile(join(src, 'ok.txt'), 'ok');
    await symlink(join(tempDir, 'elsewhere'), join(src, 'linked'));

    const executor = new WorkflowExecutor();
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(sourceThenCopy(), 'run-eng3c');

    expect(result.success).toBe(true);
    expect(readdirSync(dest)).toEqual(['ok.txt']);
    expect(logs.some((l) => l.message.includes('linked'))).toBe(true);
  });
});

describe('ENG-9 — retention never deletes through a link at the artifact path', () => {
  const itLink = process.platform !== 'win32' ? it : it.skip;

  itLink('refuses a ledger path that is now a symlink to another file in destDir', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const keep = join(dest, 'sich_20260905.zip');
    const victim = join(dest, 'important-thesis.zip');
    const planted = join(dest, 'sich_20260904.zip');
    await writeFile(keep, 'newest backup');
    await writeFile(victim, 'NOT a backup');
    await symlink(victim, planted);
    const row = {
      workflowId: 'wf1',
      runId: 'r',
      kind: 'archive' as const,
      namePrefix: 'sich_',
      destDir: dest,
      size: 0,
    };
    ledger.insert({ ...row, id: 'p', path: planted, createdAt: 100 });
    ledger.insert({ ...row, id: 'k', path: keep, createdAt: 200 });

    const logs: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));
    const result = await executor.execute(
      makeWorkflow({ steps: [step('retention-1', 'retention', { destDir: dest, keepCount: 1 })] }),
      'run-eng9',
    );

    expect(result.success).toBe(true);
    expect(await readFile(victim, 'utf8')).toBe('NOT a backup');
    expect(existsSync(keep)).toBe(true);
    // The row survives: nothing was deleted on its strength.
    expect(
      ledger
        .listByWorkflow('wf1')
        .map((a) => a.id)
        .sort(),
    ).toEqual(['k', 'p']);
    expect(logs.some((l) => l.startsWith('warn') && l.includes('Retention refused'))).toBe(true);
    db.close();
  });
});
