// ---------------------------------------------------------------------------
// WorkflowExecutor — six-figure file lists and a successor that throws
// (review 2026-11-12 #11)
// ---------------------------------------------------------------------------
// A Sicherung of a folder with ~150 000 files used to fail every run with
// "Maximum call stack size exceeded": the successor collected its inputs with
// `push(...predOutputs)`, which spreads the whole list into one call. The
// throw escaped the successor (it happened before its own try) and was caught
// by the SOURCE step, which was re-marked failed — or, with a retry count,
// rescanned and reported a green run that had never started its backup.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowExecutor } from './workflow-executor.js';
import type {
  Workflow,
  WorkflowStep,
  StepCompletedEvent,
  StepStartedEvent,
} from './workflow-types.js';

function makeWorkflow(steps: WorkflowStep[]): Workflow {
  return {
    id: 'wf-large',
    name: 'Large',
    description: '',
    steps,
    edges: [{ id: 'e1', from: 'source-1', to: 'next-1', condition: 'always' }],
    triggers: [],
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function step(
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
  retryCount = 0,
): WorkflowStep {
  return { id, type, config, retryCount, retryDelayMs: 0 };
}

type RunStep = (...args: unknown[]) => Promise<string[]>;

let tempDir: string;
let src: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wf-large-'));
  src = join(tempDir, 'src');
  await mkdir(src, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

/**
 * The source step "finds" `count` files without a six-figure tree on disk;
 * every other step echoes the inputs it was handed.
 */
function stubSteps(executor: WorkflowExecutor, count: number): { calls: Map<string, number> } {
  const unsafe = executor as unknown as { runStep: RunStep };
  const calls = new Map<string, number>();
  const big = Array.from({ length: count }, (_, i) => join(src, `f${i}.txt`));
  vi.spyOn(unsafe, 'runStep').mockImplementation(async (...args: unknown[]) => {
    const s = args[0] as WorkflowStep;
    calls.set(s.id, (calls.get(s.id) ?? 0) + 1);
    if (s.type === 'source') return big;
    return args[1] as string[];
  });
  return { calls };
}

describe('a successor fed by a six-figure file list (review 2026-11-12 #11)', () => {
  it('hands all 300 000 paths to the successor and finishes both steps once', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    stubSteps(executor, 300_000);
    const completed: StepCompletedEvent[] = [];
    executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));

    const result = await executor.execute(
      makeWorkflow([step('source-1', 'source', { path: src }), step('next-1', 'filter', {})]),
      'run-large',
    );

    expect(result.success).toBe(true);
    expect(result.stepResults.find((r) => r.stepId === 'source-1')?.success).toBe(true);
    expect(result.stepResults.find((r) => r.stepId === 'next-1')?.outputPaths).toHaveLength(
      300_000,
    );
    expect(completed.map((e) => `${e.stepId}:${e.status}`)).toEqual([
      'source-1:success',
      'next-1:success',
    ]);
  });

  it('does not rescan the source and report green when the list is large', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    const { calls } = stubSteps(executor, 300_000);

    const result = await executor.execute(
      makeWorkflow([step('source-1', 'source', { path: src }, 1), step('next-1', 'filter', {})]),
      'run-large-retry',
    );

    expect(calls.get('source-1')).toBe(1);
    expect(result.stepResults.find((r) => r.stepId === 'next-1')?.success).toBe(true);
    expect(result.success).toBe(true);
  });
});

describe("a successor's failure is never blamed on its predecessor (review 2026-11-12 #11)", () => {
  it('does not re-run or re-mark a finished source when its successor throws', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    const { calls } = stubSteps(executor, 3);
    const completed: StepCompletedEvent[] = [];
    executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));
    // A throw that escapes the successor's own failure handling.
    executor.on('step:started', (e: StepStartedEvent) => {
      if (e.stepId === 'next-1') throw new Error('listener exploded');
    });

    let outcome: 'resolved-green' | 'resolved-red' | 'rejected';
    try {
      const result = await executor.execute(
        makeWorkflow([step('source-1', 'source', { path: src }, 1), step('next-1', 'filter', {})]),
        'run-throwing-successor',
      );
      outcome = result.success ? 'resolved-green' : 'resolved-red';
    } catch {
      outcome = 'rejected';
    }

    expect(outcome).not.toBe('resolved-green');
    expect(calls.get('source-1')).toBe(1);
    // The source finished once, as success — never a second, failed verdict.
    expect(completed.filter((e) => e.stepId === 'source-1').map((e) => e.status)).toEqual([
      'success',
    ]);
  });
});
