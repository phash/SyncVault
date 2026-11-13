// ---------------------------------------------------------------------------
// WorkflowExecutor — review-round hardening (CORE-2, -7, -9, -10, -11, -19)
// ---------------------------------------------------------------------------
// Every test here asserts against the FILESYSTEM (or the ledger), not just a
// status flag: the failures these guard against were all green runs that had
// done something other than what they reported.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp, { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { chmodSync, existsSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowExecutor } from './workflow-executor.js';
import { createDatabase } from '../db/database.js';
import { BackupArtifactRepository } from '../db/repositories/backup-artifact-repository.js';
import type { Workflow, WorkflowStep, StepLogEvent } from './workflow-types.js';

function makeWorkflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf1',
    name: 'Hardening',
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
  config: Record<string, unknown> = {},
  retry: Partial<Pick<WorkflowStep, 'retryCount' | 'retryDelayMs'>> = {},
): WorkflowStep {
  return { id, type, config, retryCount: 0, retryDelayMs: 0, ...retry };
}

/** Every file under `dir`, as forward-slash paths relative to it, sorted. */
function treeOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) walk(join(d, e.name), rel);
      else out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

/** chmod 000 only denies access to a non-root POSIX user. */
const canDenyByChmod =
  process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
const itChmod = canDenyByChmod ? it : it.skip;

let tempDir: string;
let src: string;
let dest: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wf-hardening-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  await mkdir(src, { recursive: true });
  await mkdir(dest, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Undo any chmod a test left behind so the cleanup can descend.
  for (const p of [join(src, 'locked'), join(src, 'a', 'locked')]) {
    try {
      chmodSync(p, 0o755);
    } catch {
      // not created by this test
    }
  }
  await rm(tempDir, { recursive: true, force: true });
});

// ── CORE-2: an unreadable subfolder is a per-file error, never "0 files" ───

describe('source scan with an unreadable subfolder (CORE-2)', () => {
  function sourceThenBackup(): Workflow {
    return makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('backup-1', 'backup', {
          destDir: dest,
          nameTemplate: 'sich_%YYYY%MM%DD',
          packed: false,
          format: '7z',
        }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });
  }

  /** Make `readdir` of `<src>/locked` fail the way a denied ACL does. */
  function denyReaddirOf(dir: string): void {
    const realReaddir = fsp.readdir.bind(fsp);
    vi.spyOn(fsp, 'readdir').mockImplementation(((p: unknown, opts?: unknown) => {
      if (typeof p === 'string' && p === dir) {
        return Promise.reject(
          Object.assign(new Error(`EACCES: permission denied, scandir '${p}'`), {
            code: 'EACCES',
          }),
        );
      }
      return realReaddir(p as string, opts as undefined);
    }) as typeof fsp.readdir);
  }

  it('backs up the readable files and reports the unreadable folder (injected readdir)', async () => {
    await writeFile(join(src, 'ok.txt'), 'ok');
    await mkdir(join(src, 'locked'));
    await writeFile(join(src, 'locked', 'secret.txt'), 'secret');
    denyReaddirOf(join(src, 'locked'));

    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));

    const result = await executor.execute(sourceThenBackup(), 'run-partial-scan');

    // The readable file IS in the backup — the whole tree is no longer lost
    // because one branch of it could not be listed.
    const artifact = readdirSync(dest).find((e) => e.startsWith('sich_'));
    expect(artifact).toBeDefined();
    const files = treeOf(join(dest, artifact as string));
    expect(files.some((f) => f.endsWith('ok.txt'))).toBe(true);
    // ...and the run says, loudly, that a folder was missed.
    expect(logs.some((l) => l.level !== 'info' && l.message.includes('locked'))).toBe(true);
    const backupResult = result.stepResults.find((r) => r.stepId === 'backup-1');
    expect(backupResult?.partial).toBe(true);
    expect(result.partial).toBe(true);
    db.close();
  });

  it('FAILS the source step instead of reporting an empty source when nothing was readable', async () => {
    await mkdir(join(src, 'locked'));
    await writeFile(join(src, 'locked', 'secret.txt'), 'secret');
    denyReaddirOf(join(src, 'locked'));

    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);
    const result = await executor.execute(sourceThenBackup(), 'run-all-unreadable');

    // Before: `readdir(recursive)` rejected, the catch returned [], the
    // backup took its "nothing to back up" branch and the run was GREEN.
    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'source-1')?.success).toBe(false);
    expect(ledger.listByWorkflow('wf1')).toHaveLength(0);
    db.close();
  });

  itChmod('handles a real chmod-000 subfolder the same way', async () => {
    await writeFile(join(src, 'ok.txt'), 'ok');
    await mkdir(join(src, 'locked'));
    await writeFile(join(src, 'locked', 'secret.txt'), 'secret');
    chmodSync(join(src, 'locked'), 0o000);

    const executor = new WorkflowExecutor();
    const result = await executor.execute(sourceThenBackup(), 'run-chmod');

    const artifact = readdirSync(dest).find((e) => e.startsWith('sich_'));
    expect(artifact).toBeDefined();
    expect(treeOf(join(dest, artifact as string)).some((f) => f.endsWith('ok.txt'))).toBe(true);
    expect(result.stepResults.find((r) => r.stepId === 'backup-1')?.partial).toBe(true);
  });
});

// ── CORE-19: a partial backup must not trigger retention ──────────────────

describe('retention after a partial backup (CORE-19)', () => {
  it('skips retention with a warning when the backup skipped files', async () => {
    await writeFile(join(src, 'ok.txt'), 'ok');
    await mkdir(join(src, 'locked'));
    await writeFile(join(src, 'locked', 'secret.txt'), 'secret');
    const realReaddir = fsp.readdir.bind(fsp);
    const lockedDir = join(src, 'locked');
    vi.spyOn(fsp, 'readdir').mockImplementation(((p: unknown, opts?: unknown) =>
      p === lockedDir
        ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        : realReaddir(p as string, opts as undefined)) as typeof fsp.readdir);

    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    // One older COMPLETE backup, recorded and on disk.
    const old = join(dest, 'sich_20200101');
    await mkdir(old);
    await writeFile(join(old, 'everything.txt'), 'complete');
    ledger.insert({
      id: 'old',
      workflowId: 'wf1',
      runId: 'older-run',
      path: old,
      kind: 'directory',
      namePrefix: 'sich_',
      destDir: dest,
      size: 0,
      createdAt: 1,
    });

    const executor = new WorkflowExecutor(undefined, ledger);
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(
      makeWorkflow({
        steps: [
          step('source-1', 'source', { path: src }),
          step('backup-1', 'backup', {
            destDir: dest,
            nameTemplate: 'sich_%YYYY%MM%DD',
            packed: false,
            format: '7z',
          }),
          step('retention-1', 'retention', { destDir: dest, keepCount: 1 }),
        ],
        edges: [
          { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
          { id: 'e2', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
        ],
      }),
      'run-partial',
    );

    // The complete backup survives: keeping one partial artifact in favour
    // of it would leave the user with no complete backup at all.
    expect(existsSync(join(old, 'everything.txt'))).toBe(true);
    expect(ledger.listByWorkflow('wf1').some((r) => r.id === 'old')).toBe(true);
    expect(
      logs.some(
        (l) => l.stepId === 'retention-1' && l.level === 'warn' && /partial/i.test(l.message),
      ),
    ).toBe(true);
    // Retention never fails its step.
    expect(result.stepResults.find((r) => r.stepId === 'retention-1')?.success).toBe(true);
    db.close();
  });
});

// ── Review 2026-11-12 #65: a Sicherung that backed up nothing is a Warning ──

describe('a Sicherung that finds nothing to back up (review 2026-11-12 #65)', () => {
  async function runEmpty(filter: Record<string, unknown> | undefined): Promise<void> {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const old = join(dest, 'sich_20200101');
    await mkdir(old);
    await writeFile(join(old, 'everything.txt'), 'complete');
    ledger.insert({
      id: 'old',
      workflowId: 'wf1',
      runId: 'older-run',
      path: old,
      kind: 'directory',
      namePrefix: 'sich_',
      destDir: dest,
      size: 0,
      createdAt: 1,
    });

    const executor = new WorkflowExecutor(undefined, ledger);
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const steps: WorkflowStep[] = [step('source-1', 'source', { path: src })];
    const edges: Workflow['edges'] = [];
    if (filter) {
      steps.push(step('filter-1', 'filter', filter));
      edges.push({ id: 'ef', from: 'source-1', to: 'filter-1', condition: 'always' });
    }
    steps.push(
      step('backup-1', 'backup', {
        destDir: dest,
        nameTemplate: 'sich_%YYYY%MM%DD%HH%mm%ss',
        packed: false,
        format: '7z',
      }),
      step('retention-1', 'retention', { destDir: dest, keepCount: 1 }),
    );
    edges.push(
      {
        id: 'e1',
        from: filter ? 'filter-1' : 'source-1',
        to: 'backup-1',
        condition: 'always',
      },
      { id: 'e2', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
    );

    const result = await executor.execute(makeWorkflow({ steps, edges }), 'run-empty');

    // Not red — an empty folder is not a malfunction — but not clean either.
    expect(result.success).toBe(true);
    expect(result.partial).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.stepId === 'backup-1' &&
          l.level === 'warn' &&
          l.message.includes('Found no files to back up'),
      ),
    ).toBe(true);
    // Nothing new on disk or in the ledger; the older backup is untouched.
    expect(readdirSync(dest)).toEqual(['sich_20200101']);
    expect(ledger.listByWorkflow('wf1').map((r) => r.id)).toEqual(['old']);
    expect(existsSync(join(old, 'everything.txt'))).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.stepId === 'retention-1' &&
          l.level === 'warn' &&
          l.message.startsWith('Retention skipped'),
      ),
    ).toBe(true);
    expect(result.stepResults.find((r) => r.stepId === 'retention-1')?.success).toBe(true);
    db.close();
  }

  it('an empty source folder ends the run as partial', async () => {
    await runEmpty(undefined);
  });

  it('a filter that matches nothing ends the run as partial', async () => {
    await writeFile(join(src, 'report.docx'), 'data');
    await runEmpty({ include: 'Buchhaltung/**' });
  });
});

// ── CORE-7: copy / move / destination keep the tree and rerun cleanly ──────

describe('copy, move and destination preserve the source tree (CORE-7)', () => {
  async function nestedTree(): Promise<void> {
    await mkdir(join(src, 'a'), { recursive: true });
    await mkdir(join(src, 'b', 'deep'), { recursive: true });
    await writeFile(join(src, 'top.txt'), 'top');
    await writeFile(join(src, 'a', 'same.txt'), 'from a');
    await writeFile(join(src, 'b', 'same.txt'), 'from b');
    await writeFile(join(src, 'b', 'deep', 'leaf.txt'), 'leaf');
  }
  const expectedTree = ['a/same.txt', 'b/deep/leaf.txt', 'b/same.txt', 'top.txt'];

  it('copy step with an inline destPath: nested tree on disk, rerun succeeds', async () => {
    await nestedTree();
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('copy-1', 'copy', { destPath: dest }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });
    const executor = new WorkflowExecutor();

    const first = await executor.execute(wf, 'run-1');
    expect(first.success).toBe(true);
    expect(treeOf(dest)).toEqual(expectedTree);
    // Two files sharing a basename both arrive, with their own content.
    expect(await readFile(join(dest, 'a', 'same.txt'), 'utf8')).toBe('from a');
    expect(await readFile(join(dest, 'b', 'same.txt'), 'utf8')).toBe('from b');

    // Before: COPYFILE_EXCL made every rerun fail with EEXIST.
    const second = await executor.execute(wf, 'run-2');
    expect(second.success).toBe(true);
    expect(treeOf(dest)).toEqual(expectedTree);
  });

  it('copy → destination: no EEXIST from copying the copy onto itself, twice', async () => {
    await nestedTree();
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('copy-1', 'copy'),
        step('dest-1', 'destination', { path: dest }),
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
        { id: 'e2', from: 'copy-1', to: 'dest-1', condition: 'on-success' },
      ],
    });
    const executor = new WorkflowExecutor();
    for (const runId of ['run-1', 'run-2']) {
      const result = await executor.execute(wf, runId);
      expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
      expect(treeOf(dest)).toEqual(expectedTree);
    }
  });

  it('source → destination keeps the tree', async () => {
    await nestedTree();
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('dest-1', 'destination', { path: dest }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' }],
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-1');
    expect(result.success).toBe(true);
    expect(treeOf(dest)).toEqual(expectedTree);
  });

  it('a changed source file still fails loudly instead of silently overwriting', async () => {
    await nestedTree();
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('copy-1', 'copy', { destPath: dest }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });
    const executor = new WorkflowExecutor();
    expect((await executor.execute(wf, 'run-1')).success).toBe(true);
    // A different file now sits at the destination's relative path.
    await writeFile(join(dest, 'top.txt'), 'somebody else edited this, longer');
    const second = await executor.execute(wf, 'run-2');
    expect(second.success).toBe(false);
    expect(await readFile(join(dest, 'top.txt'), 'utf8')).toBe('somebody else edited this, longer');
  });

  // Review 2026-11-12 #69: a source file EDITED since the last run used to
  // fail every rerun with EEXIST while the destination kept the old version.
  describe('an edited source file is brought up to date on the rerun (review 2026-11-12 #69)', () => {
    /** Rewrite `rel` in the source with new content and a clearly newer mtime. */
    async function editInSource(rel: string, content: string): Promise<void> {
      const file = join(src, rel);
      await writeFile(file, content);
      const later = new Date(Date.now() + 10_000);
      await fsp.utimes(file, later, later);
    }

    function noTempLeft(dir: string): void {
      expect(treeOf(dir).filter((n) => n.includes('.sv-') || n.includes('tmp'))).toEqual([]);
    }

    it.each([
      ['copy', (): WorkflowStep => step('w-1', 'copy', { destPath: dest })],
      ['destination', (): WorkflowStep => step('w-1', 'destination', { path: dest })],
    ])('%s step', async (_name, writer) => {
      await nestedTree();
      const wf = makeWorkflow({
        steps: [step('source-1', 'source', { path: src }), writer()],
        edges: [{ id: 'e1', from: 'source-1', to: 'w-1', condition: 'always' }],
      });
      const executor = new WorkflowExecutor();
      expect((await executor.execute(wf, 'run-1')).success).toBe(true);
      const untouchedBefore = (await fsp.stat(join(dest, 'a', 'same.txt'))).mtimeMs;

      await editInSource('top.txt', 'top, edited and longer');
      const logs: StepLogEvent[] = [];
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));
      const second = await executor.execute(wf, 'run-2');

      expect(second.success, JSON.stringify(second.stepResults)).toBe(true);
      // Without an undo trash the replaced file keeps no copy: the run log
      // names it, once (a warning, #46).
      const replacedLines = logs.filter((l) => l.stepId === 'w-1' && /Replaced/.test(l.message));
      expect(replacedLines).toHaveLength(1);
      expect(replacedLines[0]?.message).toContain('top.txt');
      expect(await readFile(join(dest, 'top.txt'), 'utf8')).toBe('top, edited and longer');
      // An unchanged file is not copied again.
      expect((await fsp.stat(join(dest, 'a', 'same.txt'))).mtimeMs).toBe(untouchedBefore);
      expect(treeOf(dest)).toEqual(expectedTree);
      noTempLeft(dest);
    });

    it('move step', async () => {
      await nestedTree();
      const wf = makeWorkflow({
        steps: [
          step('source-1', 'source', { path: src }),
          step('move-1', 'move', { destPath: dest }),
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'move-1', condition: 'always' }],
      });
      const executor = new WorkflowExecutor();
      expect((await executor.execute(wf, 'run-1')).success).toBe(true);

      // A newer version of a file that was moved last time.
      await editInSource('top.txt', 'top, version two');
      const second = await executor.execute(wf, 'run-2');

      expect(second.success, JSON.stringify(second.stepResults)).toBe(true);
      expect(await readFile(join(dest, 'top.txt'), 'utf8')).toBe('top, version two');
      expect(existsSync(join(src, 'top.txt'))).toBe(false);
      noTempLeft(dest);
    });

    it('"skip" leaves an existing destination file alone and says so', async () => {
      await nestedTree();
      const wf = makeWorkflow({
        steps: [
          step('source-1', 'source', { path: src }),
          step('copy-1', 'copy', { destPath: dest, conflictResolution: 'skip' }),
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
      });
      const executor = new WorkflowExecutor();
      expect((await executor.execute(wf, 'run-1')).success).toBe(true);
      await editInSource('top.txt', 'top, edited and longer');
      const logs: StepLogEvent[] = [];
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));

      const second = await executor.execute(wf, 'run-2');

      expect(second.success).toBe(true);
      expect(await readFile(join(dest, 'top.txt'), 'utf8')).toBe('top');
      expect(
        logs.some(
          (l) => l.stepId === 'copy-1' && l.level === 'warn' && /1 existing/.test(l.message),
        ),
      ).toBe(true);
    });

    it('"overwrite" replaces a destination file even when it is newer', async () => {
      await nestedTree();
      const wf = makeWorkflow({
        steps: [
          step('source-1', 'source', { path: src }),
          step('copy-1', 'copy', { destPath: dest, conflictResolution: 'overwrite' }),
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
      });
      const executor = new WorkflowExecutor();
      expect((await executor.execute(wf, 'run-1')).success).toBe(true);
      await writeFile(join(dest, 'top.txt'), 'edited at the destination, longer');

      const second = await executor.execute(wf, 'run-2');

      expect(second.success).toBe(true);
      expect(await readFile(join(dest, 'top.txt'), 'utf8')).toBe('top');
      noTempLeft(dest);
    });
  });

  it('move step keeps the tree and leaves the source root in place', async () => {
    await nestedTree();
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('move-1', 'move', { destPath: dest }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'move-1', condition: 'always' }],
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-1');
    expect(result.success).toBe(true);
    expect(treeOf(dest)).toEqual(expectedTree);
    expect(treeOf(src)).toEqual([]);
    // The user's configured source folder itself is never removed.
    expect(existsSync(src)).toBe(true);
  });

  // Review 2026-11-12 #46: a workflow that overwrote a destination file kept
  // no copy of the previous version — a damaged or encrypted source file
  // replaced the last good copy on the NAS with no way back. With the undo
  // trash configured the previous version goes there first, with the same
  // events (and so the same undo rows) as the sync engine.
  describe('the previous version goes to the undo trash (review 2026-11-12 #46)', () => {
    interface UndoMoved {
      runId: string;
      originalPath: string;
      backupPath: string;
      action: string;
      size: number;
    }

    async function editInSource(rel: string, content: string): Promise<void> {
      const file = join(src, rel);
      await writeFile(file, content);
      const later = new Date(Date.now() + 10_000);
      await fsp.utimes(file, later, later);
    }

    it.each([
      ['copy', (): WorkflowStep => step('w-1', 'copy', { destPath: dest })],
      ['destination', (): WorkflowStep => step('w-1', 'destination', { path: dest })],
      ['move', (): WorkflowStep => step('w-1', 'move', { destPath: dest })],
    ])('%s step', async (_name, writer) => {
      await nestedTree();
      const undoDir = join(tempDir, 'undo-trash');
      const wf = makeWorkflow({
        steps: [step('source-1', 'source', { path: src }), writer()],
        edges: [{ id: 'e1', from: 'source-1', to: 'w-1', condition: 'always' }],
      });
      const executor = new WorkflowExecutor(undefined, undefined, { undoDir });
      const moved: UndoMoved[] = [];
      executor.on('undo-backup-moved', (e: UndoMoved) => moved.push(e));
      const logs: StepLogEvent[] = [];
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));
      expect((await executor.execute(wf, 'run-1')).success).toBe(true);
      expect(moved).toEqual([]);

      await editInSource('top.txt', 'top, edited and longer');
      const second = await executor.execute(wf, 'run-2');
      expect(second.success, JSON.stringify(second.stepResults)).toBe(true);

      expect(moved).toHaveLength(1);
      const [event] = moved;
      expect(event).toMatchObject({ runId: 'run-2', action: 'overwrite', size: 3 });
      expect(await fsp.realpath(event!.originalPath)).toBe(
        await fsp.realpath(join(dest, 'top.txt')),
      );
      expect(event!.backupPath.startsWith(join(undoDir, 'run-2'))).toBe(true);
      expect(await readFile(event!.backupPath, 'utf8')).toBe('top');
      expect(await readFile(join(dest, 'top.txt'), 'utf8')).toBe('top, edited and longer');
      // Kept in the trash, so the replace is said at info level.
      const replaced = logs.filter((l) => l.stepId === 'w-1' && /Replaced/.test(l.message));
      expect(replaced.map((l) => l.level ?? 'info')).toEqual(['info']);
    });

    it('without an undo trash the replace is a warning, not an info line', async () => {
      await nestedTree();
      const wf = makeWorkflow({
        steps: [step('source-1', 'source', { path: src }), step('w-1', 'copy', { destPath: dest })],
        edges: [{ id: 'e1', from: 'source-1', to: 'w-1', condition: 'always' }],
      });
      const executor = new WorkflowExecutor();
      expect((await executor.execute(wf, 'run-1')).success).toBe(true);
      await editInSource('top.txt', 'top, edited and longer');
      const logs: StepLogEvent[] = [];
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));
      expect((await executor.execute(wf, 'run-2')).success).toBe(true);
      const replaced = logs.filter((l) => l.stepId === 'w-1' && /Replaced/.test(l.message));
      expect(replaced.map((l) => l.level)).toEqual(['warn']);
      expect(replaced[0]?.message).toMatch(/no copy of the previous version/);
    });

    it('a failed replace puts the previous version back and voids its row', async () => {
      await nestedTree();
      const undoDir = join(tempDir, 'undo-trash');
      const wf = makeWorkflow({
        steps: [step('source-1', 'source', { path: src }), step('w-1', 'copy', { destPath: dest })],
        edges: [{ id: 'e1', from: 'source-1', to: 'w-1', condition: 'always' }],
      });
      const executor = new WorkflowExecutor(undefined, undefined, { undoDir });
      expect((await executor.execute(wf, 'run-1')).success).toBe(true);
      await editInSource('top.txt', 'top, edited and longer');

      const moved: UndoMoved[] = [];
      const restored: Array<{ backupPath: string }> = [];
      executor.on('undo-backup-moved', (e: UndoMoved) => moved.push(e));
      executor.on('undo-backup-restored', (e: { backupPath: string }) => restored.push(e));
      const realRename = fsp.rename;
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        // The replace (temp → destination) is refused; the moves into and
        // out of the trash go through.
        const into = String(to);
        if (
          into.endsWith('top.txt') &&
          !into.startsWith(undoDir) &&
          !String(from).startsWith(undoDir)
        ) {
          throw Object.assign(new Error('EBUSY: busy'), { code: 'EBUSY' });
        }
        return realRename(from, to);
      });
      const second = await executor.execute(wf, 'run-2');
      expect(second.success).toBe(false);
      expect(moved).toHaveLength(1);
      expect(restored).toEqual([{ backupPath: moved[0]!.backupPath }]);
      expect(await readFile(join(dest, 'top.txt'), 'utf8')).toBe('top');
      expect(existsSync(moved[0]!.backupPath)).toBe(false);
    });
  });
});

// ── CORE-9: a cancel is honoured during sleeps and inside file loops ───────

describe('cancellation (CORE-9)', () => {
  it('stops during the retry delay instead of sleeping it out', async () => {
    const controller = new AbortController();
    const wf = makeWorkflow({
      steps: [
        step(
          'source-1',
          'source',
          { path: join(tempDir, 'does-not-exist') },
          { retryCount: 5, retryDelayMs: 10 * 60 * 1000 },
        ),
      ],
    });
    const started = Date.now();
    setTimeout(() => controller.abort(), 50);
    const result = await new WorkflowExecutor().execute(wf, 'run-cancel', controller.signal);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.success).toBe(false);
  });

  it('stops a wait step when the run is cancelled', async () => {
    const controller = new AbortController();
    const wf = makeWorkflow({ steps: [step('wait-1', 'wait', { waitMinutes: 60 })] });
    const started = Date.now();
    setTimeout(() => controller.abort(), 50);
    const result = await new WorkflowExecutor().execute(wf, 'run-wait', controller.signal);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.success).toBe(false);
  });

  it('stops a copy step at the next file boundary', async () => {
    for (let i = 0; i < 5; i++) await writeFile(join(src, `f${i}.txt`), `f${i}`);
    const controller = new AbortController();
    const realCopy = fsp.copyFile.bind(fsp);
    let copies = 0;
    vi.spyOn(fsp, 'copyFile').mockImplementation(async (from, to, mode) => {
      copies++;
      await realCopy(from, to, mode);
      // The user presses Stop while the first file is being copied.
      controller.abort();
    });
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('copy-1', 'copy', { destPath: dest }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-copy-cancel', controller.signal);
    expect(result.success).toBe(false);
    // Review 2026-11-12 #29: up to four files are in flight at once. Those
    // finish whole; nothing is started after the Stop.
    expect(copies).toBeLessThanOrEqual(4);
    expect(copies).toBeLessThan(5);
    expect(treeOf(dest)).toHaveLength(copies);
  });

  it('stops a delete step at the next file boundary', async () => {
    for (let i = 0; i < 5; i++) await writeFile(join(src, `f${i}.txt`), `f${i}`);
    const controller = new AbortController();
    const realUnlink = fsp.unlink.bind(fsp);
    vi.spyOn(fsp, 'unlink').mockImplementation(async (p) => {
      await realUnlink(p);
      controller.abort();
    });
    const wf = makeWorkflow({
      steps: [step('source-1', 'source', { path: src }), step('delete-1', 'delete')],
      edges: [{ id: 'e1', from: 'source-1', to: 'delete-1', condition: 'always' }],
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-del-cancel', controller.signal);
    expect(result.success).toBe(false);
    expect(treeOf(src)).toHaveLength(4);
  });
});

// Review 2026-11-12 #126: a step the cancel kept from starting says so with
// the abort code, so the run view can tell it from a step that failed.
describe('a step the cancel kept from starting (#126)', () => {
  it('logs its not-started line with WORKFLOW_ABORTED', async () => {
    const controller = new AbortController();
    const wf = makeWorkflow({
      steps: [
        step('wait-1', 'wait', { waitMinutes: 60 }),
        step('wait-2', 'wait', { waitMinutes: 0 }),
      ],
      edges: [{ id: 'e1', from: 'wait-1', to: 'wait-2', condition: 'always' }],
    });
    const executor = new WorkflowExecutor();
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    setTimeout(() => controller.abort(), 50);
    await executor.execute(wf, 'run-not-started', controller.signal);
    const notStarted = logs.find((l) => l.stepId === 'wait-2');
    expect(notStarted?.message).toMatch(/not started/);
    expect(notStarted?.code).toBe('WORKFLOW_ABORTED');
  });
});

// ── CORE-10: a cycle is never a green no-op ───────────────────────────────

describe('cyclic workflows (CORE-10)', () => {
  it('fails a fully cyclic workflow instead of reporting success', async () => {
    const wf = makeWorkflow({
      steps: [step('a', 'wait', { waitMinutes: 0 }), step('b', 'wait', { waitMinutes: 0 })],
      edges: [
        { id: 'e1', from: 'a', to: 'b', condition: 'always' },
        { id: 'e2', from: 'b', to: 'a', condition: 'always' },
      ],
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-cycle');
    expect(result.success).toBe(false);
    expect(result.stepResults.map((r) => r.stepId).sort()).toEqual(['a', 'b']);
    expect(result.stepResults.every((r) => !r.success)).toBe(true);
  });

  it('fails the steps of a cycle hanging off a normal root', async () => {
    await writeFile(join(src, 'x.txt'), 'x');
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('copy-1', 'copy', { destPath: dest }),
        step('wait-1', 'wait', { waitMinutes: 0 }),
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
        { id: 'e2', from: 'copy-1', to: 'wait-1', condition: 'always' },
        { id: 'e3', from: 'wait-1', to: 'copy-1', condition: 'always' },
      ],
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-cycle-2');
    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'copy-1')?.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'wait-1')?.success).toBe(false);
  });
});

// ── CORE-11: a delete that did not delete is a failure ─────────────────────

describe('delete and delete-condition failures (CORE-11)', () => {
  it('delete: reports files it could not remove, still removes the rest', async () => {
    await writeFile(join(src, 'gone.txt'), 'x');
    await writeFile(join(src, 'stuck.txt'), 'x');
    const realUnlink = fsp.unlink.bind(fsp);
    vi.spyOn(fsp, 'unlink').mockImplementation(async (p) => {
      if (typeof p === 'string' && basename(p) === 'stuck.txt') {
        throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      }
      await realUnlink(p);
    });
    const logs: StepLogEvent[] = [];
    const executor = new WorkflowExecutor();
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(
      makeWorkflow({
        steps: [step('source-1', 'source', { path: src }), step('delete-1', 'delete')],
        edges: [{ id: 'e1', from: 'source-1', to: 'delete-1', condition: 'always' }],
      }),
      'run-del',
    );
    expect(result.success).toBe(false);
    expect(existsSync(join(src, 'gone.txt'))).toBe(false);
    expect(existsSync(join(src, 'stuck.txt'))).toBe(true);
    expect(logs.some((l) => l.code === 'DELETE_FAILED' && l.message.includes('stuck.txt'))).toBe(
      true,
    );
    // Never claims it deleted the file that is still there.
    expect(logs.some((l) => l.message === 'Deleted 2 file(s)')).toBe(false);
  });

  // Security review: `this.safe()` dereferences the LEAF, so a delete of a
  // symlink deleted the file it points to. Delete targets go through
  // resolveSafeWritePath — parent resolved, a link leaf refused.
  it('delete: never deletes the target of a file swapped for a symlink', async () => {
    const fsSync = await import('node:fs');
    const elsewhere = join(src, '..', 'elsewhere');
    fsSync.mkdirSync(elsewhere, { recursive: true });
    const victim = join(elsewhere, 'victim.txt');
    await writeFile(victim, 'keep me');
    const planted = join(src, 'planted.txt');
    await writeFile(planted, 'listed by the source step');
    const executor = new WorkflowExecutor();
    // Between listing and deleting, the listed file becomes a link to a file
    // the workflow never listed.
    executor.on('step:started', (e: { stepId: string }) => {
      if (e.stepId !== 'delete-1') return;
      fsSync.unlinkSync(planted);
      fsSync.symlinkSync(victim, planted);
    });
    await executor.execute(
      makeWorkflow({
        steps: [step('source-1', 'source', { path: src }), step('delete-1', 'delete')],
        edges: [{ id: 'e1', from: 'source-1', to: 'delete-1', condition: 'always' }],
      }),
      'run-del-link',
    );
    expect(existsSync(victim)).toBe(true);
  });

  it('delete-condition: a failed unlink fails the step', async () => {
    await writeFile(join(src, 'big.bin'), Buffer.alloc(4096));
    vi.spyOn(fsp, 'unlink').mockRejectedValue(
      Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
    );
    const result = await new WorkflowExecutor().execute(
      makeWorkflow({
        steps: [
          step('source-1', 'source', { path: src }),
          step('dc-1', 'delete-condition', { largerThanKb: 1 }),
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'dc-1', condition: 'always' }],
      }),
      'run-dc',
    );
    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'dc-1')?.error).toMatch(/big\.bin/);
    expect(existsSync(join(src, 'big.bin'))).toBe(true);
  });

  it('delete-condition: paths outside the allowlist are refused, nothing is deleted', async () => {
    const outside = join(tempDir, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'victim.bin'), Buffer.alloc(4096));
    // The source is allowed; a forged upstream output pointing elsewhere is not.
    const executor = new WorkflowExecutor([src]);
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: outside }),
        step('dc-1', 'delete-condition', { largerThanKb: 1 }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'dc-1', condition: 'always' }],
    });
    // Bypass the source step's own allowlist check to model a path that
    // reached the delete step without one.
    const unsafeExecutor = executor as unknown as {
      runStep: (...args: unknown[]) => Promise<string[]>;
    };
    const realRunStep = unsafeExecutor.runStep.bind(executor);
    vi.spyOn(unsafeExecutor, 'runStep').mockImplementation(async (...args: unknown[]) => {
      const s = args[0] as WorkflowStep;
      if (s.type === 'source') return [join(outside, 'victim.bin')];
      return realRunStep(...args);
    });
    const result = await executor.execute(wf, 'run-dc-policy');
    expect(result.success).toBe(false);
    expect(existsSync(join(outside, 'victim.bin'))).toBe(true);
  });
});

// ── CORE-7 security follow-up: a preserved tree must not become a way out ──

describe('copy write targets are pinned to the destination (CORE-7 / CORE-16)', () => {
  const itLinks = process.platform !== 'win32' ? it : it.skip;

  itLinks('refuses a symlinked intermediate folder inside the destination, per file', async () => {
    await mkdir(join(src, 'a'), { recursive: true });
    await writeFile(join(src, 'a', 'f.txt'), 'via link');
    await writeFile(join(src, 'top.txt'), 'top');
    const outside = join(tempDir, 'outside');
    await mkdir(outside);
    // `dest/a` points somewhere the user never chose as a destination.
    const { symlinkSync } = await import('node:fs');
    symlinkSync(outside, join(dest, 'a'), 'dir');

    const logs: StepLogEvent[] = [];
    const executor = new WorkflowExecutor([tempDir]);
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(
      makeWorkflow({
        steps: [
          step('source-1', 'source', { path: src }),
          step('copy-1', 'copy', { destPath: dest }),
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
      }),
      'run-link',
    );

    expect(readdirSync(outside)).toEqual([]);
    // The other file is not held hostage by the refused one.
    expect(await readFile(join(dest, 'top.txt'), 'utf8')).toBe('top');
    expect(result.success).toBe(false);
    expect(logs.some((l) => l.code === 'COPY_FAILED' && l.message.includes('f.txt'))).toBe(true);
  });
});

// ── CORE-6 / CORE-9 / CORE-19: pack step reports what it dropped ───────────

describe('pack step per-file skips and cancellation', () => {
  itChmod('reports an unreadable input as a warning and marks the step partial', async () => {
    await writeFile(join(src, 'ok.txt'), 'ok');
    await writeFile(join(src, 'locked.txt'), 'secret');
    chmodSync(join(src, 'locked.txt'), 0o000);
    try {
      const executor = new WorkflowExecutor();
      const logs: StepLogEvent[] = [];
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));
      const result = await executor.execute(
        makeWorkflow({
          steps: [
            step('source-1', 'source', { path: src }),
            step('pack-1', 'pack', { destPath: dest, outputName: 'out', format: 'zip' }),
          ],
          edges: [{ id: 'e1', from: 'source-1', to: 'pack-1', condition: 'on-success' }],
        }),
        'run-pack-skip',
      );

      const pack = result.stepResults.find((r) => r.stepId === 'pack-1');
      expect(pack?.success).toBe(true);
      expect(pack?.partial).toBe(true);
      expect(result.partial).toBe(true);
      expect(
        logs.some(
          (l) => l.stepId === 'pack-1' && l.level === 'warn' && l.message.includes('locked.txt'),
        ),
      ).toBe(true);
      expect(existsSync(join(dest, 'out.zip'))).toBe(true);
    } finally {
      chmodSync(join(src, 'locked.txt'), 0o644);
    }
  });

  it('hands the run signal to the archive writer', async () => {
    await writeFile(join(src, 'a.txt'), 'a');
    const controller = new AbortController();
    const executor = new WorkflowExecutor();
    // Abort the moment the pack step announces itself — after the source
    // step finished, before the first entry is written.
    executor.on('step:log', (e: StepLogEvent) => {
      if (e.stepId === 'pack-1' && e.message.startsWith('Packing')) controller.abort();
    });
    const result = await executor.execute(
      makeWorkflow({
        steps: [
          step('source-1', 'source', { path: src }),
          step('pack-1', 'pack', { destPath: dest, outputName: 'out', format: 'zip' }),
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'pack-1', condition: 'on-success' }],
      }),
      'run-pack-cancel',
      controller.signal,
    );
    expect(result.success).toBe(false);
    expect(existsSync(join(dest, 'out.zip'))).toBe(false);
  });
});

// ── A copy / move / destination target inside its own source ──────────────
// With the source tree preserved (CORE-7), `D:\Data → D:\Data\copy` copies
// `copy\` into `copy\copy\` on the next run, and so on — a green run every
// time, until the disk is full. Refused before a single file is written.

describe('target inside its own source (COPY_DEST_INSIDE_SOURCE)', () => {
  function codesOf(executor: WorkflowExecutor): string[] {
    const codes: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => {
      if (e.code !== undefined) codes.push(e.code);
    });
    return codes;
  }

  beforeEach(async () => {
    await mkdir(join(src, 'a'), { recursive: true });
    await writeFile(join(src, 'a', 'one.txt'), 'one');
    await writeFile(join(src, 'two.txt'), 'two');
  });
  const original = ['a/one.txt', 'two.txt'];

  it.each([
    ['copy', 'destPath'],
    ['move', 'destPath'],
    ['destination', 'path'],
  ] as const)('refuses a %s step writing into its source', async (type, key) => {
    const inside = join(src, 'out');
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('step-1', type, { [key]: inside }, { retryCount: 2 }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'step-1', condition: 'always' }],
    });
    const executor = new WorkflowExecutor([tempDir]);
    const codes = codesOf(executor);

    const result = await executor.execute(wf, 'run-1');

    expect(result.success).toBe(false);
    expect(codes).toContain('COPY_DEST_INSIDE_SOURCE');
    // A configuration problem: not retried, and nothing written or moved.
    expect(codes.filter((c) => c === 'COPY_DEST_INSIDE_SOURCE')).toHaveLength(1);
    expect(existsSync(inside)).toBe(false);
    expect(treeOf(src)).toEqual(original);
  });

  it('refuses a copy onto the source folder itself', async () => {
    const wf = makeWorkflow({
      steps: [step('source-1', 'source', { path: src }), step('copy-1', 'copy', { destPath: src })],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });
    const executor = new WorkflowExecutor([tempDir]);
    const codes = codesOf(executor);
    expect((await executor.execute(wf, 'run-1')).success).toBe(false);
    expect(codes).toContain('COPY_DEST_INSIDE_SOURCE');
  });

  it('refuses through a link: compared canonically, not by spelling', async () => {
    const { symlinkSync } = await import('node:fs');
    const link = join(tempDir, 'src-link');
    symlinkSync(src, link, process.platform === 'win32' ? 'junction' : 'dir');
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: link }),
        step('copy-1', 'copy', { destPath: join(src, 'out') }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });
    const executor = new WorkflowExecutor([tempDir]);
    const codes = codesOf(executor);
    expect((await executor.execute(wf, 'run-1')).success).toBe(false);
    expect(codes).toContain('COPY_DEST_INSIDE_SOURCE');
    expect(existsSync(join(src, 'out'))).toBe(false);
  });

  it('a source INSIDE the destination is fine', async () => {
    const inbox = join(dest, 'inbox');
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, 'mail.txt'), 'mail');
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: inbox }),
        step('copy-1', 'copy', { destPath: dest }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });
    const result = await new WorkflowExecutor([tempDir]).execute(wf, 'run-1');
    expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
    expect(treeOf(dest)).toEqual(['inbox/mail.txt', 'mail.txt']);
  });

  it('copy → destination outside the source still works (no false positive)', async () => {
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('copy-1', 'copy'),
        step('dest-1', 'destination', { path: dest }),
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
        { id: 'e2', from: 'copy-1', to: 'dest-1', condition: 'on-success' },
      ],
    });
    const result = await new WorkflowExecutor([tempDir]).execute(wf, 'run-1');
    expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
    expect(treeOf(dest)).toEqual(original);
  });
});

// ── #196: two ledger rows written in the same millisecond ─────────────────

describe('backup ledger ids (review 2026-11-12 #196)', () => {
  it('records two backups finished in the same millisecond as two rows', async () => {
    await writeFile(join(src, 'a.txt'), 'a');
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const workflow = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('backup-1', 'backup', {
          destDir: dest,
          nameTemplate: 'sich_%YYYY%MM%DD',
          packed: false,
          format: '7z',
        }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    vi.spyOn(Math, 'random').mockReturnValue(0.123456789);

    const first = await executor.execute(workflow, 'run-ledger-1');
    const second = await executor.execute(workflow, 'run-ledger-2');

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    const rows = ledger.listByWorkflow('wf1');
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
    expect(logs.some((l) => l.message.includes('BACKUP_LEDGER_WRITE_FAILED'))).toBe(false);
    db.close();
  });
});

// ── #4: two sources feeding one destination with the same file name ───────

describe('same-run target collision (review 2026-11-12 #4)', () => {
  let srcA: string;
  let srcB: string;

  beforeEach(async () => {
    srcA = join(tempDir, 'ProjektA');
    srcB = join(tempDir, 'ProjektB');
    await mkdir(srcA);
    await mkdir(srcB);
    await writeFile(join(srcA, 'Notizen.docx'), 'from A');
    await writeFile(join(srcB, 'Notizen.docx'), 'from B, newer');
    const later = new Date(Date.now() + 60_000);
    await fsp.utimes(join(srcB, 'Notizen.docx'), later, later);
    await writeFile(join(srcB, 'only-b.txt'), 'b');
  });

  function twoSourcesInto(type: 'copy' | 'destination', conflict?: 'overwrite' | 'skip'): Workflow {
    const extra = conflict === undefined ? {} : { conflictResolution: conflict };
    const config = type === 'destination' ? { path: dest, ...extra } : { destPath: dest, ...extra };
    return makeWorkflow({
      steps: [
        step('source-1', 'source', { path: srcA }),
        step('source-2', 'source', { path: srcB }),
        step('out-1', type, config),
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'out-1', condition: 'always' },
        { id: 'e2', from: 'source-2', to: 'out-1', condition: 'always' },
      ],
    });
  }

  for (const [type, conflict] of [
    ['destination', undefined],
    ['copy', undefined],
    ['copy', 'overwrite'],
    ['destination', 'skip'],
  ] as const) {
    it(`fails loudly and keeps A's file (${type}, ${conflict ?? 'default'})`, async () => {
      const executor = new WorkflowExecutor();
      const result = await executor.execute(twoSourcesInto(type, conflict), 'run-collision');

      expect(result.success).toBe(false);
      const out = result.stepResults.find((r) => r.stepId === 'out-1');
      expect(out?.success).toBe(false);
      expect(out?.error).toContain(join(srcA, 'Notizen.docx'));
      expect(out?.error).toContain(join(srcB, 'Notizen.docx'));
      expect(await readFile(join(dest, 'Notizen.docx'), 'utf8')).toBe('from A');
      // The other files still arrived.
      expect(await readFile(join(dest, 'only-b.txt'), 'utf8')).toBe('b');
    });
  }

  it('two separate copy steps into one folder: the second write fails', async () => {
    const workflow = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: srcA }),
        step('source-2', 'source', { path: srcB }),
        step('copy-1', 'copy', { destPath: dest }),
        step('copy-2', 'copy', { destPath: dest }),
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
        { id: 'e2', from: 'source-2', to: 'copy-2', condition: 'always' },
      ],
    });
    const executor = new WorkflowExecutor();
    const result = await executor.execute(workflow, 'run-collision-two-steps');

    expect(result.success).toBe(false);
    const content = await readFile(join(dest, 'Notizen.docx'), 'utf8');
    const failed = result.stepResults.filter((r) => !r.success).map((r) => r.stepId);
    expect(failed).toHaveLength(1);
    // Whichever step ran second failed, and the first one's bytes are there.
    expect(content).toBe(failed[0] === 'copy-2' ? 'from A' : 'from B, newer');
  });

  it('a copy step followed by a destination step into the same folder still succeeds', async () => {
    const workflow = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: srcB }),
        step('copy-1', 'copy', { destPath: dest }),
        step('dest-1', 'destination', { path: dest }),
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
        { id: 'e2', from: 'copy-1', to: 'dest-1', condition: 'on-success' },
      ],
    });
    const result = await new WorkflowExecutor().execute(workflow, 'run-copy-then-dest');

    expect(result.success).toBe(true);
    expect(await readFile(join(dest, 'Notizen.docx'), 'utf8')).toBe('from B, newer');
  });

  it('a rerun with an edited single source still brings the file up to date', async () => {
    const workflow = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: srcA }),
        step('copy-1', 'copy', { destPath: dest }),
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' }],
    });
    expect((await new WorkflowExecutor().execute(workflow, 'r1')).success).toBe(true);
    await writeFile(join(srcA, 'Notizen.docx'), 'from A, edited');
    const later = new Date(Date.now() + 120_000);
    await fsp.utimes(join(srcA, 'Notizen.docx'), later, later);

    expect((await new WorkflowExecutor().execute(workflow, 'r2')).success).toBe(true);
    expect(await readFile(join(dest, 'Notizen.docx'), 'utf8')).toBe('from A, edited');
  });
});
