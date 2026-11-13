// packages/core/src/workflow/workflow-executor.unreachable.spec.ts
// ---------------------------------------------------------------------------
// WorkflowExecutor — a drive that does not answer (review 2026-11-12 #0)
// ---------------------------------------------------------------------------
// `resolveSafePath` is synchronous. Against a mapped network drive that is
// asleep it blocks the thread it runs on — in the desktop app the Electron
// main thread, i.e. the whole window. The executor asks every volume a run
// needs on the thread pool first and never hands a path on a silent volume
// to the synchronous policy call.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import { mkdtemp, rm, mkdir, writeFile, readdir } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowExecutor } from './workflow-executor.js';
import { createDatabase } from '../db/database.js';
import { BackupArtifactRepository } from '../db/repositories/backup-artifact-repository.js';
import { ROOT_UNREACHABLE_CODE } from '../models/root-reachability.js';
import type { RootProber } from '../models/root-reachability.js';
import type { StepLogEvent, Workflow, WorkflowStep } from './workflow-types.js';

function makeWorkflow(steps: WorkflowStep[], edges: Workflow['edges'] = []): Workflow {
  return {
    id: 'wf1',
    name: 'Unreachable',
    description: '',
    steps,
    edges,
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
): WorkflowStep {
  return { id, type, config, retryCount: 2, retryDelayMs: 0 };
}

let tempDir: string;
let src: string;
let dest: string;
/** Stands in for a mapped drive that is asleep: the prober reports it dead. */
let offline: string;

/** A prober for which everything below `offline` is on a silent volume. */
function proberWithOfflineVolume(): { probe: RootProber; asked: string[]; optional: string[] } {
  const asked: string[] = [];
  const optional: string[] = [];
  const isReachable = (p: string): boolean => p !== offline && !p.startsWith(offline + sep);
  const probe: RootProber = async (paths, request) => {
    asked.push(...paths, ...(request?.optional ?? []));
    optional.push(...(request?.optional ?? []));
    const all = [...paths, ...(request?.optional ?? [])];
    return {
      unreachable: all.some((p) => !isReachable(p)) ? [offline] : [],
      isReachable,
    };
  };
  return { probe, asked, optional };
}

function realpathCallsBelowOffline(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map((c) => String(c[0]))
    .filter((p) => p === offline || p.startsWith(offline + sep));
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wf-unreachable-'));
  src = join(tempDir, 'src');
  dest = join(tempDir, 'dest');
  offline = join(tempDir, 'offline-drive');
  await mkdir(src, { recursive: true });
  await mkdir(dest);
  await mkdir(offline);
  await writeFile(join(src, 'a.txt'), 'Praxisdaten A');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

describe('WorkflowExecutor — a drive that does not answer (review 2026-11-12 #0)', () => {
  it('fails the step with a code and never resolves a path on that drive synchronously', async () => {
    const { probe, asked } = proberWithOfflineVolume();
    const executor = new WorkflowExecutor([tempDir], undefined, { probeRoots: probe });
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const realpath = vi.spyOn(fs.realpathSync, 'native');

    const result = await executor.execute(
      makeWorkflow(
        [
          step('source-1', 'source', { path: join(offline, 'praxisdaten') }),
          step('dest-1', 'destination', { path: dest }),
        ],
        [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'on-success' }],
      ),
      'run-1',
    );

    expect(asked).toContain(join(offline, 'praxisdaten'));
    expect(realpathCallsBelowOffline(realpath)).toEqual([]);
    expect(result.success).toBe(false);
    const failed = result.stepResults.find((r) => r.stepId === 'source-1');
    expect(failed?.success).toBe(false);
    expect(failed?.error).toContain(ROOT_UNREACHABLE_CODE);
    // The code reaches the live log, so the UI can explain it — once per
    // attempt: review 2026-11-12 #85 asks the drive again before each one
    // (retryCount 2 → 3 attempts), and it stayed silent every time.
    expect(logs.filter((l) => l.code === ROOT_UNREACHABLE_CODE)).toHaveLength(3);
    expect(await readdir(dest)).toEqual([]);
  });

  // Review: the retention step dereferences the RECORDED destDir of every
  // ledger row — values no step config names, so the probe never asked
  // their drive. A Sicherung moved off a sleeping NAS drive blocked once per
  // old row.
  it('retention never resolves a recorded folder on a silent drive synchronously', async () => {
    const { probe, asked } = proberWithOfflineVolume();
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    db.prepare(
      "INSERT INTO workflows (id, name, steps_json, edges_json, triggers_json, enabled, created_at, updated_at) VALUES ('wf1','x','[]','[]','[]',1,1,1)",
    ).run();
    db.prepare(
      "INSERT INTO runs (id, workflow_id, status, started_at) VALUES ('r0','wf1','success',1)",
    ).run();
    ledger.insert({
      id: 'old',
      workflowId: 'wf1',
      runId: 'r0',
      path: join(offline, 'nas', 'sich_1'),
      kind: 'directory',
      namePrefix: 'sich_',
      destDir: join(offline, 'nas'),
      size: 1,
      createdAt: 1,
    });
    const executor = new WorkflowExecutor([tempDir], ledger, { probeRoots: probe });
    const realpath = vi.spyOn(fs.realpathSync, 'native');

    const result = await executor.execute(
      makeWorkflow([step('retention-1', 'retention', { destDir: dest, keepCount: 1 })]),
      'run-1',
    );

    expect(asked).toContain(join(offline, 'nas'));
    expect(realpathCallsBelowOffline(realpath)).toEqual([]);
    expect(result.success).toBe(true);
    expect(ledger.listByWorkflow('wf1')).toHaveLength(1);
    db.close();
  });

  it('ends at once when the run is cancelled while a drive is being asked', async () => {
    const executor = new WorkflowExecutor([tempDir], undefined, {
      probeRoots: () => new Promise(() => undefined),
    });
    const controller = new AbortController();
    const running = executor.execute(
      makeWorkflow(
        [step('source-1', 'source', { path: src }), step('dest-1', 'destination', { path: dest })],
        [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'on-success' }],
      ),
      'run-1',
      controller.signal,
    );
    controller.abort();

    const result = await running;
    expect(result.success).toBe(false);
    expect(await readdir(dest)).toEqual([]);
  });

  it('runs on reachable folders although another allowed folder is on a silent drive', async () => {
    // The allowlist is canonicalised entry by entry until one matches: an
    // offline root listed BEFORE the matching one froze unrelated runs.
    const { probe } = proberWithOfflineVolume();
    const executor = new WorkflowExecutor([offline, tempDir], undefined, { probeRoots: probe });
    const realpath = vi.spyOn(fs.realpathSync, 'native');

    const result = await executor.execute(
      makeWorkflow(
        [step('source-1', 'source', { path: src }), step('dest-1', 'destination', { path: dest })],
        [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'on-success' }],
      ),
      'run-1',
    );

    expect(result.success).toBe(true);
    expect(await readdir(dest)).toEqual(['a.txt']);
    expect(realpathCallsBelowOffline(realpath)).toEqual([]);
  });

  it('does not let a silent allowed folder widen the allowlist', async () => {
    // Filtering only ever narrows: with the one allowed root gone, nothing
    // is allowed — the run must not fall back to "no allowlist".
    const { probe } = proberWithOfflineVolume();
    const executor = new WorkflowExecutor([offline], undefined, { probeRoots: probe });

    const result = await executor.execute(
      makeWorkflow([step('source-1', 'source', { path: src })]),
      'run-1',
    );

    expect(result.success).toBe(false);
    expect(result.stepResults[0]?.error).toMatch(/not within any allowed root/);
  });

  it('keeps the retention step from failing the run over a silent destination', async () => {
    const { probe } = proberWithOfflineVolume();
    const db = createDatabase(':memory:');
    const executor = new WorkflowExecutor([tempDir], new BackupArtifactRepository(db), {
      probeRoots: probe,
    });
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const realpath = vi.spyOn(fs.realpathSync, 'native');

    const result = await executor.execute(
      makeWorkflow([step('retention-1', 'retention', { destDir: offline, keepCount: 1 })]),
      'run-1',
    );
    db.close();

    expect(result.success).toBe(true);
    expect(logs.some((l) => l.level === 'warn' && l.message.includes(ROOT_UNREACHABLE_CODE))).toBe(
      true,
    );
    expect(realpathCallsBelowOffline(realpath)).toEqual([]);
  });

  it('asks about every folder of the workflow and the allowed folders before the first step', async () => {
    const { probe, asked } = proberWithOfflineVolume();
    const executor = new WorkflowExecutor([tempDir], undefined, { probeRoots: probe });
    const backupDir = join(tempDir, 'sicherung');

    await executor.execute(
      makeWorkflow(
        [
          step('source-1', 'source', { path: src }),
          step('copy-1', 'copy', { destPath: dest }),
          step('backup-1', 'backup', { destDir: backupDir, nameTemplate: 'x', packed: false }),
        ],
        [{ id: 'e1', from: 'source-1', to: 'copy-1', condition: 'on-success' }],
      ),
      'run-1',
    );

    expect(asked).toEqual(expect.arrayContaining([tempDir, src, dest, backupDir]));
  });

  // Review 2026-11-12 #87: an allowed folder on a dead NAS that no step uses
  // held every Sicherung for the full probe timeout.
  // A recorded folder of an earlier run (an old USB drive replaced since)
  // that no step names: required, it held every run for the full 30 s
  // deadline; retention only skips it anyway.
  it('asks about recorded destination folders no step names as optional', async () => {
    const asks: { paths: readonly string[]; optional: readonly string[] }[] = [];
    const { probe } = proberWithOfflineVolume();
    const recording: RootProber = (paths, request) => {
      asks.push({ paths, optional: request?.optional ?? [] });
      return probe(paths, request);
    };
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    db.prepare(
      "INSERT INTO workflows (id, name, steps_json, edges_json, triggers_json, enabled, created_at, updated_at) VALUES ('wf1','x','[]','[]','[]',1,1,1)",
    ).run();
    db.prepare(
      "INSERT INTO runs (id, workflow_id, status, started_at) VALUES ('r0','wf1','success',1)",
    ).run();
    ledger.insert({
      id: 'old',
      workflowId: 'wf1',
      runId: 'r0',
      path: join(offline, 'usb', 'sich_1'),
      kind: 'directory',
      namePrefix: 'sich_',
      destDir: join(offline, 'usb'),
      size: 1,
      createdAt: 1,
    });
    const executor = new WorkflowExecutor([tempDir], ledger, { probeRoots: recording });

    await executor.execute(
      makeWorkflow([step('retention-1', 'retention', { destDir: dest, keepCount: 1 })]),
      'run-1',
    );

    expect(asks[0]?.paths).toContain(dest);
    expect(asks[0]?.paths).not.toContain(join(offline, 'usb'));
    expect(asks[0]?.optional).toContain(join(offline, 'usb'));
    db.close();
  });

  it('asks about the allowed folders as optional, the workflow folders as required', async () => {
    const { probe, optional } = proberWithOfflineVolume();
    const asks: { paths: readonly string[]; optional: readonly string[] }[] = [];
    const recording: RootProber = (paths, request) => {
      asks.push({ paths, optional: request?.optional ?? [] });
      return probe(paths, request);
    };
    const executor = new WorkflowExecutor([offline, tempDir], undefined, {
      probeRoots: recording,
    });

    const result = await executor.execute(
      makeWorkflow(
        [step('source-1', 'source', { path: src }), step('dest-1', 'destination', { path: dest })],
        [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'on-success' }],
      ),
      'run-1',
    );

    expect(result.success).toBe(true);
    expect(await readdir(dest)).toEqual(['a.txt']);
    expect(asks[0]?.paths).toEqual(expect.arrayContaining([src, dest]));
    expect(asks[0]?.paths).not.toContain(offline);
    expect(optional).toEqual(expect.arrayContaining([offline, tempDir]));
  });

  it('stops before the first step when the run is cancelled while a drive is asked', async () => {
    const controller = new AbortController();
    const probe: RootProber = async () => {
      controller.abort();
      return { unreachable: [], isReachable: () => true };
    };
    const executor = new WorkflowExecutor([tempDir], undefined, { probeRoots: probe });

    const result = await executor.execute(
      makeWorkflow(
        [step('source-1', 'source', { path: src }), step('dest-1', 'destination', { path: dest })],
        [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'on-success' }],
      ),
      'run-1',
      controller.signal,
    );

    expect(result.success).toBe(false);
    expect(await readdir(dest)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #85: a NAS that wakes after the probe. The verdict used to
// hold for the whole run and 'root-unreachable' was never retried, so a drive
// that answered ten seconds late still failed every later step.
// ---------------------------------------------------------------------------

/** Dead for the first `deadCalls` calls, answering afterwards. */
function proberWakingAfter(deadCalls: number): { probe: RootProber; calls: () => number } {
  let n = 0;
  const below = (p: string): boolean => p === offline || p.startsWith(offline + sep);
  const probe: RootProber = async (paths) => {
    n++;
    const dead = n <= deadCalls;
    return {
      unreachable: dead && paths.some(below) ? [offline] : [],
      isReachable: (p) => !dead || !below(p),
    };
  };
  return { probe, calls: () => n };
}

function srcToOffline(retryCount: number): Workflow {
  return makeWorkflow(
    [
      { ...step('source-1', 'source', { path: src }), retryCount: 0 },
      { ...step('dest-1', 'destination', { path: join(offline, 'nas') }), retryCount },
    ],
    [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'on-success' }],
  );
}

describe('WorkflowExecutor — a drive that wakes up later (review 2026-11-12 #85)', () => {
  it('asks the drive again before the step and writes there once it answers', async () => {
    const { probe } = proberWakingAfter(1);
    const executor = new WorkflowExecutor([tempDir], undefined, { probeRoots: probe });

    const result = await executor.execute(srcToOffline(0), 'run-wake');

    expect(result.success).toBe(true);
    expect(await readdir(join(offline, 'nas'))).toEqual(['a.txt']);
  });

  it('retries a step whose drive is still asleep, and succeeds once it answers', async () => {
    const { probe } = proberWakingAfter(2);
    const executor = new WorkflowExecutor([tempDir], undefined, { probeRoots: probe });
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));

    const result = await executor.execute(srcToOffline(1), 'run-wake-retry');

    expect(result.success).toBe(true);
    expect(logs.filter((l) => l.code === ROOT_UNREACHABLE_CODE)).toHaveLength(1);
    expect(await readdir(join(offline, 'nas'))).toEqual(['a.txt']);
  });

  it('an allowed folder on the drive that woke up is allowed again', async () => {
    const { probe } = proberWakingAfter(1);
    const executor = new WorkflowExecutor([src, offline], undefined, { probeRoots: probe });

    const result = await executor.execute(srcToOffline(0), 'run-wake-allowlist');

    expect(result.success).toBe(true);
    expect(await readdir(join(offline, 'nas'))).toEqual(['a.txt']);
  });

  it('a drive that never answers still fails loudly, without a synchronous resolve', async () => {
    const { probe } = proberWithOfflineVolume();
    const executor = new WorkflowExecutor([tempDir], undefined, { probeRoots: probe });
    const realpath = vi.spyOn(fs.realpathSync, 'native');

    const result = await executor.execute(srcToOffline(1), 'run-never');

    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'dest-1')?.error).toContain(
      ROOT_UNREACHABLE_CODE,
    );
    expect(realpathCallsBelowOffline(realpath)).toEqual([]);
  });

  it('a cancel while the drive is asked again ends the step at once', async () => {
    let n = 0;
    const controller = new AbortController();
    const below = (p: string): boolean => p === offline || p.startsWith(offline + sep);
    const probe: RootProber = (paths) => {
      n++;
      if (n === 1) {
        return Promise.resolve({
          unreachable: paths.some(below) ? [offline] : [],
          isReachable: (p: string) => !below(p),
        });
      }
      setTimeout(() => controller.abort(), 5);
      return new Promise(() => undefined);
    };
    const executor = new WorkflowExecutor([tempDir], undefined, { probeRoots: probe });

    const result = await executor.execute(srcToOffline(3), 'run-cancel-reprobe', controller.signal);

    expect(result.success).toBe(false);
    expect(n).toBe(2);
  });
});
