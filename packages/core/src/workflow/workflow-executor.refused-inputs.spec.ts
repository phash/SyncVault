// ---------------------------------------------------------------------------
// WorkflowExecutor — one refused input never fails the whole step
// (review 2026-11-12 #7)
// ---------------------------------------------------------------------------
// A Sicherung of a whole profile lists the app's own data folder (and `.ssh`
// if there is one). Both are on the always-denied list, and the first such
// file used to throw out of the input validation: the step was retried three
// times and the run failed with no backup, every night. Now a refused input is
// left out — the app's own data quietly (by design), anything else as a
// Warning with the path named — and only a step with NOTHING left fails.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { WorkflowExecutor, partitionPathsYielding } from './workflow-executor.js';
import {
  PathNotAllowedError,
  PathTraversalError,
  isOwnAppDataPath,
} from '../models/file-path-policy.js';
import type { Workflow, WorkflowStep, StepLogEvent, StepCompletedEvent } from './workflow-types.js';
import type { WorkflowProgressEvent } from './workflow-executor.js';

function step(
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
  retryCount = 0,
): WorkflowStep {
  return { id, type, config, retryCount, retryDelayMs: 0 };
}

function pipeline(next: WorkflowStep): Workflow {
  return {
    id: 'wf-refused',
    name: 'Refused inputs',
    description: '',
    steps: [step('source-1', 'source', { path: src }), next],
    edges: [{ id: 'e1', from: 'source-1', to: next.id, condition: 'always' }],
    triggers: [],
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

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

let tempDir: string;
let src: string;
let dest: string;
const savedDataDir = process.env['SYNCVAULT_DATA_DIR'];

beforeEach(async () => {
  tempDir = await mkdtemp(join(os.tmpdir(), 'syncvault-wf-refused-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  await mkdir(src, { recursive: true });
  await mkdir(dest, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedDataDir === undefined) delete process.env['SYNCVAULT_DATA_DIR'];
  else process.env['SYNCVAULT_DATA_DIR'] = savedDataDir;
  await rm(tempDir, { recursive: true, force: true });
});

async function threeFilesPlus(denied: string): Promise<void> {
  await writeFile(join(src, 'a.txt'), 'a');
  await mkdir(join(src, 'docs'));
  await writeFile(join(src, 'docs', 'b.txt'), 'b');
  await writeFile(join(src, 'c.txt'), 'c');
  await mkdir(join(src, denied), { recursive: true });
  await writeFile(join(src, denied, 'secret.db'), 'live database');
}

function watch(executor: WorkflowExecutor): {
  logs: StepLogEvent[];
  retries: WorkflowProgressEvent[];
  completed: StepCompletedEvent[];
} {
  const logs: StepLogEvent[] = [];
  const retries: WorkflowProgressEvent[] = [];
  const completed: StepCompletedEvent[] = [];
  executor.on('step:log', (e: StepLogEvent) => logs.push(e));
  executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));
  executor.onProgress((e) => {
    if (e.status === 'retrying') retries.push(e);
  });
  return { logs, retries, completed };
}

describe("the app's own data folder inside a source (review 2026-11-12 #7)", () => {
  it('a Sicherung leaves it out, backs up the rest and stays green', async () => {
    process.env['SYNCVAULT_DATA_DIR'] = join(src, 'appdata');
    await threeFilesPlus('appdata');
    const executor = new WorkflowExecutor();
    const seen = watch(executor);

    const result = await executor.execute(
      pipeline(
        step(
          'backup-1',
          'backup',
          { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          3,
        ),
      ),
      'run-own-data',
    );

    expect(result.success).toBe(true);
    expect(seen.retries).toEqual([]);
    const artifact = readdirSync(dest).find((e) => e.startsWith('sich_'));
    expect(artifact).toBeDefined();
    const files = treeOf(join(dest, artifact as string));
    expect(files.some((f) => f.endsWith('a.txt'))).toBe(true);
    expect(files.some((f) => f.endsWith('b.txt'))).toBe(true);
    expect(files.some((f) => f.endsWith('c.txt'))).toBe(true);
    expect(files.some((f) => f.endsWith('secret.db'))).toBe(false);
    const said = seen.logs.filter((l) => l.stepId === 'backup-1' && l.message.includes('appdata'));
    expect(said).toHaveLength(1);
    expect(said[0]?.level).toBe('info');
  });

  it('a move moves the rest and leaves the refused file in the source', async () => {
    process.env['SYNCVAULT_DATA_DIR'] = join(src, 'appdata');
    await threeFilesPlus('appdata');
    const executor = new WorkflowExecutor();

    const result = await executor.execute(
      pipeline(step('move-1', 'move', { destPath: dest })),
      'run-own-data-move',
    );

    expect(result.success).toBe(true);
    expect(treeOf(dest)).toEqual(['a.txt', 'c.txt', 'docs/b.txt']);
    expect(existsSync(join(src, 'a.txt'))).toBe(false);
    expect(await readFile(join(src, 'appdata', 'secret.db'), 'utf8')).toBe('live database');
  });
});

describe('a protected folder that is not the app’s own (review 2026-11-12 #7)', () => {
  it('a copy copies the rest and ends as a Warning naming the refused file', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue(src);
    await threeFilesPlus('.ssh');
    const executor = new WorkflowExecutor();
    const seen = watch(executor);

    const result = await executor.execute(
      pipeline(step('copy-1', 'copy', { destPath: dest }, 3)),
      'run-ssh-copy',
    );

    expect(result.success).toBe(true);
    expect(result.partial).toBe(true);
    expect(seen.retries).toEqual([]);
    expect(treeOf(dest)).toEqual(['a.txt', 'c.txt', 'docs/b.txt']);
    const warn = seen.logs.find((l) => l.stepId === 'copy-1' && l.level === 'warn');
    expect(warn?.message).toContain(path.join(src, '.ssh', 'secret.db'));
    expect(result.stepResults.find((r) => r.stepId === 'copy-1')?.partial).toBe(true);
  });
});

describe('every input refused (review 2026-11-12 #7)', () => {
  it('fails the step with PATH_NOT_ALLOWED, once, without retries', async () => {
    process.env['SYNCVAULT_DATA_DIR'] = join(src, 'appdata');
    await mkdir(join(src, 'appdata'));
    await writeFile(join(src, 'appdata', 'secret.db'), 'live database');
    const executor = new WorkflowExecutor();
    const seen = watch(executor);

    const result = await executor.execute(
      pipeline(step('copy-1', 'copy', { destPath: dest }, 3)),
      'run-all-refused',
    );

    expect(result.success).toBe(false);
    expect(seen.retries).toEqual([]);
    const done = seen.completed.find((e) => e.stepId === 'copy-1');
    expect(done?.status).toBe('error');
    expect(done?.code).toBe('PATH_NOT_ALLOWED');
    expect(readdirSync(dest)).toEqual([]);
  });
});

describe('partitionPathsYielding (review 2026-11-12 #7)', () => {
  it('splits policy refusals off and keeps the order of the rest', async () => {
    const out = await partitionPathsYielding(['/a', '/b.', '/c', '/d'], (p) => {
      if (p === '/b.') throw new PathTraversalError('trailing dot');
      if (p === '/d') throw new PathNotAllowedError('Path is in a protected system location');
      return p.toUpperCase();
    });
    expect(out.ok).toEqual(['/A', '/C']);
    expect(out.refused.map((r) => [r.path, r.code])).toEqual([
      ['/b.', 'PATH_TRAVERSAL'],
      ['/d', 'PATH_NOT_ALLOWED'],
    ]);
  });

  it('still throws anything that is not a policy refusal', async () => {
    await expect(
      partitionPathsYielding(['/a'], () => {
        throw new TypeError('boom');
      }),
    ).rejects.toBeInstanceOf(TypeError);
  });

  it('hands the event loop back every batch', async () => {
    let ticks = 0;
    let running = true;
    const tick = (): void => {
      ticks++;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);
    const seenTicks: number[] = [];
    await partitionPathsYielding(
      Array.from({ length: 10 }, (_, i) => `/f${i}`),
      (p) => {
        seenTicks.push(ticks);
        return p;
      },
      3,
    );
    running = false;
    expect(seenTicks[9]).toBeGreaterThan(seenTicks[0] ?? 0);
  });
});

describe('isOwnAppDataPath (review 2026-11-12 #7)', () => {
  const winHost = {
    platform: 'win32' as const,
    env: {
      APPDATA: 'C:\\Users\\Mueller\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Mueller\\AppData\\Local',
      PUBLIC: 'C:\\Users\\Public',
      SystemDrive: 'C:',
    },
    homedir: (): string => 'C:\\Users\\Mueller',
    realpath: (p: string): string => p,
    isSymbolicLink: (): boolean => false,
  };

  it("names the app's own data and updater folders under any profile", () => {
    expect(
      isOwnAppDataPath('C:\\Users\\Mueller\\AppData\\Roaming\\SyncVault\\db.sqlite', winHost),
    ).toBe(true);
    expect(
      isOwnAppDataPath('C:\\Users\\Anna\\AppData\\Roaming\\syncvault\\logs\\a.log', winHost),
    ).toBe(true);
    expect(
      isOwnAppDataPath('C:\\Users\\Anna\\AppData\\Local\\syncvault-updater\\x.exe', winHost),
    ).toBe(true);
  });

  it('does not name other protected folders', () => {
    expect(isOwnAppDataPath('C:\\Users\\Mueller\\.ssh\\id_ed25519', winHost)).toBe(false);
    expect(
      isOwnAppDataPath('C:\\Users\\Mueller\\AppData\\Roaming\\Microsoft\\Protect\\x', winHost),
    ).toBe(false);
    expect(isOwnAppDataPath('C:\\Users\\Mueller\\Documents\\SyncVault\\x.txt', winHost)).toBe(
      false,
    );
  });
});
