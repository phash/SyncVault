// ---------------------------------------------------------------------------
// SyncVault — WorkflowExecutor, review 2026-11-12 round 3 (engine-workflow)
// ---------------------------------------------------------------------------
// Every test here runs a real workflow over real temp folders and checks the
// result on disk, not only the step status (CLAUDE.md: "Very stable").
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp, { mkdtemp, rm, mkdir, writeFile, readFile, utimes } from 'node:fs/promises';
import fsSync, { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowExecutor } from './workflow-executor.js';
import type { Workflow, WorkflowStep, StepLogEvent } from './workflow-types.js';

function makeWorkflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf1',
    name: 'Review 3',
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

function step(id: string, type: WorkflowStep['type'], config: Record<string, unknown> = {}) {
  return { id, type, config, retryCount: 0, retryDelayMs: 0 } satisfies WorkflowStep;
}

function chain(...ids: string[]): Workflow['edges'] {
  const edges: Workflow['edges'] = [];
  for (let i = 1; i < ids.length; i++) {
    edges.push({ id: `e${i}`, from: ids[i - 1] ?? '', to: ids[i] ?? '', condition: 'always' });
  }
  return edges;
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

const DAY = 24 * 60 * 60 * 1000;

let tempDir: string;
let src: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'sv-wf-review3-'));
  src = join(tempDir, 'src');
  await mkdir(src, { recursive: true });
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function aged(rel: string, days: number, content = rel): Promise<string> {
  const p = join(src, rel);
  await mkdir(join(p, '..'), { recursive: true });
  await writeFile(p, content);
  const t = new Date(Date.now() - days * DAY);
  await utimes(p, t, t);
  return p;
}

// ── #6: Bedingtes Löschen ──────────────────────────────────────────────────
describe('delete-condition step (review 2026-11-12 #6, owner decision R3 #6)', () => {
  interface UndoMoved {
    runId: string;
    originalPath: string;
    backupPath: string;
    action: string;
    size: number;
  }

  function deleteConditionWorkflow(config: Record<string, unknown>): Workflow {
    return makeWorkflow({
      steps: [step('source-1', 'source', { path: src }), step('del-1', 'delete-condition', config)],
      edges: chain('source-1', 'del-1'),
    });
  }

  it('deletes only files that meet every set condition; 0 is not a condition', async () => {
    await aged('old.pdf', 40);
    await aged('sub/old.tmp', 40);
    await aged('new.tmp', 1);

    const result = await new WorkflowExecutor().execute(
      deleteConditionWorkflow({ olderThanDays: 30, largerThanKb: 0, nameRegex: '\\.tmp$' }),
      'run-1',
    );

    expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
    expect(treeOf(src)).toEqual(['new.tmp', 'old.pdf']);
  });

  it('moves each deleted file into the undo trash and announces it as a delete', async () => {
    await aged('sub/old.tmp', 40, 'old bytes');
    await aged('keep.txt', 40);
    const undoDir = join(tempDir, 'undo-trash');
    const executor = new WorkflowExecutor(undefined, undefined, { undoDir });
    const moved: UndoMoved[] = [];
    executor.on('undo-backup-moved', (e: UndoMoved) => moved.push(e));

    const result = await executor.execute(
      deleteConditionWorkflow({ olderThanDays: 30, nameRegex: '\\.tmp$' }),
      'run-7',
    );

    expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
    expect(treeOf(src)).toEqual(['keep.txt']);
    expect(moved).toHaveLength(1);
    const [event] = moved;
    expect(event).toMatchObject({ runId: 'run-7', action: 'delete', size: 9 });
    expect(event!.backupPath.startsWith(join(undoDir, 'run-7'))).toBe(true);
    expect(event!.backupPath.endsWith(join('sub', 'old.tmp'))).toBe(true);
    expect(await readFile(event!.backupPath, 'utf8')).toBe('old bytes');
    expect(await fsp.realpath(join(event!.originalPath, '..'))).toBe(
      await fsp.realpath(join(src, 'sub')),
    );
  });

  it('without an undo trash the deletion says that no copy was kept', async () => {
    await aged('old.tmp', 40);
    const executor = new WorkflowExecutor();
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(deleteConditionWorkflow({ nameRegex: '\\.tmp$' }), 'r');
    expect(result.success).toBe(true);
    expect(existsSync(join(src, 'old.tmp'))).toBe(false);
    expect(logs.some((l) => l.level === 'warn' && /no copy/.test(l.message))).toBe(true);
  });
});

// ── #11: a writing step without its destination right after it ───────────
describe('copy / move / pack need the destination right after them (review 2026-11-12 #11)', () => {
  let dest: string;
  beforeEach(() => {
    dest = join(tempDir, 'dest');
  });

  it.each([
    ['pack', { format: 'zip', outputName: 'archiv' }],
    ['move', {}],
    ['copy', {}],
  ] as const)('%s → filter → destination fails loudly and writes nothing', async (type, cfg) => {
    await aged('a.txt', 1);
    await aged('b.tmp', 1);
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('w-1', type, cfg),
        step('filter-1', 'filter', { exclude: '*.tmp' }),
        step('dest-1', 'destination', { path: dest }),
      ],
      edges: chain('source-1', 'w-1', 'filter-1', 'dest-1'),
    });
    const executor = new WorkflowExecutor();
    const codes: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => {
      if (e.code !== undefined) codes.push(e.code);
    });

    const result = await executor.execute(wf, 'run-1');

    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'w-1')?.success).toBe(false);
    expect(codes).toContain('STEP_NO_DESTINATION');
    expect(existsSync(dest) ? treeOf(dest) : []).toEqual([]);
    expect(treeOf(src)).toEqual(['a.txt', 'b.tmp']);
  });

  it('pack → destination still writes the archive', async () => {
    await aged('a.txt', 1);
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('p-1', 'pack', { format: 'zip', outputName: 'archiv' }),
        step('dest-1', 'destination', { path: dest }),
      ],
      edges: chain('source-1', 'p-1', 'dest-1'),
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-1');
    expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
    expect(treeOf(dest)).toEqual(['archiv.zip']);
  });

  it('pack reads its own destDir and archiveName, which the schema accepts', async () => {
    await aged('a.txt', 1);
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('p-1', 'pack', { format: 'zip', destDir: dest, archiveName: 'x' }),
      ],
      edges: chain('source-1', 'p-1'),
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-1');
    expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
    expect(treeOf(dest)).toEqual(['x.zip']);
  });

  // Security review 2026-11-13 #5: a workflow stored before the schema
  // refused such names. The step fails with a clear error; nothing is
  // written outside the validated destination.
  it.each(['archiveName', 'outputName'] as const)(
    'fails the step for a %s that leaves the destination, writing nothing outside',
    async (field) => {
      await aged('a.txt', 1);
      await mkdir(dest, { recursive: true });
      const wf = makeWorkflow({
        steps: [
          step('source-1', 'source', { path: src }),
          step('p-1', 'pack', { format: 'zip', destDir: dest, [field]: '../escaped' }),
        ],
        edges: chain('source-1', 'p-1'),
      });
      const result = await new WorkflowExecutor().execute(wf, 'run-1');
      expect(result.success).toBe(false);
      const packResult = result.stepResults.find((r) => r.stepId === 'p-1');
      expect(JSON.stringify(packResult)).toMatch(/archive name/i);
      expect(existsSync(join(tempDir, 'escaped.zip'))).toBe(false);
      expect(treeOf(dest)).toEqual([]);
    },
  );
});

// ── #69: a delete after a step that wrote files ───────────────────────────
describe('a delete never receives what a step before it just wrote (review 2026-11-12 #69)', () => {
  let dest: string;
  beforeEach(() => {
    dest = join(tempDir, 'dest');
  });

  it.each([
    ['delete', {}],
    ['delete-condition', { nameRegex: '.' }],
  ] as const)('pack → %s keeps the archive and fails the step', async (type, cfg) => {
    await aged('a.txt', 1);
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('p-1', 'pack', { format: 'zip', outputName: 'archiv', destDir: dest }),
        step('del-1', type, cfg),
      ],
      edges: chain('source-1', 'p-1', 'del-1'),
    });
    const executor = new WorkflowExecutor();
    const codes: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => {
      if (e.code !== undefined) codes.push(e.code);
    });

    const result = await executor.execute(wf, 'run-1');

    expect(result.success).toBe(false);
    expect(codes).toContain('DELETE_STEP_OUTPUT');
    expect(treeOf(dest)).toEqual(['archiv.zip']);
    expect(treeOf(src)).toEqual(['a.txt']);
  });

  it('copy → destination → … a delete fed by the copy keeps the copies', async () => {
    await aged('a.txt', 1);
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('c-1', 'copy', { destPath: dest }),
        step('filter-1', 'filter', {}),
        step('del-1', 'delete', {}),
      ],
      edges: chain('source-1', 'c-1', 'filter-1', 'del-1'),
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-1');
    expect(result.success).toBe(false);
    expect(treeOf(dest)).toEqual(['a.txt']);
  });
});

// ── #7: the legacy pack step keeps the folder structure ───────────────────
describe('pack step entry names (review 2026-11-12 #7)', () => {
  let dest: string;
  beforeEach(() => {
    dest = join(tempDir, 'dest');
  });

  /** Central-directory names of an uncompressed-name ZIP (see pack.spec.ts). */
  async function zipNames(archivePath: string): Promise<string[]> {
    const buf = await readFile(archivePath);
    const names: string[] = [];
    for (let i = 0; i + 46 <= buf.length; i++) {
      if (buf.readUInt32LE(i) !== 0x02014b50) continue;
      const nameLen = buf.readUInt16LE(i + 28);
      if (i + 46 + nameLen > buf.length) continue;
      names.push(buf.toString('utf8', i + 46, i + 46 + nameLen));
    }
    return names.sort();
  }

  /** Entry names of a gzip'd TAR (plain ustar names, no long-name records). */
  async function tarGzNames(archivePath: string): Promise<string[]> {
    const { gunzipSync } = await import('node:zlib');
    const tar = gunzipSync(await readFile(archivePath));
    const names: string[] = [];
    for (let off = 0; off + 512 <= tar.length; ) {
      const block = tar.subarray(off, off + 512);
      if (block.every((b) => b === 0)) break;
      const size = parseInt(block.toString('ascii', 124, 135).replace(/\0/g, '').trim(), 8) || 0;
      const raw = block.subarray(0, 100);
      const end = raw.indexOf(0);
      names.push(raw.toString('utf8', 0, end === -1 ? raw.length : end));
      off += 512 + Math.ceil(size / 512) * 512;
    }
    return names.sort();
  }

  function packWorkflow(format: string): Workflow {
    return makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('p-1', 'pack', { format, outputName: 'projekte' }),
        step('dest-1', 'destination', { path: dest }),
      ],
      edges: chain('source-1', 'p-1', 'dest-1'),
    });
  }

  it.each([
    ['zip', 'projekte.zip', zipNames],
    ['tar.gz', 'projekte.tar.gz', tarGzNames],
  ] as const)(
    '%s keeps the relative paths and de-duplicates by case',
    async (format, file, read) => {
      await aged('2024/Angebot.docx', 1, 'A');
      await aged('2025/Angebot.docx', 1, 'B');
      await aged('sub/deep/file.txt', 1);
      await aged('C/Report.pdf', 1);
      await aged('c/report.pdf', 1);
      const executor = new WorkflowExecutor();
      const logs: StepLogEvent[] = [];
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));

      const result = await executor.execute(packWorkflow(format), 'run-1');

      expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
      const names = await read(join(dest, file));
      expect(names).toContain('2024/Angebot.docx');
      expect(names).toContain('2025/Angebot.docx');
      expect(names).toContain('sub/deep/file.txt');
      const reports = names.filter((n) => /report(_2)?\.pdf$/i.test(n));
      expect(reports).toHaveLength(2);
      expect(new Set(reports.map((n) => n.toLowerCase())).size).toBe(2);
      expect(
        logs.some((l) => l.stepId === 'p-1' && l.level === 'warn' && /Stored as/.test(l.message)),
      ).toBe(true);
    },
  );
});

// ── #100: a destination that refuses file times ───────────────────────────
describe('copy step on a destination that refuses file times (review 2026-11-12 #100)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('warns once per step, and the run still succeeds', async () => {
    const dest = join(tempDir, 'dest');
    for (const n of ['1', '2', '3', '4', '5']) await aged(`f${n}.txt`, 2);
    vi.spyOn(fsp, 'utimes').mockRejectedValue(
      Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }),
    );
    const wf = makeWorkflow({
      steps: [step('source-1', 'source', { path: src }), step('c-1', 'copy', { destPath: dest })],
      edges: chain('source-1', 'c-1'),
    });
    const executor = new WorkflowExecutor();
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const timesWarnings = (): StepLogEvent[] =>
      logs.filter((l) => l.level === 'warn' && /file times/.test(l.message));

    expect((await executor.execute(wf, 'run-1')).success).toBe(true);
    expect(timesWarnings()).toHaveLength(1);

    const second = await executor.execute(wf, 'run-2');
    expect(second.success).toBe(true);
    expect(timesWarnings()).toHaveLength(2);
    expect(treeOf(dest)).toEqual(['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt']);
  });
});

// ── #5: an excluded folder that cannot be listed is not walked ────────────
describe('a folder every branch excludes is not walked (review 2026-11-12 #5)', () => {
  let dest: string;
  beforeEach(() => {
    dest = join(tempDir, 'dest');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Make `readdir` of `dir` fail the way a denied ACL does. */
  function denyReaddirOf(dir: string): void {
    const realReaddir = fsp.readdir.bind(fsp);
    vi.spyOn(fsp, 'readdir').mockImplementation(((p: unknown, opts?: unknown) => {
      if (typeof p === 'string' && p === dir) {
        return Promise.reject(
          Object.assign(new Error(`EACCES: permission denied, scandir '${p}'`), { code: 'EACCES' }),
        );
      }
      return realReaddir(p as string, opts as undefined);
    }) as typeof fsp.readdir);
  }

  async function lockedSource(): Promise<void> {
    await aged('a.txt', 1);
    await aged('locked/x.txt', 1);
    denyReaddirOf(await fsp.realpath(join(src, 'locked')));
  }

  function sourceFilterDest(exclude: string, extra: Partial<Workflow> = {}): Workflow {
    return makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('filter-1', 'filter', { exclude }),
        step('dest-1', 'destination', { path: dest }),
      ],
      edges: chain('source-1', 'filter-1', 'dest-1'),
      ...extra,
    });
  }

  it.each(['locked/**', 'locked', 'LOCKED/**'])(
    'exclude %s: no warning, not partial, the rest copied',
    async (exclude) => {
      await lockedSource();
      const executor = new WorkflowExecutor();
      const logs: StepLogEvent[] = [];
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));

      const result = await executor.execute(sourceFilterDest(exclude), 'run-1');

      expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
      expect(result.partial ?? false).toBe(false);
      expect(logs.some((l) => /could not be (read|listed)/.test(l.message))).toBe(false);
      expect(treeOf(dest)).toEqual(['a.txt']);
    },
  );

  it('never skips a folder the filter keeps (a same-named folder deeper down)', async () => {
    await aged('locked/x.txt', 1);
    await aged('a/locked/y.txt', 1);
    await aged('a/b.txt', 1);
    const result = await new WorkflowExecutor().execute(sourceFilterDest('locked/**'), 'run-1');
    expect(result.success).toBe(true);
    expect(treeOf(dest)).toEqual(['a/b.txt', 'a/locked/y.txt']);
  });

  it('an exclude that does not cover the folder keeps the warning', async () => {
    await lockedSource();
    const result = await new WorkflowExecutor().execute(sourceFilterDest('other/**'), 'run-1');
    expect(result.success).toBe(true);
    expect(result.partial).toBe(true);
  });

  it('an unfiltered second branch keeps the warning', async () => {
    await lockedSource();
    const dest2 = join(tempDir, 'dest2');
    const wf = makeWorkflow({
      steps: [
        step('source-1', 'source', { path: src }),
        step('filter-1', 'filter', { exclude: 'locked/**' }),
        step('dest-1', 'destination', { path: dest }),
        step('dest-2', 'destination', { path: dest2 }),
      ],
      edges: [
        ...chain('source-1', 'filter-1', 'dest-1'),
        { id: 'e9', from: 'source-1', to: 'dest-2', condition: 'always' },
      ],
    });
    const result = await new WorkflowExecutor().execute(wf, 'run-1');
    expect(result.partial).toBe(true);
  });
});

// ── #18: the workflow steps resolve the allowlist roots once per run ──────
describe('workflow path checks resolve the roots once per run (review 2026-11-12 #18)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('copy step: stays well below one realpath per root per check', async () => {
    const dest = join(tempDir, 'dest');
    const roots = ['r1', 'r2', 'r3', 'r4', 'r5'].map((r) => join(tempDir, r));
    for (const r of roots) await mkdir(r);
    for (let i = 0; i < 100; i++) await aged(`sub/f${i}.txt`, 1);
    const wf = makeWorkflow({
      steps: [step('source-1', 'source', { path: src }), step('c-1', 'copy', { destPath: dest })],
      edges: chain('source-1', 'c-1'),
    });
    const executor = new WorkflowExecutor([...roots, src, dest]);
    const spy = vi.spyOn(fsSync.realpathSync, 'native');

    const result = await executor.execute(wf, 'run-perf');

    expect(result.success, JSON.stringify(result.stepResults)).toBe(true);
    // A handful of checks per file (read twice, write twice), one parent
    // realpath each, plus the roots once. Before: ~10 per check.
    expect(spy.mock.calls.length).toBeLessThanOrEqual(100 * 6 + 60);
    spy.mockRestore();
    expect(treeOf(dest)).toHaveLength(100);
    expect(await readFile(join(dest, 'sub', 'f99.txt'), 'utf8')).toBe('sub/f99.txt');
  });

  it('a destination folder swapped for a link mid-run is still refused', async () => {
    const dest = join(tempDir, 'dest');
    const outside = join(tempDir, 'outside');
    await mkdir(outside);
    await aged('a/one.txt', 1);
    await aged('b/two.txt', 1);
    const wf = makeWorkflow({
      steps: [step('source-1', 'source', { path: src }), step('c-1', 'copy', { destPath: dest })],
      edges: chain('source-1', 'c-1'),
    });
    const executor = new WorkflowExecutor([src, dest]);
    let swapped = false;
    executor.on('step:progress', () => {
      if (swapped || !existsSync(join(dest, 'a'))) return;
      swapped = true;
      fsSync.mkdirSync(join(dest, 'b'), { recursive: true });
      fsSync.rmSync(join(dest, 'b'), { recursive: true });
      fsSync.symlinkSync(outside, join(dest, 'b'));
    });

    await executor.execute(wf, 'run-swap');

    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('path validation hands the event loop back on a slow share (review 2026-11-12 #18)', () => {
  it('yields at least every ~16 ms, not only every 500 paths', async () => {
    const { partitionPathsYielding } = await import('./workflow-executor.js');
    let turns = 0;
    let running = true;
    const tick = (): void => {
      turns++;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    const paths = Array.from({ length: 100 }, (_v, i) => `/x/${i}`);
    await partitionPathsYielding(paths, (p) => {
      const until = performance.now() + 1;
      while (performance.now() < until) {
        // A blocking realpath over SMB.
      }
      return p;
    });
    running = false;
    expect(turns).toBeGreaterThanOrEqual(4);
  });
});
