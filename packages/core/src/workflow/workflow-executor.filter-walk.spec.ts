// ---------------------------------------------------------------------------
// WorkflowExecutor — filter step and source walk on large trees
// (review 2026-11-12 #1, #30)
// ---------------------------------------------------------------------------
// #1: the filter step built a new Minimatch for every file × pattern ×
// ancestor folder inside one synchronous Array.filter. On a source with
// 100 000 files the process (in embedded mode: the whole window) froze for
// seconds, and Stop had no effect until the filter returned.
// #30: the source walk read one folder at a time, and the size filter stated
// one file at a time without ever looking at the abort signal.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp, { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { Dirent } from 'node:fs';

const counters = vi.hoisted(() => ({ constructions: 0 }));

vi.mock('minimatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('minimatch')>();
  class CountingMinimatch extends actual.Minimatch {
    constructor(...args: ConstructorParameters<typeof actual.Minimatch>) {
      super(...args);
      counters.constructions++;
    }
  }
  const minimatch = (...args: Parameters<typeof actual.minimatch>): boolean => {
    // Every call of the function form compiles its pattern again.
    counters.constructions++;
    return actual.minimatch(...args);
  };
  return { ...actual, Minimatch: CountingMinimatch, minimatch };
});

import { WorkflowExecutor } from './workflow-executor.js';
import type { Workflow, WorkflowStep, StepLogEvent } from './workflow-types.js';

function step(
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
): WorkflowStep {
  return { id, type, config, retryCount: 0, retryDelayMs: 0 };
}

function makeWorkflow(steps: WorkflowStep[]): Workflow {
  return {
    id: 'wf-filter-walk',
    name: 'Filter walk',
    description: '',
    steps,
    edges: steps.slice(1).map((s, i) => ({
      id: `e${i}`,
      from: steps[i]?.id ?? '',
      to: s.id,
      condition: 'always' as const,
    })),
    triggers: [],
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

type RunStep = (...args: unknown[]) => Promise<string[]>;

let tempDir: string;
let src: string;

beforeEach(async () => {
  counters.constructions = 0;
  tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wf-filterwalk-'));
  src = join(tempDir, 'src');
  await mkdir(src, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

/**
 * The source step "finds" `paths` without a tree on disk; every other step
 * runs for real.
 */
function stubSource(executor: WorkflowExecutor, paths: string[]): void {
  const unsafe = executor as unknown as { runStep: RunStep };
  const original = unsafe.runStep.bind(executor);
  vi.spyOn(unsafe, 'runStep').mockImplementation(async (...args: unknown[]) => {
    const s = args[0] as WorkflowStep;
    if (s.type === 'source') return paths;
    return original(...args);
  });
}

/** `count` paths spread over nested folders of depth 5 below `src`. */
function nestedPaths(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    join(src, `a${i % 7}`, `b${i % 5}`, 'c', 'd', `f${i}.txt`),
  );
}

describe('filter step compiles its patterns once (review 2026-11-12 #1)', () => {
  it('builds O(patterns) matchers for 1 000 nested files, not one per file and folder', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    stubSource(executor, nestedPaths(1000));

    const result = await executor.execute(
      makeWorkflow([
        step('source-1', 'source', { path: src }),
        step('filter-1', 'filter', {
          exclude: 'node_modules, .git, *.tmp',
          includeHidden: true,
        }),
      ]),
      'run-filter-count',
    );

    expect(result.success).toBe(true);
    expect(result.stepResults.find((r) => r.stepId === 'filter-1')?.outputPaths).toHaveLength(1000);
    // Three patterns: three compilations (a little slack for the include
    // side, which is empty here).
    expect(counters.constructions).toBeLessThanOrEqual(6);
  });

  it('keeps the ancestor rule: a folder pattern still removes everything below it', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    const inside = join(src, 'node_modules', 'lib', 'x.js');
    const outside = join(src, 'app', 'x.js');
    stubSource(executor, [inside, outside]);

    const result = await executor.execute(
      makeWorkflow([
        step('source-1', 'source', { path: src }),
        step('filter-1', 'filter', { exclude: 'NODE_MODULES', includeHidden: true }),
      ]),
      'run-filter-ancestor',
    );

    expect(result.stepResults.find((r) => r.stepId === 'filter-1')?.outputPaths).toEqual([outside]);
  });

  it('hands the event loop back while it filters a large list', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    stubSource(executor, nestedPaths(5000));
    let ticks = 0;
    let running = true;
    const tick = (): void => {
      ticks++;
      if (running) setImmediate(tick);
    };
    let ticksAtStart = -1;
    let ticksAtEnd = -1;
    executor.on('step:log', (e: StepLogEvent) => {
      if (e.stepId !== 'filter-1') return;
      if (e.message.startsWith('Filtering ')) ticksAtStart = ticks;
      if (e.message.startsWith('Filter result')) ticksAtEnd = ticks;
    });
    setImmediate(tick);

    try {
      await executor.execute(
        makeWorkflow([
          step('source-1', 'source', { path: src }),
          step('filter-1', 'filter', { exclude: '*.tmp', includeHidden: true }),
        ]),
        'run-filter-yield',
      );
    } finally {
      running = false;
    }

    expect(ticksAtStart).toBeGreaterThanOrEqual(0);
    expect(ticksAtEnd).toBeGreaterThan(ticksAtStart);
  });

  it('stops at the next batch when the run is cancelled mid-filter', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    stubSource(executor, nestedPaths(5000));
    const controller = new AbortController();
    const logs: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => {
      if (e.stepId !== 'filter-1') return;
      logs.push(e.message);
      if (e.message.startsWith('Filtering ')) controller.abort();
    });

    const result = await executor.execute(
      makeWorkflow([
        step('source-1', 'source', { path: src }),
        step('filter-1', 'filter', { exclude: '*.tmp', includeHidden: true }),
      ]),
      'run-filter-abort',
      controller.signal,
    );

    const filter = result.stepResults.find((r) => r.stepId === 'filter-1');
    expect(filter?.success).toBe(false);
    expect(logs.some((m) => m.startsWith('Filter result'))).toBe(false);
  });
});

describe('source walk reads several folders at once (review 2026-11-12 #30)', () => {
  async function makeTree(folders: number): Promise<void> {
    for (let i = 0; i < folders; i++) {
      const dir = join(src, `d${String(i).padStart(2, '0')}`, 'inner');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `f${i}.txt`), `file ${i}`);
    }
    await writeFile(join(src, 'top.txt'), 'top');
  }

  it('keeps several readdir calls in flight, bounded, and returns a sorted list', async () => {
    await makeTree(30);
    const realReaddir = fsp.readdir.bind(fsp);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(fsp, 'readdir').mockImplementation((async (...args: unknown[]) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await (realReaddir as (...a: unknown[]) => Promise<Dirent[]>)(...args);
      } finally {
        inFlight--;
      }
    }) as unknown as typeof fsp.readdir);

    const executor = new WorkflowExecutor([tempDir]);
    const result = await executor.execute(
      makeWorkflow([step('source-1', 'source', { path: src })]),
      'run-walk-concurrent',
    );

    const out = result.stepResults.find((r) => r.stepId === 'source-1')?.outputPaths ?? [];
    expect(out).toHaveLength(31);
    expect(out).toEqual([...out].sort());
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(16);
  });

  it('stops listing once the run is cancelled during the walk', async () => {
    await makeTree(30);
    const realReaddir = fsp.readdir.bind(fsp);
    const controller = new AbortController();
    let calls = 0;
    let callsAtAbort = -1;
    vi.spyOn(fsp, 'readdir').mockImplementation((async (...args: unknown[]) => {
      calls++;
      // The root listability probe is call 1, the walk's root call 2.
      if (calls === 3) {
        controller.abort();
        callsAtAbort = calls;
      }
      await new Promise((r) => setTimeout(r, 5));
      return (realReaddir as (...a: unknown[]) => Promise<Dirent[]>)(...args);
    }) as unknown as typeof fsp.readdir);

    const executor = new WorkflowExecutor([tempDir]);
    const result = await executor.execute(
      makeWorkflow([step('source-1', 'source', { path: src })]),
      'run-walk-abort',
      controller.signal,
    );

    expect(result.success).toBe(false);
    expect(callsAtAbort).toBe(3);
    // Calls already dispatched together with call 3 may finish; nothing new
    // is started after the abort was seen.
    expect(calls).toBeLessThan(20);
  });
});

describe('size filter honours Stop (review 2026-11-12 #30)', () => {
  it('rejects with the cancel after a few stats instead of measuring every file', async () => {
    const files: string[] = [];
    for (let i = 0; i < 200; i++) {
      const p = join(src, `f${String(i).padStart(3, '0')}.txt`);
      await writeFile(p, 'x'.repeat(i));
      files.push(p);
    }
    const controller = new AbortController();
    const realStat = fsp.stat.bind(fsp);
    let calls = 0;
    const executor = new WorkflowExecutor([tempDir]);
    stubSource(executor, files);
    vi.spyOn(fsp, 'stat').mockImplementation((async (...args: unknown[]) => {
      calls++;
      if (calls === 5) controller.abort();
      return (realStat as (...a: unknown[]) => Promise<unknown>)(...args);
    }) as unknown as typeof fsp.stat);

    const result = await executor.execute(
      makeWorkflow([
        step('source-1', 'source', { path: src }),
        step('filter-1', 'filter', { maxSize: 100, includeHidden: true }),
      ]),
      'run-size-abort',
      controller.signal,
    );

    expect(result.stepResults.find((r) => r.stepId === 'filter-1')?.success).toBe(false);
    expect(calls).toBeLessThan(60);
  });

  it('keeps the input order and the #66 semantics', async () => {
    const files: string[] = [];
    for (let i = 0; i < 40; i++) {
      const p = join(src, `f${String(i).padStart(2, '0')}.txt`);
      await writeFile(p, 'x'.repeat(i));
      files.push(p);
    }
    const gone = join(src, 'gone.txt');
    const reversed = [...files].reverse();
    const executor = new WorkflowExecutor([tempDir]);
    stubSource(executor, [...reversed.slice(0, 20), gone, ...reversed.slice(20)]);

    const result = await executor.execute(
      makeWorkflow([
        step('source-1', 'source', { path: src }),
        step('filter-1', 'filter', { minSize: 10, includeHidden: true }),
      ]),
      'run-size-order',
    );

    const out = (result.stepResults.find((r) => r.stepId === 'filter-1')?.outputPaths ?? []).map(
      (p) => relative(src, p).split(sep).join('/'),
    );
    expect(out).toEqual(
      reversed.filter((_, i) => 39 - i >= 10).map((p) => relative(src, p).split(sep).join('/')),
    );
  });
});

// A workflow copy stages every file as `<name>.svtmp-<uuid>`. A crash leaves
// that temp in the destination; a later Sicherung over that folder must not
// archive it as a real file (the scanner skips it too).
describe('source walk skips the engine staging files', () => {
  it('lists a real file, not the staging temp beside it', async () => {
    await writeFile(join(src, 'befund.pdf'), 'real');
    await writeFile(join(src, 'scan.pdf.svtmp-0f8e2c1a-1b2c-4d3e-8f90-123456789abc'), 'torn');
    const executor = new WorkflowExecutor([tempDir]);
    const result = await executor.execute(
      makeWorkflow([step('source-1', 'source', { path: src })]),
      'run-skip-temp',
    );
    expect(result.success).toBe(true);
    expect(
      result.stepResults
        .find((r) => r.stepId === 'source-1')
        ?.outputPaths?.map((p) => relative(src, p)),
    ).toEqual(['befund.pdf']);
  });

  // Review 2026-11-12 #115: a folder check that could not remove its probe
  // file leaves it behind; a Sicherung must not pack it.
  it('lists a dot file, not a leftover folder-check probe file', async () => {
    await writeFile(join(src, '.hidden'), 'h');
    await writeFile(join(src, '.syncvault-access-probe-0f8e2c1a-1b2c-4d3e-8f90-123456789abc'), '');
    const executor = new WorkflowExecutor([tempDir]);
    const result = await executor.execute(
      makeWorkflow([step('source-1', 'source', { path: src })]),
      'run-skip-probe',
    );
    expect(result.success).toBe(true);
    expect(
      result.stepResults
        .find((r) => r.stepId === 'source-1')
        ?.outputPaths?.map((p) => relative(src, p)),
    ).toEqual(['.hidden']);
  });
});

describe('filter step leaves out dot FOLDERS too (review 2026-11-12 (3) #10)', () => {
  it('with includeHidden off, drops files inside .ssh and .git as well as .env', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    const keep = join(src, 'docs', 'a.txt');
    const env = join(src, '.env');
    const key = join(src, '.ssh', 'id_rsa');
    const gitConfig = join(src, 'repo', '.git', 'config');
    stubSource(executor, [keep, env, key, gitConfig]);

    const result = await executor.execute(
      makeWorkflow([
        step('source-1', 'source', { path: src }),
        step('filter-1', 'filter', { includeHidden: false }),
      ]),
      'run-filter-dot-folders',
    );

    expect(result.stepResults.find((r) => r.stepId === 'filter-1')?.outputPaths).toEqual([keep]);
  });

  it('a source folder whose own name starts with a dot is not itself a reason to drop', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    const dotRoot = join(tempDir, '.config');
    await mkdir(dotRoot, { recursive: true });
    const keep = join(dotRoot, 'app', 'settings.json');
    stubSource(executor, [keep]);

    const result = await executor.execute(
      makeWorkflow([
        step('source-1', 'source', { path: dotRoot }),
        step('filter-1', 'filter', { includeHidden: false }),
      ]),
      'run-filter-dot-root',
    );

    expect(result.stepResults.find((r) => r.stepId === 'filter-1')?.outputPaths).toEqual([keep]);
  });
});
