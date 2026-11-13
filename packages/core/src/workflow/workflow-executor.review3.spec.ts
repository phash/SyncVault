// ---------------------------------------------------------------------------
// SyncVault — WorkflowExecutor, review 2026-11-12 round 3 (engine-workflow)
// ---------------------------------------------------------------------------
// Every test here runs a real workflow over real temp folders and checks the
// result on disk, not only the step status (CLAUDE.md: "Very stable").
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp, { mkdtemp, rm, mkdir, writeFile, readFile, utimes } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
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
