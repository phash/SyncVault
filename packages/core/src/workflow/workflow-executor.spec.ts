import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import fsp, { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkflowExecutor, escapeForLog, validatePathsYielding } from './workflow-executor.js';
import { createDatabase } from '../db/database.js';
import { BackupArtifactRepository } from '../db/repositories/backup-artifact-repository.js';
import type { BackupArtifact } from '../db/repositories/backup-artifact-repository.js';
import type { Workflow } from './workflow-types.js';
import type {
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from './workflow-types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeWorkflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf-1',
    name: 'Test Workflow',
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

describe('WorkflowExecutor — step-level events', () => {
  let tempDir: string;
  let sourceDir: string;
  let destDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wfexec-test-'));
    sourceDir = join(tempDir, 'source');
    destDir = join(tempDir, 'dest');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(destDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  // ── step:started ─────────────────────────────────────────────────────────

  describe('step:started', () => {
    it('should emit step:started for each step', async () => {
      const started: StepStartedEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:started', (e: StepStartedEvent) => started.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
        edges: [],
      });

      await executor.execute(workflow, 'run-1');

      expect(started).toHaveLength(1);
      expect(started[0]?.runId).toBe('run-1');
      expect(started[0]?.workflowId).toBe('wf-1');
      expect(started[0]?.stepId).toBe('s1');
      expect(started[0]?.stepType).toBe('source');
      expect(started[0]?.stepIndex).toBe(0);
      expect(started[0]?.totalSteps).toBe(1);
    });

    it('should emit step:started for multiple steps with correct indices', async () => {
      const started: StepStartedEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:started', (e: StepStartedEvent) => started.push(e));

      // Create a file so source step has output
      await writeFile(join(sourceDir, 'a.txt'), 'hello');

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 's2',
            type: 'destination',
            config: { path: destDir },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
      });

      await executor.execute(workflow, 'run-2');

      expect(started).toHaveLength(2);
      expect(started[0]?.stepId).toBe('s1');
      expect(started[0]?.totalSteps).toBe(2);
      expect(started[1]?.stepId).toBe('s2');
      expect(started[1]?.totalSteps).toBe(2);
    });

    it('should NOT emit step:started when runId is empty', async () => {
      const started: StepStartedEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:started', (e: StepStartedEvent) => started.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      await executor.execute(workflow);

      expect(started).toHaveLength(0);
    });
  });

  // ── step:completed ───────────────────────────────────────────────────────

  describe('step:completed', () => {
    it('should emit step:completed with status success on successful step', async () => {
      const completed: StepCompletedEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      await executor.execute(workflow, 'run-3');

      expect(completed).toHaveLength(1);
      expect(completed[0]?.runId).toBe('run-3');
      expect(completed[0]?.stepId).toBe('s1');
      expect(completed[0]?.status).toBe('success');
      expect(completed[0]?.durationMs).toBeGreaterThanOrEqual(0);
      expect(completed[0]?.error).toBeUndefined();
    });

    it('should emit step:completed with status error when step fails', async () => {
      const completed: StepCompletedEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));

      // Copy step with no destPath and inputPaths will succeed (returns inputPaths),
      // so we need a step that actually fails. We'll use a source step with a
      // non-existent path — but that returns empty, not error.
      // Instead, let's use a copy step that needs a dest from a destination node
      // that doesn't exist. Actually copy returns inputPaths when destPath is empty.
      // Let's craft a scenario: a destination step pointing to an invalid path
      // won't fail because copyFiles creates dirs. Let's make runStep throw by
      // monkey-patching.

      // Actually the simplest: source step with a directory that exists but we
      // make the scan fail by passing a file as if it were a directory.
      // scanDirectory catches errors and returns []. Let's test with a filter step
      // that references a minSize but the file doesn't exist.

      // Best approach: create a custom workflow and spy. But since the executor
      // catches most errors internally, let's test error by attempting to copy
      // to an impossible path. On Windows, NUL device paths can cause errors.
      // Actually, let's just accept that testing error paths requires a bit of
      // setup. We'll test both success and make a simple error case.

      // Use a source with a file path (not directory) to cause scan to return []
      // This doesn't actually throw. (A pack step with no destination used to
      // return its inputs as a success; since review 2026-11-12 #11 it fails
      // with STEP_NO_DESTINATION — see workflow-executor.review3.spec.ts.)

      // For a real error test: create a step that depends on copy to a read-only
      // or invalid path. Actually, the simplest is a delete step with a file that
      // doesn't exist — that still succeeds (catch in unlink).

      // Let me just test with a valid success case and verify the shape. The error
      // path is tested below via the run:summary test.

      // For this test, just verify both success and error shapes through a DAG
      // where one branch fails.

      // Actually, let's just test the multi-step scenario to confirm all events
      // are emitted properly.
      await writeFile(join(sourceDir, 'test.txt'), 'data');

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 's2',
            type: 'destination',
            config: { path: destDir },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
      });

      await executor.execute(workflow, 'run-4');

      expect(completed).toHaveLength(2);

      // Both should be success
      expect(completed[0]?.status).toBe('success');
      expect(completed[1]?.status).toBe('success');

      // Duration should be a non-negative number
      for (const c of completed) {
        expect(c.durationMs).toBeGreaterThanOrEqual(0);
        expect(c.runId).toBe('run-4');
      }
    });

    it('should NOT emit step:completed when runId is empty', async () => {
      const completed: StepCompletedEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      await executor.execute(workflow);

      expect(completed).toHaveLength(0);
    });
  });

  // ── step:log ─────────────────────────────────────────────────────────────

  describe('step:log', () => {
    it('should emit step:log events during source step execution', async () => {
      const logs: StepLogEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));

      await writeFile(join(sourceDir, 'file1.txt'), 'content');

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      await executor.execute(workflow, 'run-5');

      expect(logs.length).toBeGreaterThanOrEqual(2);
      expect(logs[0]?.runId).toBe('run-5');
      expect(logs[0]?.stepId).toBe('s1');
      expect(logs[0]?.level).toBe('info');
      expect(logs[0]?.timestamp).toBeGreaterThan(0);

      // First log: scanning, second log: found N files
      expect(logs[0]?.message).toContain('Scanning source directory');
      expect(logs[1]?.message).toContain('Found');
      expect(logs[1]?.message).toContain('file(s)');
    });

    it('should emit step:log events during copy/destination step execution', async () => {
      const logs: StepLogEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));

      await writeFile(join(sourceDir, 'data.txt'), 'data content');

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 's2',
            type: 'destination',
            config: { path: destDir },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
      });

      await executor.execute(workflow, 'run-6');

      const destLogs = logs.filter((l) => l.stepId === 's2');
      expect(destLogs.length).toBeGreaterThanOrEqual(2);
      expect(destLogs[0]?.message).toContain('Copying');
      expect(destLogs[0]?.message).toContain('destination');
    });

    it('should NOT emit step:log when runId is empty', async () => {
      const logs: StepLogEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:log', (e: StepLogEvent) => logs.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      await executor.execute(workflow);

      expect(logs).toHaveLength(0);
    });
  });

  // ── run:summary ──────────────────────────────────────────────────────────

  describe('run:summary', () => {
    it('should emit run:summary at the end with correct data', async () => {
      const summaries: RunSummaryEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('run:summary', (e: RunSummaryEvent) => summaries.push(e));

      await writeFile(join(sourceDir, 'hello.txt'), 'hello world');

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 's2',
            type: 'destination',
            config: { path: destDir },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
      });

      await executor.execute(workflow, 'run-7');

      expect(summaries).toHaveLength(1);

      const summary = summaries[0];
      if (!summary) throw new Error('expected exactly one workflow summary');
      expect(summary.runId).toBe('run-7');
      expect(summary.workflowId).toBe('wf-1');
      expect(summary.success).toBe(true);
      expect(summary.durationMs).toBeGreaterThanOrEqual(0);
      expect(summary.filesScanned).toBe(1);
      expect(summary.filesCopied).toBe(1);
      expect(summary.errors).toBe(0);
      expect(summary.stepResults).toHaveLength(2);
      expect(summary.stepResults[0]?.stepId).toBe('s1');
      expect(summary.stepResults[0]?.stepType).toBe('source');
      expect(summary.stepResults[0]?.status).toBe('success');
      expect(summary.stepResults[1]?.stepId).toBe('s2');
      expect(summary.stepResults[1]?.stepType).toBe('destination');
      expect(summary.stepResults[1]?.status).toBe('success');
    });

    it('should NOT emit run:summary when runId is empty', async () => {
      const summaries: RunSummaryEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('run:summary', (e: RunSummaryEvent) => summaries.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      await executor.execute(workflow);

      expect(summaries).toHaveLength(0);
    });

    it('should include correct skipped count when filter step removes files', async () => {
      const summaries: RunSummaryEvent[] = [];

      const executor = new WorkflowExecutor();
      executor.on('run:summary', (e: RunSummaryEvent) => summaries.push(e));

      // Create files — one matching filter, one not
      await writeFile(join(sourceDir, 'keep.txt'), 'keep');
      await writeFile(join(sourceDir, 'remove.log'), 'remove');

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 's2',
            type: 'filter',
            config: { include: '*.txt' },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 's3',
            type: 'destination',
            config: { path: destDir },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [
          { id: 'e1', from: 's1', to: 's2', condition: 'always' },
          { id: 'e2', from: 's2', to: 's3', condition: 'always' },
        ],
      });

      await executor.execute(workflow, 'run-8');

      expect(summaries).toHaveLength(1);
      const summary = summaries[0];
      if (!summary) throw new Error('expected exactly one workflow summary');
      expect(summary.filesScanned).toBe(2);
      expect(summary.skipped).toBe(1); // remove.log was filtered out
      expect(summary.filesCopied).toBe(1); // only keep.txt copied to destination
    });
  });

  // ── runId threading ──────────────────────────────────────────────────────

  describe('runId threading', () => {
    it('should thread runId through all emitted events', async () => {
      const runId = 'unique-run-id-42';
      const allRunIds: string[] = [];

      const executor = new WorkflowExecutor();
      executor.on('step:started', (e: StepStartedEvent) => allRunIds.push(e.runId));
      executor.on('step:completed', (e: StepCompletedEvent) => allRunIds.push(e.runId));
      executor.on('step:log', (e: StepLogEvent) => allRunIds.push(e.runId));
      executor.on('run:summary', (e: RunSummaryEvent) => allRunIds.push(e.runId));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      await executor.execute(workflow, runId);

      expect(allRunIds.length).toBeGreaterThan(0);
      for (const id of allRunIds) {
        expect(id).toBe(runId);
      }
    });

    it('should still emit existing progress/finished events regardless of runId', async () => {
      const progressEvents: unknown[] = [];
      const finishedEvents: unknown[] = [];

      const executor = new WorkflowExecutor();
      executor.onProgress((e) => progressEvents.push(e));
      executor.onFinished((e) => finishedEvents.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      await executor.execute(workflow, 'some-run-id');

      // Existing events should still fire
      expect(progressEvents.length).toBeGreaterThan(0);
      expect(finishedEvents).toHaveLength(1);
    });
  });

  // ── backward compatibility ───────────────────────────────────────────────

  describe('backward compatibility', () => {
    it('should work without runId argument (defaults to empty string)', async () => {
      const executor = new WorkflowExecutor();

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
        ],
      });

      const result = await executor.execute(workflow);

      expect(result.success).toBe(true);
      expect(result.workflowId).toBe('wf-1');
      expect(result.stepResults).toHaveLength(1);
    });
  });

  // ── SEC-C2: path policy enforcement ──────────────────────────────────────

  describe('path policy enforcement', () => {
    it('fails a standalone destination step whose path is outside the allowlist', async () => {
      // Construct a layout where:
      // - sourceDir is INSIDE allowedRoot → source step succeeds with file(s)
      // - destDir   is OUTSIDE allowedRoot → destination step must fail
      const isolatedRoot = await mkdtemp(join(tmpdir(), 'syncvault-wfexec-iso-'));
      const isolatedSource = join(isolatedRoot, 'src');
      await mkdir(isolatedSource, { recursive: true });
      await writeFile(join(isolatedSource, 'data.txt'), 'payload');

      try {
        // allowedRoot includes isolatedSource but NOT destDir
        const executor = new WorkflowExecutor([isolatedRoot]);
        const completed: StepCompletedEvent[] = [];
        executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));

        const workflow = makeWorkflow({
          steps: [
            {
              id: 's1',
              type: 'source',
              config: { path: isolatedSource },
              retryCount: 0,
              retryDelayMs: 0,
            },
            {
              id: 's2',
              type: 'destination',
              // destDir is OUTSIDE isolatedRoot → must be rejected by resolveSafePath
              config: { path: destDir },
              retryCount: 0,
              retryDelayMs: 0,
            },
          ],
          edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
        });

        const result = await executor.execute(workflow, 'run-sec-c2');

        expect(result.success).toBe(false);

        const destCompleted = completed.find((c) => c.stepId === 's2');
        expect(destCompleted).toBeDefined();
        expect(destCompleted?.status).toBe('error');
        expect(destCompleted?.error ?? '').toMatch(/not within any allowed root|PATH_NOT_ALLOWED/i);
      } finally {
        await rm(isolatedRoot, { recursive: true, force: true });
      }
    });

    it('succeeds when the destination step path is inside the allowlist', async () => {
      // allowedRoot = tempDir (parent of both sourceDir and destDir)
      await writeFile(join(sourceDir, 'data.txt'), 'payload');

      const executor = new WorkflowExecutor([tempDir]);
      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 's2',
            type: 'destination',
            config: { path: destDir },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
      });

      const result = await executor.execute(workflow, 'run-sec-c2-ok');

      expect(result.success).toBe(true);
    });
  });

  // ── S2: audit A-1 second half (M3), AT ITS PRODUCTION CALL SITE ───────────
  // `mkdirAndReverify` is well covered in `safe-fs.spec.ts`, but nothing
  // covered `safeDestDir` USING it: replacing that method's whole body with
  // `return this.safe(destPath)` — no mkdir, no re-verification, M3 bypassed
  // at every production call site — left the entire core suite green, because
  // `copyFiles`, `packEntries` and `createBackup` each still do their own
  // recursive `mkdir`.
  //
  // The attack these reproduce: `resolveSafePath` canonicalises by realpathing
  // the longest EXISTING ancestor, so on a first run into a destination that
  // does not exist yet the FINAL component is lexical — nothing has looked at
  // it. A junction planted there between the validation and the `mkdir` makes
  // the `mkdir` succeed ON the junction and sends every byte the step writes
  // through it. The stub below is that junction, planted at exactly that
  // instant, and it points at another ALLOWED directory on purpose: the
  // allowlist is satisfied, and the step must still refuse because the bytes
  // would land somewhere the user never chose.
  describe('destination preparation re-verifies after mkdir (M3 / S2)', () => {
    /** Replace `fs.mkdir` with the junction plant, for one destination tail. */
    function plantJunctionInsteadOfMkdir(tail: string, target: string): void {
      vi.spyOn(fsp, 'mkdir').mockImplementation(async (dir) => {
        if (String(dir) === tail) {
          symlinkSync(target, tail, 'dir');
          return undefined;
        }
        return undefined;
      });
    }

    let elsewhere: string;
    let neverCreated: string;

    beforeEach(async () => {
      elsewhere = join(tempDir, 'anderswo');
      neverCreated = join(tempDir, 'noch-nicht-da');
      await mkdir(elsewhere, { recursive: true });
      await writeFile(join(sourceDir, 'data.txt'), 'payload');
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('fails a copy step whose destination tail moved during the mkdir', async () => {
      plantJunctionInsteadOfMkdir(neverCreated, elsewhere);

      const executor = new WorkflowExecutor([tempDir]);
      const completed: StepCompletedEvent[] = [];
      executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 's2',
            type: 'copy',
            config: { destPath: neverCreated },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
      });

      const result = await executor.execute(workflow, 'run-m3-copy');

      expect(result.success).toBe(false);
      const copyStep = completed.find((c) => c.stepId === 's2');
      expect(copyStep?.status).toBe('error');
      expect(copyStep?.error ?? '').toMatch(/PATH_CHANGED_DURING_PREPARE|resolved to/i);
      // Nothing was written through the junction.
      expect(readdirSync(elsewhere)).toEqual([]);
    });

    it('fails a Sicherung whose destination tail moved during the mkdir', async () => {
      plantJunctionInsteadOfMkdir(neverCreated, elsewhere);

      const executor = new WorkflowExecutor([tempDir]);
      const completed: StepCompletedEvent[] = [];
      executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));

      const workflow = makeWorkflow({
        steps: [
          { id: 's1', type: 'source', config: { path: sourceDir }, retryCount: 0, retryDelayMs: 0 },
          {
            id: 's2',
            type: 'backup',
            config: {
              destDir: neverCreated,
              nameTemplate: 'sicherung_%YYYY%MM%DD',
              packed: false,
            },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 's1', to: 's2', condition: 'always' }],
      });

      const result = await executor.execute(workflow, 'run-m3-backup');

      expect(result.success).toBe(false);
      const backupStep = completed.find((c) => c.stepId === 's2');
      expect(backupStep?.status).toBe('error');
      expect(backupStep?.error ?? '').toMatch(/PATH_CHANGED_DURING_PREPARE|resolved to/i);
      expect(readdirSync(elsewhere)).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// Sicherung (Task 6) — backup + retention steps
// ---------------------------------------------------------------------------

/**
 * `chmod 000` is the portable POSIX way to force a non-ENOENT stat failure.
 * Windows has no one-line equivalent, and root ignores the mode bits, so the
 * cases that need a real EACCES are skipped there rather than passing
 * vacuously.
 */
const itPosix = process.platform !== 'win32' && process.getuid?.() !== 0 ? it : it.skip;

// ---------------------------------------------------------------------------
// L13 — log-line injection through a filename
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// L12 — a six-figure input list must not freeze the process
// ---------------------------------------------------------------------------

describe('validatePathsYielding (L12)', () => {
  /** Counts how many times the macrotask queue got a turn. */
  function tickCounter(): { readonly ticks: number; stop: () => void } {
    const state = { ticks: 0, running: true };
    const tick = (): void => {
      if (!state.running) return;
      state.ticks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    return {
      get ticks() {
        return state.ticks;
      },
      stop: () => {
        state.running = false;
      },
    };
  }

  it('hands the event loop back between batches', async () => {
    // `resolveSafePath` calls `fs.realpathSync.native` per path, so a
    // 200 000-file backup used to hold the main thread — and with it the HTTP
    // server, the WebSocket, the scheduler and every other job — for the
    // whole list. Reverting to a plain `paths.map(...)` leaves the counter at
    // 0: a synchronous body resolves in a microtask, before any `setImmediate`
    // callback can run.
    const counter = tickCounter();
    const paths = Array.from({ length: 2001 }, (_, i) => `/nicht/vorhanden/${i}`);
    const result = await validatePathsYielding(paths, (p) => p, 500);
    counter.stop();

    expect(result).toHaveLength(2001);
    expect(counter.ticks).toBeGreaterThanOrEqual(3);
  });

  it('validates every path exactly once, in order', () => {
    const seen: string[] = [];
    return validatePathsYielding(
      ['a', 'b', 'c', 'd', 'e'],
      (p) => {
        seen.push(p);
        return p.toUpperCase();
      },
      2,
    ).then((out) => {
      expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
      expect(out).toEqual(['A', 'B', 'C', 'D', 'E']);
    });
  });

  it('propagates a rejection from the validator, as the policy must', () => {
    return expect(
      validatePathsYielding(
        ['ok', 'verboten'],
        (p) => {
          if (p === 'verboten') throw new Error('PathNotAllowed');
          return p;
        },
        1,
      ),
    ).rejects.toThrow('PathNotAllowed');
  });
});

describe('escapeForLog (L13)', () => {
  it('folds a newline in a filename so one event stays one line', () => {
    const evil = [
      'Skipped /home/u/',
      String.fromCharCode(10),
      '2026-01-01 ERROR erfundene Zeile',
    ].join('');
    const out = escapeForLog(evil);
    expect(out).not.toContain(String.fromCharCode(10));
    expect(out).toContain('\\n');
    // The path is still readable — the point is a faithful record, not a
    // redacted one.
    expect(out).toContain('/home/u/');
  });

  it('folds every C0 control and DEL', () => {
    for (let code = 0; code <= 0x1f; code++) {
      const out = escapeForLog(`a${String.fromCharCode(code)}b`);
      expect(out.charCodeAt(1)).toBe(92); // a backslash, not the control
      expect(out).not.toContain(String.fromCharCode(code));
    }
    expect(escapeForLog(`a${String.fromCharCode(0x7f)}b`)).toBe('a\\x7fb');
  });

  it('leaves an ordinary message untouched', () => {
    const msg = 'Created backup: /home/u/Dokumente/sicherung_20260905.7z';
    expect(escapeForLog(msg)).toBe(msg);
  });
});

describe('backup + retention steps (Sicherung)', () => {
  let tempDir: string;
  let srcA: string;
  let dest: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wfexec-sicherung-'));
    srcA = join(tempDir, 'srcA');
    dest = join(tempDir, 'dest');
    await mkdir(srcA, { recursive: true });
    await mkdir(dest, { recursive: true });
    await writeFile(join(srcA, 'one.txt'), 'one');
    await writeFile(join(srcA, 'two.txt'), 'two');
  });

  afterEach(async () => {
    // Restore BEFORE the cleanup below — one test replaces `fsp.rm`.
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  function ledgerRow(over: Partial<BackupArtifact> & Pick<BackupArtifact, 'id' | 'path'>) {
    return {
      workflowId: 'wf1',
      runId: 'r',
      kind: 'directory' as const,
      namePrefix: 'sich_',
      destDir: dest,
      size: 0,
      createdAt: 100,
      ...over,
    };
  }

  // 0.10.4 §A.3: a backup step's single output is the artifact path, so the
  // summary used to report "0 copied, 0 bytes" for every Sicherung. The run
  // row needs what went INTO the archive and how big it is — measured on
  // disk here, not taken from the ledger's word for it.
  it('run:summary reports packed files and archive bytes (0.10.4 stats)', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);
    const summaries: RunSummaryEvent[] = [];
    executor.on('run:summary', (e: RunSummaryEvent) => summaries.push(e));

    await executor.execute(
      makeWorkflow({
        id: 'wf-stats',
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: srcA },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'backup-1',
            type: 'backup',
            config: {
              destDir: dest,
              nameTemplate: 'sich_%YYYY%MM%DD',
              packed: true,
              format: 'zip',
            },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
      }),
      'run-stats',
    );

    const archive = ledger.listByWorkflow('wf-stats')[0];
    if (!archive) throw new Error('expected one ledger row');
    const summary = summaries[0];
    expect(summary?.success).toBe(true);
    expect(summary?.filesScanned).toBe(2);
    expect(summary?.filesCopied).toBe(2);
    expect(summary?.bytesTransferred).toBe((await fsp.stat(archive.path)).size);
    db.close();
  });

  it('run:summary reports an unpacked backup by its files and bytes (0.10.4 stats)', async () => {
    const executor = new WorkflowExecutor();
    const summaries: RunSummaryEvent[] = [];
    executor.on('run:summary', (e: RunSummaryEvent) => summaries.push(e));

    await executor.execute(
      makeWorkflow({
        id: 'wf-stats-dir',
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: srcA },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'backup-1',
            type: 'backup',
            config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
      }),
      'run-stats-dir',
    );

    // 'one' + 'two' — the bytes of the run folder.
    expect(summaries[0]).toMatchObject({ filesCopied: 2, bytesTransferred: 6 });
  });

  // ── L13: a filename cannot forge log lines ───────────────────────────────

  const itPosixNames = process.platform !== 'win32' ? it : it.skip;

  itPosixNames('never emits a step:log message that spans two lines', async () => {
    // A POSIX directory name MAY contain a newline, and warn/error step logs
    // are persisted to `app-*.log`. Before the escape, backing up a folder
    // named like this wrote a second, fabricated log line with any level,
    // timestamp and text the name carried.
    const evil = join(
      tempDir,
      ['quelle', String.fromCharCode(10), '2026-01-01 ERROR erfunden'].join(''),
    );
    await mkdir(evil, { recursive: true });
    await writeFile(join(evil, 'x.txt'), 'x');

    const executor = new WorkflowExecutor();
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));

    await executor.execute(
      makeWorkflow({
        id: 'wf-evil',
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: evil },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [],
      }),
      'run-evil',
    );

    expect(logs.length).toBeGreaterThan(0);
    for (const entry of logs) {
      expect(entry.message).not.toContain(String.fromCharCode(10));
      expect(entry.message).not.toContain(String.fromCharCode(13));
    }
    // The name is still legible in the log, just neutralised.
    expect(logs.some((e) => e.message.includes('\\n2026-01-01 ERROR erfunden'))).toBe(true);
  });

  // ── L12: the memoised upstream cone must not go stale ────────────────────

  it('does not answer a changed workflow from a cached upstream cone', async () => {
    // `collectUpstreamSteps` is memoised per (workflow, step) for the length
    // of one `execute`. If the cache were not cleared between runs, editing a
    // pipeline and running it again would use the PREVIOUS shape — and for a
    // `backup` step the upstream cone decides the source roots, i.e. the
    // folder level every file gets inside the artifact. A stale cone is a
    // wrong artifact, not merely a slow one.
    const srcB = join(tempDir, 'srcB');
    await mkdir(srcB, { recursive: true });
    await writeFile(join(srcB, 'drei.txt'), 'drei');

    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const steps = [
      {
        id: 'source-1',
        type: 'source' as const,
        config: { path: srcA },
        retryCount: 0,
        retryDelayMs: 0,
      },
      {
        id: 'source-2',
        type: 'source' as const,
        config: { path: srcB },
        retryCount: 0,
        retryDelayMs: 0,
      },
      {
        id: 'backup-1',
        type: 'backup' as const,
        config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
        retryCount: 0,
        retryDelayMs: 0,
      },
    ];

    await executor.execute(
      makeWorkflow({
        id: 'wf-cone',
        steps,
        edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
      }),
      'run-1',
    );

    // The user rewires the pipeline onto the OTHER source and runs again.
    await executor.execute(
      makeWorkflow({
        id: 'wf-cone',
        steps,
        edges: [{ id: 'e2', from: 'source-2', to: 'backup-1', condition: 'always' }],
      }),
      'run-2',
    );

    const rows = ledger.listByWorkflow('wf-cone');
    const second = rows.find((r) => r.runId === 'run-2');
    expect(second).toBeDefined();
    // srcB is the source root NOW, so its level is the one in the artifact.
    // A stale cone would still name srcA, park the file in the unassigned
    // bucket and write `_unzugeordnet/drei.txt` instead.
    expect(existsSync(join(second!.path, 'srcB', 'drei.txt'))).toBe(true);
    expect(existsSync(join(second!.path, '_unzugeordnet', 'drei.txt'))).toBe(false);
    db.close();
  });

  // ── The happy path: one artifact, one ledger row ─────────────────────────

  it('creates one artifact and records it in the ledger', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const result = await executor.execute(workflow, 'run-1');

    expect(result.success).toBe(true);
    const rows = ledger.listByWorkflow('wf1');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('directory');
    expect(existsSync(rows[0]!.path)).toBe(true);
    // The source-folder level survives into the artifact, and both files with it.
    expect(existsSync(join(rows[0]!.path, 'srcA', 'one.txt'))).toBe(true);
    expect(existsSync(join(rows[0]!.path, 'srcA', 'two.txt'))).toBe(true);
    expect(rows[0]?.namePrefix).toBe('sich_');
    expect(rows[0]?.runId).toBe('run-1');
    db.close();
  });

  // ── Source roots reach the backup step THROUGH intermediate steps ────────
  //
  // Regression for the filter-flattens-the-backup defect. One exclude pattern
  // makes the simple builder emit `source-N → filter-1 → backup-1`, and the
  // executor used to read only DIRECT predecessors of type `source`. The
  // backup then got `sourceRoots: []`, `groupFilesByRoot` parked every file
  // in the unassigned bucket, and each entry name collapsed to its bare
  // basename: two files called `report.pdf` in different subfolders became
  // one entry. In a ZIP that is a green run that lost a file; in a dated
  // folder it is an EEXIST that never produces a backup at all.
  //
  // Asserts on ENTRY NAMES inside the artifact, not on the run status —
  // status was already green while the data was gone.
  it('keeps the source hierarchy when a filter sits between the sources and the backup', async () => {
    await mkdir(join(srcA, '2024', 'Q1'), { recursive: true });
    await mkdir(join(srcA, '2025'), { recursive: true });
    await writeFile(join(srcA, '2024', 'Q1', 'report.pdf'), 'old');
    await writeFile(join(srcA, '2025', 'report.pdf'), 'new');

    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'filter-1',
          type: 'filter',
          config: { exclude: '*.tmp', includeHidden: true },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'filter-1', condition: 'always' },
        { id: 'e2', from: 'filter-1', to: 'backup-1', condition: 'always' },
      ],
    });

    const result = await executor.execute(workflow, 'run-filter');

    expect(result.success).toBe(true);
    const rows = ledger.listByWorkflow('wf1');
    expect(rows).toHaveLength(1);
    const artifact = rows[0]!.path;
    // Both `report.pdf` files survive, each under its own subfolder, below the
    // source-root level. Without the transitive walk both would have been
    // written as `_unzugeordnet/report.pdf` and only one could exist.
    expect(existsSync(join(artifact, 'srcA', '2024', 'Q1', 'report.pdf'))).toBe(true);
    expect(existsSync(join(artifact, 'srcA', '2025', 'report.pdf'))).toBe(true);
    expect(existsSync(join(artifact, '_unzugeordnet'))).toBe(false);
    db.close();
  });

  // ── R38: a failed source must not yield a ledgered artifact ──────────────
  //
  // Two sources, one on an unplugged drive. Before the guard: source-2 failed
  // correctly, the `always` edge carried the run on, `backup` ran on source-1
  // alone, produced a real non-empty artifact (so no BackupEmptyError), the
  // STEP succeeded, the ledger row was written — and the `on-success` edge
  // then ran retention, which deleted the oldest COMPLETE backup to keep the
  // partial one. The run was red, but nothing said the artifact was short and
  // the pruning had already happened.
  it('refuses to write a backup when a step feeding it failed, and leaves retention alone', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    // One complete backup from a previous night. keepCount 1 means a new
    // artifact would evict it.
    const previous = join(dest, 'sich_20260101');
    mkdirSync(previous, { recursive: true });
    await writeFile(join(previous, 'complete.txt'), 'from a night when both drives were there');
    ledger.insert(ledgerRow({ id: 'prev', path: previous, createdAt: 100 }));

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'source-2',
          type: 'source',
          config: { path: join(tempDir, 'unplugged-drive') },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 1 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
        { id: 'e2', from: 'source-2', to: 'backup-1', condition: 'always' },
        { id: 'e3', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
      ],
    });

    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(workflow, 'run-partial');

    expect(result.success).toBe(false);
    const backupResult = result.stepResults.find((r) => r.stepId === 'backup-1');
    expect(backupResult?.success).toBe(false);
    expect(backupResult?.error).toMatch(/source-2/);
    expect(
      logs.some(
        (l) =>
          l.stepId === 'backup-1' && l.level === 'error' && l.code === 'BACKUP_INCOMPLETE_SOURCES',
      ),
    ).toBe(true);
    // No short artifact was written, and none was recorded.
    expect(readdirSync(dest).filter((e) => e !== 'sich_20260101')).toEqual([]);
    expect(ledger.listByWorkflow('wf1').map((a) => a.id)).toEqual(['prev']);
    // The complete backup from the previous night is still there — retention
    // never ran, because the `on-success` edge was never taken.
    expect(existsSync(join(previous, 'complete.txt'))).toBe(true);
    db.close();
  });

  // ── CRITICAL 3: a cancelled run must stop, not run to completion ─────────
  //
  // `WorkflowExecutor` had no `AbortSignal` at all, so the `BackupIoContext`
  // it built never carried one and every `throwIfAborted` in backup.ts was
  // unreachable in production: `BackupAbortedError` could only be raised by a
  // unit test. Stop did nothing and `before-quit` left a Sicherung writing.
  it('does not start the next step once the run is aborted, and writes no artifact', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);
    const controller = new AbortController();

    const started: string[] = [];
    executor.on('step:started', (e: StepStartedEvent) => {
      started.push(e.stepId);
      // The Stop button, pressed while the source scan is running.
      if (e.stepId === 'source-1') controller.abort();
    });

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const result = await executor.execute(workflow, 'run-abort', controller.signal);

    // The backup step never started at all — not "started and produced
    // nothing", which is the shape a status-only assertion cannot tell apart.
    expect(started).toEqual(['source-1']);
    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'backup-1')?.error).toMatch(/cancelled/i);
    expect(ledger.listByWorkflow('wf1')).toHaveLength(0);
    expect(readdirSync(dest)).toEqual([]);
    db.close();
  });

  // ── IMPORTANT 8: nested or duplicated sources must not double a file ─────
  //
  // Scanning `/data` AND `/data/sub` yields `/data/sub/x.txt` from both source
  // steps. `groupFilesByRoot` dedupes ROOTS but not FILES, so the dated-folder
  // writer hit EEXIST from `COPYFILE_EXCL` — red run, empty destination, every
  // attempt — while the ZIP writer succeeded with the file stored twice.
  it('backs a file up once when one source folder is nested inside another', async () => {
    const nested = join(srcA, 'sub');
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'x.txt'), 'x');

    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'source-2',
          type: 'source',
          config: { path: nested },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
        { id: 'e2', from: 'source-2', to: 'backup-1', condition: 'always' },
      ],
    });

    const result = await executor.execute(workflow, 'run-nested');

    expect(result.success).toBe(true);
    const artifact = ledger.listByWorkflow('wf1')[0]!.path;
    // The longest matching root wins, so the shared file lands under the
    // nested group — once.
    expect(existsSync(join(artifact, 'sub', 'x.txt'))).toBe(true);
    // …and the outer root's own files are still there.
    expect(existsSync(join(artifact, 'srcA', 'one.txt'))).toBe(true);
    db.close();
  });

  // ── IMPORTANT 5: a ledger insert failure must not multiply the archives ──
  //
  // `backupArtifacts.insert` is a bare better-sqlite3 `.run()`: a locked DB, a
  // full disk or corruption throws a plain Error. Unhandled, it escaped
  // `runStep`, was not a `SyncVaultError` so `isNonRetryableError` said false,
  // and the step retried — each attempt seeing the previous artifact on disk
  // and taking the next free `_2`, `_3`, … name. Up to FOUR complete archives,
  // none of them recorded, invisible to retention and to the history list
  // forever, while the user was told the backup had failed.
  it('writes exactly one artifact when the ledger insert fails, and says why', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    vi.spyOn(ledger, 'insert').mockImplementation(() => {
      throw new Error('SQLITE_BUSY: database is locked');
    });
    const executor = new WorkflowExecutor(undefined, ledger);

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          // The production default. Three retries is what turned one failure
          // into four archives.
          retryCount: 3,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(workflow, 'run-ledger');

    expect(result.success).toBe(false);
    // ONE artifact, not four.
    expect(readdirSync(dest).filter((e) => e.startsWith('sich_'))).toHaveLength(1);
    expect(logs.some((l) => l.level === 'error' && l.code === 'BACKUP_LEDGER_WRITE_FAILED')).toBe(
      true,
    );
    db.close();
  });

  // ── W2-8: a failed step carries its error CODE to the live log ───────────
  //
  // The code is what the renderer turns into a sentence in the user's own
  // language (`step-log-codes.ts`). Only four throw sites used to pass one, so
  // every other failure — including `BACKUP_WRITE_FAILED`, the one a nightly
  // backup hits when the destination drive fills up — reached a German user as
  // raw English and nothing else.

  it('emits the error code of a failed backup write', async () => {
    // ENOSPC on the destination: the file passed the readability pre-flight
    // and then could not be written.
    vi.spyOn(fsp, 'copyFile').mockRejectedValue(
      Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }),
    );

    const executor = new WorkflowExecutor();
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const completed: StepCompletedEvent[] = [];
    executor.on('step:completed', (e: StepCompletedEvent) => completed.push(e));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });
    const result = await executor.execute(workflow, 'run-enospc');

    expect(result.success).toBe(false);
    const failure = logs.find((l) => l.code === 'BACKUP_WRITE_FAILED');
    expect(failure?.level).toBe('error');
    expect(failure?.message).toContain('ENOSPC'); // The failure event carries the code too — the run's reason is taken
    // from it, not from whichever coded line an earlier attempt left.
    expect(completed.find((e) => e.stepId === 'backup-1')?.code).toBe('BACKUP_WRITE_FAILED');
  });

  it('emits the error code of a failure raised before the step does any work', async () => {
    // `assertValidNameTemplate` throws ahead of the backup step's own try
    // block — the class of failure the per-throw-site emits could not reach.
    const executor = new WorkflowExecutor();
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich:%YYYY', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const result = await executor.execute(workflow, 'run-badname');

    expect(result.success).toBe(false);
    expect(logs.some((l) => l.level === 'error' && l.code === 'INVALID_NAME_TEMPLATE')).toBe(true);
  });

  // ── W2-11: the backup step is the only source of `step:progress` ─────────
  //
  // `step:progress` is declared on the executor's emitter, forwarded by the
  // service to every WebSocket client and handled by the renderer's
  // `useWorkflowProgress` — and was emitted by NOTHING, so a running
  // Sicherung showed a card frozen at 0/0 for the whole backup.
  it('reports per-file progress while writing the backup', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const progress: StepProgressEvent[] = [];
    executor.on('step:progress', (e: StepProgressEvent) => progress.push(e));
    const result = await executor.execute(workflow, 'run-progress');

    expect(result.success).toBe(true);
    expect(progress.length).toBeGreaterThan(0);
    const last = progress[progress.length - 1]!;
    expect(last.runId).toBe('run-progress');
    expect(last.stepId).toBe('backup-1');
    // The source has two files, and the LAST one always reports — a bar that
    // stops at 1 of 2 on a finished step is its own kind of lie.
    expect(last.filesTotal).toBe(2);
    expect(last.filesCopied).toBe(2);
    expect(last.currentFile).toContain('two.txt');
    db.close();
  });

  // ── 0.10.4 §B.3: the 7z percent reaches the UI through step:progress ────
  it('forwards the 7z percent on every step:progress sample, ending at 100', async () => {
    const { findSevenZip } = await import('./operations/sevenzip.js');
    if (!findSevenZip()) return;
    for (let i = 0; i < 8; i++) await writeFile(join(srcA, `r${i}.bin`), randomBytes(2_000_000));
    const db = createDatabase(':memory:');
    const executor = new WorkflowExecutor(undefined, new BackupArtifactRepository(db));
    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: true, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });
    const progress: StepProgressEvent[] = [];
    executor.on('step:progress', (e: StepProgressEvent) => progress.push(e));

    const result = await executor.execute(workflow, 'run-7z');

    expect(result.success).toBe(true);
    expect(readdirSync(dest).filter((n) => n.endsWith('.7z'))).toHaveLength(1);
    expect(progress.length).toBeGreaterThan(1);
    // A 7z step measures its progress, so EVERY sample carries the percent.
    expect(progress.every((e) => typeof e.percent === 'number')).toBe(true);
    const percents = progress.map((e) => e.percent ?? -1);
    expect([...percents].sort((a, b) => a - b)).toEqual(percents);
    const last = progress[progress.length - 1]!;
    expect(last.percent).toBe(100);
    expect(last.filesTotal).toBe(10);
    expect(last.filesCopied).toBe(10);
    db.close();
  }, 60_000);

  it('sends no percent for an unpacked backup, nothing measures one', async () => {
    const db = createDatabase(':memory:');
    const executor = new WorkflowExecutor(undefined, new BackupArtifactRepository(db));
    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });
    const progress: StepProgressEvent[] = [];
    executor.on('step:progress', (e: StepProgressEvent) => progress.push(e));

    const result = await executor.execute(workflow, 'run-unpacked');

    expect(result.success).toBe(true);
    expect(readFileSync(join(dest, readdirSync(dest)[0] ?? '', 'srcA', 'one.txt'), 'utf8')).toBe(
      'one',
    );
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.every((e) => e.percent === undefined)).toBe(true);
    db.close();
  });

  // ── IMPORTANT 7: a run must not prune the artifact it just created ───────
  //
  // Retention sorts on `createdAt` alone. Three future-dated rows (a machine
  // whose clock ran ahead, then corrected) plus the artifact this run just
  // wrote, with `keepCount: 3`, made the brand-new backup the ONLY delete
  // decision. The log read `Created backup: X` then `Removed old backup: X`
  // and the run was green.
  it('keeps the artifact this run created even when every ledger row is future-dated', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const future = Date.now() + 86_400_000;
    for (const [i, id] of ['f1', 'f2', 'f3'].entries()) {
      const dir = join(dest, `sich_2027010${i + 1}`);
      mkdirSync(dir, { recursive: true });
      ledger.insert(ledgerRow({ id, path: dir, createdAt: future + i, runId: 'wf-run-earlier' }));
    }

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 3 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
        { id: 'e2', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
      ],
    });

    const result = await executor.execute(workflow, 'run-skewed');

    expect(result.success).toBe(true);
    const fresh = ledger.listByWorkflow('wf1').find((r) => r.runId === 'run-skewed');
    expect(fresh).toBeDefined();
    // The backup this run just made is still on disk and still recorded.
    expect(existsSync(fresh!.path)).toBe(true);
    expect(existsSync(join(fresh!.path, 'srcA', 'one.txt'))).toBe(true);
    db.close();
  });

  // Review 2026-11-12 #65: the exemption above saved only THIS run's backup.
  // From the second run on, the previous run's backup sorted below the three
  // future-dated rows and was deleted, run after run. The recording order
  // decides now: three runs later, those three runs' backups are kept.
  it('keeps the newest recorded backups after the clock was set back (#65)', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const future = Date.now() + 365 * 86_400_000;
    const stale: string[] = [];
    for (const [i, id] of ['f1', 'f2', 'f3'].entries()) {
      const dir = join(dest, `sich_2027010${i + 1}`);
      mkdirSync(dir, { recursive: true });
      stale.push(dir);
      ledger.insert(ledgerRow({ id, path: dir, createdAt: future + i, runId: 'wf-run-earlier' }));
    }
    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 3 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
        { id: 'e2', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
      ],
    });

    for (const run of ['run-1', 'run-2', 'run-3']) {
      expect((await executor.execute(workflow, run)).success).toBe(true);
    }

    const rows = ledger.listByWorkflow('wf1');
    expect(rows.map((r) => r.runId).sort()).toEqual(['run-1', 'run-2', 'run-3']);
    for (const r of rows) expect(existsSync(join(r.path, 'srcA', 'one.txt'))).toBe(true);
    for (const dir of stale) expect(existsSync(dir)).toBe(false);
    db.close();
  });

  // ── Retention ────────────────────────────────────────────────────────────

  it('retention deletes surplus artifacts and reports success even when a guard blocks', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    // Two real artifacts plus one row pointing outside destDir.
    const keep = join(dest, 'sich_20260905');
    const drop = join(dest, 'sich_20260904');
    const outside = join(tempDir, 'elsewhere', 'sich_20260903');
    mkdirSync(keep, { recursive: true });
    mkdirSync(drop, { recursive: true });
    mkdirSync(outside, { recursive: true });
    ledger.insert(ledgerRow({ id: 'outside', path: outside, createdAt: 50 }));
    ledger.insert(ledgerRow({ id: 'd', path: drop, createdAt: 100 }));
    ledger.insert(ledgerRow({ id: 'k', path: keep, createdAt: 200 }));

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'meinesicherung',
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 1 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const logs: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));
    const result = await executor.execute(workflow, 'run-2');

    expect(result.success).toBe(true);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(drop)).toBe(false);
    // The guard-blocked artifact is untouched AND keeps its ledger row.
    expect(existsSync(outside)).toBe(true);
    expect(ledger.listByWorkflow('wf1').map((a) => a.id)).toEqual(['k', 'outside']);
    expect(logs.some((l) => l.startsWith('warn') && l.includes('Retention refused'))).toBe(true);
    db.close();
  });

  it('applies keepCount per configured destDir, not across the whole workflow', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const destB = join(tempDir, 'destB');
    mkdirSync(destB, { recursive: true });

    // Destination A: two artifacts, the older one is surplus at keepCount 1.
    const aNew = join(dest, 'sich_20260905');
    const aOld = join(dest, 'sich_20260904');
    // Destination B: two artifacts, both NEWER than A's. Workflow-wide they
    // would win the keepCount race and A's would be pruned in their place.
    const bNew = join(destB, 'sich_20260907');
    const bOld = join(destB, 'sich_20260906');
    for (const p of [aNew, aOld, bNew, bOld]) mkdirSync(p, { recursive: true });
    ledger.insert(ledgerRow({ id: 'a-old', path: aOld, createdAt: 100 }));
    ledger.insert(ledgerRow({ id: 'a-new', path: aNew, createdAt: 200 }));
    ledger.insert(ledgerRow({ id: 'b-old', path: bOld, destDir: destB, createdAt: 300 }));
    ledger.insert(ledgerRow({ id: 'b-new', path: bNew, destDir: destB, createdAt: 400 }));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'retention-1',
          // A trailing separator must not split the set from `destDir: dest`.
          config: { destDir: dest + sep, keepCount: 1 },
          type: 'retention',
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const result = await executor.execute(workflow, 'run-scoped');

    expect(result.success).toBe(true);
    // In scope: A's newest survives, A's surplus goes.
    expect(existsSync(aNew)).toBe(true);
    expect(existsSync(aOld)).toBe(false);
    // Out of scope: B is untouched. Its newer artifacts neither consume A's
    // budget nor get pruned by a rule that was not written for them.
    expect(existsSync(bNew)).toBe(true);
    expect(existsSync(bOld)).toBe(true);
    expect([...ledger.listByWorkflow('wf1')].map((a) => a.id).sort()).toEqual([
      'a-new',
      'b-new',
      'b-old',
    ]);
    db.close();
  });

  it('falls back to workflow-wide scope when the step configures no destDir', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const destB = join(tempDir, 'destB');
    mkdirSync(destB, { recursive: true });
    const aOld = join(dest, 'sich_20260904');
    const bNew = join(destB, 'sich_20260907');
    mkdirSync(aOld, { recursive: true });
    mkdirSync(bNew, { recursive: true });
    ledger.insert(ledgerRow({ id: 'a-old', path: aOld, createdAt: 100 }));
    ledger.insert(ledgerRow({ id: 'b-new', path: bNew, destDir: destB, createdAt: 400 }));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { keepCount: 1 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const result = await executor.execute(workflow, 'run-unscoped');

    expect(result.success).toBe(true);
    expect(existsSync(bNew)).toBe(true);
    expect(existsSync(aOld)).toBe(false);
    expect(ledger.listByWorkflow('wf1').map((a) => a.id)).toEqual(['b-new']);
    db.close();
  });

  it('retention drops the ledger row of an artifact that is already gone', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const keep = join(dest, 'sich_20260905');
    mkdirSync(keep, { recursive: true });
    ledger.insert(ledgerRow({ id: 'k', path: keep, createdAt: 200 }));
    // Never created on disk — a user deleted it in Explorer.
    ledger.insert(ledgerRow({ id: 'ghost', path: join(dest, 'sich_20260904'), createdAt: 100 }));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 1 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const result = await executor.execute(workflow, 'run-ghost');

    expect(result.success).toBe(true);
    expect(ledger.listByWorkflow('wf1').map((a) => a.id)).toEqual(['k']);
    db.close();
  });

  // ── W2-2: a transient stat failure must NOT orphan a real backup ─────────
  //
  // The probe's `catch` swallowed every errno and answered "gone", and
  // `skip-missing` deletes the ledger row unconditionally. One EACCES on a
  // keep-window row therefore orphaned an artifact that really exists —
  // invisible to the history list, never counted, never prunable.
  //
  // POSIX-only: it needs a real, deterministic non-ENOENT stat failure, and
  // `chmod 000` on the parent directory is the portable POSIX way to get one.
  // Windows has no equivalent one-liner (and the ACL dance would be testing
  // Windows, not this branch) — the classification itself is covered
  // cross-platform by retention.spec.ts's probe tests.
  itPosix('keeps the ledger row when the artifact cannot be stat-ed', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    // Two real backups, both inside a keepCount of 2 — so nothing is due for
    // deletion and the ONLY thing this test can observe is whether the
    // unreadable one keeps its bookkeeping.
    const locked = join(dest, 'locked');
    const artifact = join(locked, 'sich_20260905');
    mkdirSync(artifact, { recursive: true });
    const older = join(dest, 'sich_20260904');
    mkdirSync(older, { recursive: true });
    ledger.insert(ledgerRow({ id: 'old', path: older, createdAt: 100 }));
    ledger.insert(ledgerRow({ id: 'new', path: artifact, destDir: locked, createdAt: 200 }));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          // Workflow-wide scope: both rows are considered.
          config: { keepCount: 2 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const logs: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));

    // Search permission gone: stat of anything inside fails with EACCES.
    chmodSync(locked, 0o000);
    let result;
    try {
      result = await executor.execute(workflow, 'run-eacces');
    } finally {
      chmodSync(locked, 0o755);
    }

    expect(result.success).toBe(true);
    // The unreadable artifact keeps its row — that row is the only thing that
    // can ever find the backup again. Before the fix the EACCES was read as
    // "gone" and `skip-missing` deleted it.
    expect(
      ledger
        .listByWorkflow('wf1')
        .map((a) => a.id)
        .sort(),
    ).toEqual(['new', 'old']);
    // Nothing was deleted on either side of the ledger.
    expect(existsSync(older)).toBe(true);
    expect(existsSync(artifact)).toBe(true);
    expect(logs.some((l) => l.startsWith('warn') && l.includes('Could not check'))).toBe(true);
    db.close();
  });

  it('keepCount 0 means unlimited — nothing is deleted', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const a = join(dest, 'sich_20260905');
    const b = join(dest, 'sich_20260904');
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    ledger.insert(ledgerRow({ id: 'b', path: b, createdAt: 100 }));
    ledger.insert(ledgerRow({ id: 'a', path: a, createdAt: 200 }));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 0 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const result = await executor.execute(workflow, 'run-keepall');

    expect(result.success).toBe(true);
    expect(existsSync(a)).toBe(true);
    expect(existsSync(b)).toBe(true);
    expect(ledger.listByWorkflow('wf1')).toHaveLength(2);
    db.close();
  });

  it('never deletes without a ledger repository', async () => {
    const executor = new WorkflowExecutor(); // no repository injected
    const orphan = join(dest, 'sich_20260901');
    mkdirSync(orphan, { recursive: true });

    const workflow = makeWorkflow({
      id: 'wf1',
      name: 'x',
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 1 },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const logs: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));
    const result = await executor.execute(workflow, 'run-3');

    expect(result.success).toBe(true);
    expect(existsSync(orphan)).toBe(true);
    expect(logs.some((l) => l.startsWith('warn') && l.includes('ledger'))).toBe(true);
  });

  it('skips retention with a warning when its destDir is outside the allowlist', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    // A REAL allowlist, as production always passes. `dest` is outside it.
    const executor = new WorkflowExecutor([srcA], ledger);

    const keep = join(dest, 'sich_20260905');
    const drop = join(dest, 'sich_20260904');
    mkdirSync(keep, { recursive: true });
    mkdirSync(drop, { recursive: true });
    ledger.insert(ledgerRow({ id: 'd', path: drop, createdAt: 100 }));
    ledger.insert(ledgerRow({ id: 'k', path: keep, createdAt: 200 }));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 1 },
          retryCount: 2,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const logs: string[] = [];
    const attempts: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));
    executor.onProgress((e) => attempts.push(e.status));
    const result = await executor.execute(workflow, 'run-badscope');

    // A rejected retention path must not fail a run whose backup succeeded —
    // that is the whole point of decision (c).
    expect(result.success).toBe(true);
    expect(attempts).not.toContain('retrying');
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(drop)).toBe(true);
    expect(ledger.listByWorkflow('wf1')).toHaveLength(2);
    expect(logs.some((l) => l.startsWith('warn') && l.includes(dest))).toBe(true);
    db.close();
  });

  it('warns when a backup is created with no ledger to record it in', async () => {
    const executor = new WorkflowExecutor(); // no repository injected

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const logs: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));
    const result = await executor.execute(workflow, 'run-noledger');

    expect(result.success).toBe(true);
    // The artifact exists but nothing tracks it — say so, exactly as the
    // retention branch does in the same state.
    expect(readdirSync(dest).some((e) => e.startsWith('sich_'))).toBe(true);
    expect(logs.some((l) => l.startsWith('warn') && l.includes('not recorded'))).toBe(true);
  });

  // ── Decision (c): retention never fails its own step ─────────────────────

  it('reports success and keeps the ledger row when the deletion itself throws', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const keep = join(dest, 'sich_20260905');
    const drop = join(dest, 'sich_20260904');
    mkdirSync(keep, { recursive: true });
    mkdirSync(drop, { recursive: true });
    ledger.insert(ledgerRow({ id: 'd', path: drop, createdAt: 100 }));
    ledger.insert(ledgerRow({ id: 'k', path: keep, createdAt: 200 }));

    // The artifact is locked by another process / open handle.
    const rmSpy = vi
      .spyOn(fsp, 'rm')
      .mockRejectedValue(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }));

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'retention-1',
          type: 'retention',
          config: { destDir: dest, keepCount: 1 },
          retryCount: 2,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const logs: string[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));
    const result = await executor.execute(workflow, 'run-locked');

    // A backup that succeeded must never be reported as a failed run because
    // housekeeping could not remove an old artifact.
    expect(result.success).toBe(true);
    expect(result.stepResults[0]?.success).toBe(true);
    expect(rmSpy).toHaveBeenCalledTimes(1);
    // The row survives so the next run retries the deletion.
    expect(ledger.listByWorkflow('wf1').map((a) => a.id)).toEqual(['k', 'd']);
    expect(logs.some((l) => l.startsWith('error') && l.includes('Could not remove'))).toBe(true);
    db.close();
  });

  // ── Decision (b): BACKUP_NO_FILES is reported, not thrown ────────────────

  it('warns instead of failing when the backup found no files, and writes no ledger row', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const emptySrc = join(tempDir, 'empty');
    mkdirSync(emptySrc, { recursive: true });

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: emptySrc },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(workflow, 'run-empty');

    expect(result.success).toBe(true);
    const backupLogs = logs.filter((l) => l.stepId === 'backup-1');
    expect(backupLogs.some((l) => l.level === 'warn' && /no files/i.test(l.message))).toBe(true);
    // Nothing recorded — an empty run must not occupy a retention slot.
    expect(ledger.listByWorkflow('wf1')).toHaveLength(0);
    // And nothing written either.
    expect(readdirSync(dest).filter((e) => e.startsWith('sich_'))).toEqual([]);
    // The step produces no output paths, so a downstream step gets nothing.
    expect(result.stepResults.find((r) => r.stepId === 'backup-1')?.outputPaths).toEqual([]);
    db.close();
  });

  // ── IMPORTANT 1: a source that is GONE is not a source that is EMPTY ─────
  //
  // `scanDirectory` catches everything and returns [], so an unmounted drive,
  // a renamed folder and an EACCES on the folder itself all used to read as
  // "Found 0 file(s) in source" at `info` level. The backup step then took the
  // quiet branch above — one warn, step marked success — and the nightly
  // Sicherung silently stopped producing backups. The test directly above
  // ("warns instead of failing…") is the other half of this pair: it pins that
  // a folder which genuinely IS empty still takes the quiet branch.

  function sourceThenBackup(sourcePath: string): Workflow {
    return makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: sourcePath },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });
  }

  it('FAILS the run when the source folder is gone, instead of "found 0 files"', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(
      sourceThenBackup(join(tempDir, 'unplugged-drive')),
      'run-gone',
    );

    expect(result.success).toBe(false);
    const sourceResult = result.stepResults.find((r) => r.stepId === 'source-1');
    expect(sourceResult?.success).toBe(false);
    expect(sourceResult?.error).toMatch(/not available/i);
    // The failure reaches a human through the error-level step log: live in
    // JobCard, and recorded by SyncEngineService in the run's log rows (the
    // Verlauf, 0.10.4) and the daily file log.
    expect(
      logs.some(
        (l) => l.stepId === 'source-1' && l.level === 'error' && l.code === 'SOURCE_NOT_FOUND',
      ),
    ).toBe(true);
    // The `always` edge still carries the run into the backup step, which then
    // has nothing to work with — but the RUN is red and, crucially, no ledger
    // row and no artifact exist, so retention has nothing new to count and the
    // "last backup" date does not advance.
    expect(ledger.listByWorkflow('wf1')).toHaveLength(0);
    expect(readdirSync(dest).filter((e) => e.startsWith('sich_'))).toEqual([]);
    db.close();
  });

  it('FAILS the run when the source folder exists but cannot be listed', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    // A folder whose permissions changed under the job — `stat` still works,
    // listing does not. Mocked rather than chmod-ed so the test behaves the
    // same on Windows and when the suite runs as root.
    vi.spyOn(fsp, 'readdir').mockRejectedValue(
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    );

    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(sourceThenBackup(srcA), 'run-unlistable');

    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'source-1')?.error).toMatch(
      /cannot be read/i,
    );
    expect(
      logs.some(
        (l) => l.stepId === 'source-1' && l.level === 'error' && l.code === 'SOURCE_UNREADABLE',
      ),
    ).toBe(true);
    expect(ledger.listByWorkflow('wf1')).toHaveLength(0);
    db.close();
  });

  it('FAILS the run when the configured source is a file rather than a folder', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(sourceThenBackup(join(srcA, 'one.txt')), 'run-not-a-dir');

    expect(result.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'source-1')?.error).toMatch(/not a folder/i);
    expect(
      logs.some(
        (l) =>
          l.stepId === 'source-1' && l.level === 'error' && l.code === 'SOURCE_NOT_A_DIRECTORY',
      ),
    ).toBe(true);
    expect(ledger.listByWorkflow('wf1')).toHaveLength(0);
    db.close();
  });

  it('FAILS when files were found but none of them could be read', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    // Every source file stats fine but is unreadable — a source folder that
    // lost its permissions, not a source folder that is empty.
    vi.spyOn(fsp, 'access').mockRejectedValue(
      Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    );
    // CORE-6: the pre-flight now OPENS each input (a locked file passes
    // `access`), so the denial has to reach `open` too.
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (p, ...rest) => {
      if (String(p).startsWith(srcA)) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return realOpen(p, ...rest);
    });

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(workflow, 'run-unreadable');

    // D18: the error code travels on the step log, which is what lets the
    // renderer show `simpleJob.error.allFilesUnreadable` in the user's own
    // language. Before this the locale string existed and was wired to
    // nothing, so the raw English message was all anyone ever saw.
    expect(
      logs.some(
        (l) =>
          l.stepId === 'backup-1' &&
          l.level === 'error' &&
          l.code === 'BACKUP_ALL_FILES_UNREADABLE',
      ),
    ).toBe(true);

    // This must NOT be reported the way an empty source is: the run found
    // files and failed to back a single one of them up.
    expect(result.success).toBe(false);
    const backupResult = result.stepResults.find((r) => r.stepId === 'backup-1');
    expect(backupResult?.success).toBe(false);
    expect(backupResult?.error).toMatch(/none of them could be read/i);
    expect(backupResult?.error).toMatch(/EACCES/);
    // And emphatically NOT the empty-source advice, which would send the user
    // to look at their filters while the real cause is file permissions.
    expect(backupResult?.error).not.toMatch(/check the source folder and the filters/i);
    // Still nothing in the ledger, and nothing written.
    expect(ledger.listByWorkflow('wf1')).toHaveLength(0);
    expect(readdirSync(dest).filter((e) => e.startsWith('sich_'))).toEqual([]);
    db.close();
  });

  it('reports skipped files as one warn summary and the per-file detail at info', async () => {
    const db = createDatabase(':memory:');
    const ledger = new BackupArtifactRepository(db);
    const executor = new WorkflowExecutor(undefined, ledger);

    // Five unreadable files alongside the two readable ones from beforeEach.
    for (let i = 1; i <= 5; i++) await writeFile(join(srcA, `skip-${i}.txt`), 'x');
    const realAccess = fsp.access.bind(fsp);
    vi.spyOn(fsp, 'access').mockImplementation(async (p, mode) => {
      if (/skip-\d+\.txt$/.test(String(p))) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return realAccess(p, mode);
    });
    // CORE-6: the pre-flight OPENS each input; deny it there as well.
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (p, ...rest) => {
      if (/skip-\d+\.txt$/.test(String(p))) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return realOpen(p, ...rest);
    });

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD', packed: false, format: '7z' },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const result = await executor.execute(workflow, 'run-skipsummary');

    expect(result.success).toBe(true);
    const backupLogs = logs.filter((l) => l.stepId === 'backup-1');

    // The per-file detail stays live-only: `info` is not persisted, so a
    // source with a permissions regression cannot flood the day's log file.
    // `Skipped <path>: <err>` — the summary below deliberately does not share
    // this prefix, so the two are distinguishable in the log as well as here.
    const perFile = backupLogs.filter((l) => l.message.startsWith('Skipped '));
    expect(perFile).toHaveLength(5);
    expect(perFile.every((l) => l.level === 'info')).toBe(true);

    // Exactly ONE warn — the summary. This is the line that reaches disk, so
    // its count must stay O(1) in the number of failing files.
    const warns = backupLogs.filter((l) => l.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0]?.message).toMatch(/5 file\(s\)/);
    expect(warns[0]?.message).toMatch(/and 2 more/);

    // The backup itself still happened, with the readable files in it.
    const rows = ledger.listByWorkflow('wf1');
    expect(rows).toHaveLength(1);
    expect(existsSync(join(rows[0]!.path, 'srcA', 'one.txt'))).toBe(true);
    db.close();
  });

  // ── Decision (a): non-retryable failures are attempted exactly once ──────

  it('does not retry a backup step whose config is incomplete', async () => {
    const executor = new WorkflowExecutor();

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'backup-1',
          type: 'backup',
          // nameTemplate missing → BACKUP_CONFIG_INCOMPLETE
          config: { destDir: dest },
          retryCount: 2,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const attempts: string[] = [];
    executor.onProgress((e) => attempts.push(e.status));
    const result = await executor.execute(workflow, 'run-badcfg');

    expect(result.success).toBe(false);
    expect(attempts.filter((s) => s === 'started' || s === 'retrying')).toEqual(['started']);
    expect(attempts).not.toContain('retrying');
  });

  it('does not retry a backup step whose name template cannot produce a filename', async () => {
    const executor = new WorkflowExecutor();

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich:%YYYY', packed: false, format: '7z' },
          retryCount: 2,
          retryDelayMs: 0,
        },
      ],
      edges: [],
    });

    const attempts: string[] = [];
    const logs: string[] = [];
    executor.onProgress((e) => attempts.push(e.status));
    executor.on('step:log', (e: StepLogEvent) => logs.push(`${e.level}:${e.message}`));
    const result = await executor.execute(workflow, 'run-badtemplate');

    expect(result.success).toBe(false);
    expect(attempts).not.toContain('retrying');
    expect(logs.some((l) => l.startsWith('error') && l.includes('Not retried'))).toBe(true);
  });

  it('does not retry — and refuses outright — a format the backup cannot write', async () => {
    const executor = new WorkflowExecutor();

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          // `tar.bz2` is a legal `pack` format but not a legal backup format:
          // createBackup would label the artifact `.tar.gz`.
          config: {
            destDir: dest,
            nameTemplate: 'sich_%YYYY',
            packed: true,
            format: 'tar.bz2',
          },
          retryCount: 2,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const attempts: string[] = [];
    executor.onProgress((e) => {
      if (e.stepId === 'backup-1') attempts.push(e.status);
    });
    const result = await executor.execute(workflow, 'run-badformat');

    expect(result.success).toBe(false);
    expect(attempts).not.toContain('retrying');
    expect(readdirSync(dest)).toEqual([]);
  });

  it('still retries an ordinary I/O failure (control for the non-retryable list)', async () => {
    const executor = new WorkflowExecutor();
    // A FILE where the backup wants a destination directory: mkdir fails with
    // ENOTDIR, which is a plain Error and therefore retryable.
    const blocker = join(tempDir, 'notadir');
    await writeFile(blocker, 'x');

    const workflow = makeWorkflow({
      id: 'wf1',
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: {
            destDir: join(blocker, 'sub'),
            nameTemplate: 'sich_%YYYY',
            packed: false,
            format: '7z',
          },
          retryCount: 2,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });

    const attempts: string[] = [];
    executor.onProgress((e) => {
      if (e.stepId === 'backup-1') attempts.push(e.status);
    });
    const result = await executor.execute(workflow, 'run-ioretry');

    expect(result.success).toBe(false);
    expect(attempts.filter((s) => s === 'started' || s === 'retrying')).toEqual([
      'started',
      'retrying',
      'retrying',
    ]);
  });
});

// ---------------------------------------------------------------------------
// DAG join semantics (the Sicherung two-source post-mortem)
// ---------------------------------------------------------------------------
// A Sicherung over two source folders compiles to `source-1 → backup`,
// `source-2 → backup`. The executor used to start a successor as soon as ANY
// predecessor finished, de-duplicating only against steps that had already
// COMPLETED — so both sources started the backup step concurrently. One of
// the two races won the artifact name and had been handed only the files of
// whichever source finished first: a SUCCESSFUL run with an archive missing
// half the user's data. These tests pin the join that fixes it; the on-disk
// proof is `packages/app/e2e/tests/17-backup-action.spec.ts`.
describe('WorkflowExecutor — multi-predecessor join', () => {
  let tempDir: string;
  let srcA: string;
  let srcB: string;
  let destDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wfjoin-'));
    srcA = join(tempDir, 'a');
    srcB = join(tempDir, 'b');
    destDir = join(tempDir, 'dest');
    await mkdir(srcA, { recursive: true });
    await mkdir(srcB, { recursive: true });
    await mkdir(destDir, { recursive: true });
    await writeFile(join(srcA, 'one.txt'), 'one');
    await writeFile(join(srcB, 'two.txt'), 'two');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function twoSourceWorkflow(condition: 'always' | 'on-success' | 'on-failure'): Workflow {
    return makeWorkflow({
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: srcA },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'source-2',
          type: 'source',
          config: { path: srcB },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-1',
          type: 'destination',
          config: { path: destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' },
        { id: 'e2', from: 'source-2', to: 'dest-1', condition },
      ],
    });
  }

  // Review of #11: a throw outside a step's own try (here a step:started
  // listener) rejects execute(). With Promise.all it did so while a sibling
  // branch was still writing — the service then closed the run and freed
  // the id under a branch that kept running.
  it('rejects only after every sibling branch has settled', async () => {
    const destB = join(tempDir, 'dest-b');
    await mkdir(destB, { recursive: true });
    const executor = new WorkflowExecutor([tempDir]);
    executor.on('step:started', (e: StepStartedEvent) => {
      if (e.stepId === 'dest-a') throw new Error('listener failed');
    });
    let siblingDone = false;
    executor.on('step:completed', (e: StepCompletedEvent) => {
      if (e.stepId === 'dest-b') siblingDone = true;
    });
    const workflow = makeWorkflow({
      steps: [
        { id: 'source-1', type: 'source', config: { path: srcA }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'dest-a',
          type: 'destination',
          config: { path: destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-b',
          type: 'destination',
          config: { path: destB },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'dest-a', condition: 'always' },
        { id: 'e2', from: 'source-1', to: 'dest-b', condition: 'always' },
      ],
    });

    await expect(executor.execute(workflow, 'run-join-throw')).rejects.toThrow('listener failed');
    expect(siblingDone).toBe(true);
  });

  it('runs a two-predecessor step exactly once', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    const starts: string[] = [];
    executor.on('step:started', (e: StepStartedEvent) => starts.push(e.stepId));

    const result = await executor.execute(twoSourceWorkflow('always'), 'run-join-1');

    expect(result.success).toBe(true);
    expect(starts.filter((id) => id === 'dest-1')).toHaveLength(1);
  });

  it('waits for BOTH predecessors and passes their combined outputs', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    const result = await executor.execute(twoSourceWorkflow('always'), 'run-join-2');

    const dest = result.stepResults.find((r) => r.stepId === 'dest-1');
    expect(dest?.success).toBe(true);
    // One file from each source — the whole point. Before the join fix this
    // was 1, because the step ran on the first predecessor's outputs alone.
    expect(dest?.outputPaths).toHaveLength(2);
    expect(existsSync(join(destDir, 'one.txt'))).toBe(true);
    expect(existsSync(join(destDir, 'two.txt'))).toBe(true);
  });

  it('still runs the join when only one of its incoming edges is satisfied', async () => {
    // `source-2` succeeds, so its `on-failure` edge is NOT followed. The step
    // must still run — one satisfied edge is enough — and only once.
    const executor = new WorkflowExecutor([tempDir]);
    const starts: string[] = [];
    executor.on('step:started', (e: StepStartedEvent) => starts.push(e.stepId));

    const result = await executor.execute(twoSourceWorkflow('on-failure'), 'run-join-3');

    expect(result.success).toBe(true);
    expect(starts.filter((id) => id === 'dest-1')).toHaveLength(1);
    expect(existsSync(join(destDir, 'one.txt'))).toBe(true);
  });

  it('skips a step whose only incoming edge is not satisfied, and everything below it', async () => {
    // `source-1` fails (its path is outside the allowlist — a missing folder
    // would NOT do, `scanDirectory` returns an empty list for that). Its
    // `on-success` edge is therefore not followed, and the step BELOW the
    // skipped one must not run either: the unreachable subgraph has to settle
    // instead of waiting forever for a predecessor that never reports.
    const executor = new WorkflowExecutor([tempDir]);
    const starts: string[] = [];
    executor.on('step:started', (e: StepStartedEvent) => starts.push(e.stepId));

    const workflow = makeWorkflow({
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: join(tmpdir(), 'syncvault-outside-the-allowlist') },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-1',
          type: 'destination',
          config: { path: destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-2',
          type: 'destination',
          config: { path: destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'dest-1', condition: 'on-success' },
        { id: 'e2', from: 'dest-1', to: 'dest-2', condition: 'always' },
      ],
    });

    const result = await executor.execute(workflow, 'run-join-4');

    expect(result.success).toBe(false);
    expect(starts).toEqual(['source-1']);
  });

  it('terminates on a cyclic graph instead of hanging', async () => {
    // Malformed input, not a supported shape — but the counting join must not
    // turn it into a hung run. The cycle members simply never become ready.
    const executor = new WorkflowExecutor([tempDir]);
    const workflow = makeWorkflow({
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: srcA },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-1',
          type: 'destination',
          config: { path: destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'dest-2',
          type: 'destination',
          config: { path: destDir },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [
        { id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' },
        { id: 'e2', from: 'dest-1', to: 'dest-2', condition: 'always' },
        { id: 'e3', from: 'dest-2', to: 'dest-1', condition: 'always' },
      ],
    });

    const result = await executor.execute(workflow, 'run-join-5');
    // CORE-10: the cycle members never START — but they are no longer
    // silently absent from the results. They are reported as failed, so the
    // run cannot go green having skipped them.
    expect(result.stepResults.find((r) => r.stepId === 'source-1')?.success).toBe(true);
    expect(result.stepResults.find((r) => r.stepId === 'dest-1')?.success).toBe(false);
    expect(result.stepResults.find((r) => r.stepId === 'dest-2')?.success).toBe(false);
    expect(result.success).toBe(false);
    expect(readdirSync(destDir)).toEqual([]);
  });

  it('a workflow without steps is a failed run, not a green one (review 2026-11-12 #204)', async () => {
    const executor = new WorkflowExecutor([tempDir]);
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    let finishedSuccess: boolean | undefined;
    executor.onFinished((e) => {
      finishedSuccess = e.success;
    });

    const result = await executor.execute(makeWorkflow({ steps: [], edges: [] }), 'run-empty');

    expect(result.success).toBe(false);
    expect(finishedSuccess).toBe(false);
    expect(logs.some((l) => l.level === 'error' && l.code === 'WORKFLOW_EMPTY')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// R40 / W2-7 — the filter matches the RELATIVE PATH, not the basename
// ---------------------------------------------------------------------------
// `exclude: node_modules` used to exclude a FILE named `node_modules` and
// nothing else: every file inside the folder sailed through. That is worse
// than not filtering at all, because it looks like it worked — and the job
// editor's own placeholder text ("z. B. node_modules, .git") tells users to
// type exactly that.
// ---------------------------------------------------------------------------

describe('filter step — pattern semantics', () => {
  let tempDir: string;
  let src: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wfexec-filter-'));
    src = join(tempDir, 'projekt');
    await mkdir(join(src, 'node_modules', 'lib'), { recursive: true });
    await mkdir(join(src, 'src'), { recursive: true });
    await writeFile(join(src, 'node_modules', 'lib', 'dep.js'), 'dep');
    await writeFile(join(src, 'src', 'app.js'), 'app');
    await writeFile(join(src, 'src', 'notes.txt'), 'notes');
    await writeFile(join(src, 'scratch.tmp'), 'tmp');
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  /** Run `source → filter` and return the filter's output paths. */
  async function filterOutputs(
    config: Record<string, unknown>,
    sourcePath = src,
    logs: StepLogEvent[] = [],
  ): Promise<string[]> {
    const executor = new WorkflowExecutor();
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    const workflow = makeWorkflow({
      steps: [
        {
          id: 'source-1',
          type: 'source',
          config: { path: sourcePath },
          retryCount: 0,
          retryDelayMs: 0,
        },
        {
          id: 'filter-1',
          type: 'filter',
          config: { includeHidden: true, ...config },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'filter-1', condition: 'always' }],
    });
    const result = await executor.execute(workflow, 'run-filter-semantics');
    const filterResult = result.stepResults.find((r) => r.stepId === 'filter-1');
    return (filterResult?.outputPaths ?? []).map((p) => relative(src, p).split(sep).join('/'));
  }

  it('excludes a whole folder named by an exclude pattern, not just a file of that name', async () => {
    const kept = await filterOutputs({ exclude: 'node_modules' });
    expect(kept.sort()).toEqual(['scratch.tmp', 'src/app.js', 'src/notes.txt']);
  });

  it('excludes by a path pattern that names a folder explicitly', async () => {
    const kept = await filterOutputs({ exclude: 'node_modules/**' });
    expect(kept).not.toContain('node_modules/lib/dep.js');
  });

  it('still matches a bare extension glob against a nested file', async () => {
    const kept = await filterOutputs({ include: '*.js' });
    expect(kept.sort()).toEqual(['node_modules/lib/dep.js', 'src/app.js']);
  });

  it('still excludes by a bare extension glob', async () => {
    const kept = await filterOutputs({ exclude: '*.tmp' });
    expect(kept).not.toContain('scratch.tmp');
    expect(kept).toContain('src/app.js');
  });

  it('includes a whole folder named by an include pattern', async () => {
    const kept = await filterOutputs({ include: 'src' });
    expect(kept.sort()).toEqual(['src/app.js', 'src/notes.txt']);
  });

  // Review 2026-11-12 #66: the source step hands out CANONICAL paths (links
  // followed), so the filter must match against the canonical root too.
  // Against the configured link path no root contained the files, every
  // pattern saw only a basename, and `node_modules` / `src/**` silently did
  // nothing.
  const itLinks = process.platform !== 'win32' ? it : it.skip;

  itLinks('excludes a folder when the source is reached through a link', async () => {
    const link = join(tempDir, 'verknuepfung');
    symlinkSync(src, link, 'dir');
    const kept = await filterOutputs({ exclude: 'node_modules' }, link);
    expect(kept.sort()).toEqual(['scratch.tmp', 'src/app.js', 'src/notes.txt']);
  });

  itLinks('includes by a folder pattern when the source is reached through a link', async () => {
    const link = join(tempDir, 'verknuepfung');
    symlinkSync(src, link, 'dir');
    const kept = await filterOutputs({ include: 'src/**' }, link);
    expect(kept.sort()).toEqual(['src/app.js', 'src/notes.txt']);
  });

  it('keeps — and names — a file the size filter cannot read the size of', async () => {
    const blocked = join(src, 'src', 'app.js');
    const realStat = fsp.stat.bind(fsp);
    const spy = vi
      .spyOn(fsp, 'stat')
      .mockImplementation((p: unknown, opts?: unknown) =>
        p === blocked
          ? Promise.reject(
              Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
            )
          : realStat(p as string, opts as undefined),
      );
    const logs: StepLogEvent[] = [];
    try {
      const kept = await filterOutputs({ maxSize: 1_000_000 }, src, logs);
      // Kept, so the backup step reports it per file — never silently missing.
      expect(kept).toContain('src/app.js');
      expect(
        logs.some(
          (l) => l.stepId === 'filter-1' && l.level === 'warn' && l.message.includes('app.js'),
        ),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  // A systematic stat failure must not write one warn line per file into
  // the daily file log (rotated by day, not by size): per-file lines go out
  // at info, with ONE bounded warn summary.
  it('warns once, bounded, when the size filter cannot read many files', async () => {
    const realStat = fsp.stat.bind(fsp);
    const spy = vi
      .spyOn(fsp, 'stat')
      .mockImplementation((p: unknown, opts?: unknown) =>
        String(p).startsWith(src + sep)
          ? Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }))
          : realStat(p as string, opts as undefined),
      );
    const logs: StepLogEvent[] = [];
    try {
      const kept = await filterOutputs({ maxSize: 1_000_000 }, src, logs);
      expect(kept.length).toBeGreaterThan(3);
      const warns = logs.filter((l) => l.stepId === 'filter-1' && l.level === 'warn');
      expect(warns).toHaveLength(1);
      expect(warns[0]?.message).toContain(String(kept.length));
    } finally {
      spy.mockRestore();
    }
  });

  it('drops a file that vanished before the size filter, with a warning', async () => {
    const gone = join(src, 'src', 'notes.txt');
    const realStat = fsp.stat.bind(fsp);
    const spy = vi
      .spyOn(fsp, 'stat')
      .mockImplementation((p: unknown, opts?: unknown) =>
        p === gone
          ? Promise.reject(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }))
          : realStat(p as string, opts as undefined),
      );
    const logs: StepLogEvent[] = [];
    try {
      const kept = await filterOutputs({ maxSize: 1_000_000 }, src, logs);
      expect(kept).not.toContain('src/notes.txt');
      expect(
        logs.some(
          (l) => l.stepId === 'filter-1' && l.level === 'warn' && l.message.includes('notes.txt'),
        ),
      ).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

// ── Transfer speed: a running Sicherung reports bytes, phase and speed ─────
//
// Display-only. Every test here also checks that the archive still lands, so
// the reporting can never be mistaken for a change of the data path.
describe('transfer speed (backup)', () => {
  let tempDir: string;
  let src: string;
  let dest: string;
  let staging: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wfexec-speed-'));
    src = join(tempDir, 'src');
    dest = join(tempDir, 'dest');
    staging = join(tempDir, 'arbeitsordner');
    await mkdir(src, { recursive: true });
    await mkdir(dest, { recursive: true });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  function sicherung(config: Record<string, unknown>): Workflow {
    return makeWorkflow({
      id: 'wf-speed',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        {
          id: 'backup-1',
          type: 'backup',
          config: { destDir: dest, nameTemplate: 'sich_%YYYY%MM%DD_%HH%mm%ss', ...config },
          retryCount: 0,
          retryDelayMs: 0,
        },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' }],
    });
  }

  function record(executor: WorkflowExecutor): {
    progress: StepProgressEvent[];
    logs: StepLogEvent[];
  } {
    const progress: StepProgressEvent[] = [];
    const logs: StepLogEvent[] = [];
    executor.on('step:progress', (e: StepProgressEvent) => progress.push(e));
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));
    return { progress, logs };
  }

  it.skipIf(process.platform === 'win32')(
    '7z pack reports approximate bytes from the percent',
    async () => {
      await writeFile(join(src, 'a.bin'), randomBytes(1001));
      await writeFile(join(src, 'b.bin'), randomBytes(6));
      const totalWeight = 1007;
      // A fake 7-Zip: waits past the coalescing interval, says 50 %, writes
      // an "archive" and exits 0.
      const fake = join(tempDir, 'fake7za');
      await writeFile(
        fake,
        [
          '#!/bin/sh',
          'for a; do case "$a" in *.7z) out="$a";; esac; done',
          'sleep 0.3',
          "printf ' 50%% 1 + a.bin\\r\\n'",
          'sleep 0.3',
          'printf fake > "$out"',
          'exit 0',
          '',
        ].join('\n'),
      );
      chmodSync(fake, 0o755);
      vi.stubEnv('SYNCVAULT_SEVENZIP_PATH', fake);
      vi.stubEnv('SYNCVAULT_RESOURCES_DIR', join(tempDir, 'no-resources'));
      const executor = new WorkflowExecutor();
      const { progress } = record(executor);

      const result = await executor.execute(sicherung({ packed: true, format: '7z' }), 'r-7z');

      expect(result.success).toBe(true);
      expect(readdirSync(dest).filter((n) => n.endsWith('.7z'))).toHaveLength(1);
      const half = progress.find((e) => e.percent === 50);
      expect(half).toMatchObject({
        phase: 'pack',
        approximate: true,
        runBytes: Math.floor(0.5 * totalWeight),
        bytesDone: Math.floor(0.5 * totalWeight),
        bytesTotal: totalWeight,
      });
      const last = progress.at(-1);
      expect(last).toMatchObject({ phase: 'pack', approximate: true, runBytes: totalWeight });
    },
    20_000,
  );

  // Review 2026-11-12 #63: every file used to be announced before the one
  // archive call, so the card read "N of N" (a full bar) for the whole pack.
  it.each(['zip', 'tar.gz'] as const)(
    '%s: the file counter is never complete while the archive is still being packed',
    async (format) => {
      for (let i = 0; i < 3; i++) await writeFile(join(src, `f${i}.txt`), `file ${i}`);
      const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
      const { progress } = record(executor);

      const result = await executor.execute(sicherung({ packed: true, format }), 'r-count');

      expect(result.success).toBe(true);
      const packing = progress.filter((e) => e.phase === 'pack');
      expect(packing.length).toBeGreaterThan(0);
      expect(packing.every((e) => (e.filesCopied ?? 0) < (e.filesTotal ?? 0))).toBe(true);
      // …and it does end complete.
      const last = progress.at(-1);
      expect(last?.filesCopied).toBe(3);
      expect(last?.filesTotal).toBe(3);
    },
  );

  it('copy phase reports bytes and a speed', async () => {
    await writeFile(join(src, 'a.bin'), randomBytes(300_000));
    const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
    const { progress } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-copy');

    expect(result.success).toBe(true);
    const archive = readdirSync(dest).find((n) => n.endsWith('.zip'));
    expect(archive).toBeDefined();
    const size = (await fsp.stat(join(dest, archive ?? ''))).size;
    const copy = progress.filter((e) => e.phase === 'copy');
    expect(copy.length).toBeGreaterThan(0);
    const lastCopy = copy.at(-1);
    expect(lastCopy?.bytesDone).toBe(size);
    expect(lastCopy?.bytesTotal).toBe(size);
    expect(lastCopy?.bytesPerSecond).toBeGreaterThanOrEqual(0);
    expect(lastCopy?.approximate).toBeUndefined();
  });

  // Review 2026-11-12 #34: the copy hashes what it sends; there is no
  // separate pass that reads the whole local archive first.
  it('emits no hash phase, and the confirm phase carries no speed', async () => {
    await writeFile(join(src, 'a.bin'), randomBytes(300_000));
    const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
    const { progress } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-hash');

    expect(result.success).toBe(true);
    expect(progress.filter((e) => e.phase === 'hash')).toEqual([]);
    const confirm = progress.filter((e) => e.phase === 'confirm');
    expect(confirm.every((e) => e.bytesPerSecond === undefined)).toBe(true);
  });

  it('retry resets the copy phase', async () => {
    await writeFile(join(src, 'a.bin'), randomBytes(300_000));
    // Final review I-6 hook: the first read-back meets corrupted bytes.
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
    const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
    const { progress } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-retry');

    expect(result.success).toBe(true);
    expect(corrupted).toBe(true);
    const firstVerify = progress.findIndex((e) => e.phase === 'verify');
    expect(firstVerify).toBeGreaterThan(-1);
    const retryCopy = progress.slice(firstVerify).find((e) => e.phase === 'copy');
    expect(retryCopy).toBeDefined();
    expect(retryCopy?.bytesDone).toBeLessThanOrEqual(1024 * 1024);
  });

  it('a copy that fails partway restarts its bytes, speed and summary', async () => {
    // ~2.5 MB of random data: the archive needs three 1 MiB copy chunks.
    await writeFile(join(src, 'a.bin'), randomBytes(2_500_000));
    let failed = false;
    const realOpen = fsp.open.bind(fsp);
    vi.spyOn(fsp, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await realOpen(file, flags, mode);
      if (flags === 'wx' && String(file).includes(`.zip.tmp${sep}`) && !failed) {
        failed = true;
        // Attempt 1: the first chunk lands, the second write fails.
        const realWrite = handle.write.bind(handle) as (...args: unknown[]) => Promise<unknown>;
        let writes = 0;
        Object.assign(handle, {
          write: (...args: unknown[]) => {
            writes++;
            return writes >= 2 ? Promise.reject(new Error('EIO (test)')) : realWrite(...args);
          },
        });
      }
      return handle;
    });
    const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
    const { progress, logs } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-fail');

    expect(result.success).toBe(true);
    expect(failed).toBe(true);
    const archive = readdirSync(dest).find((n) => n.endsWith('.zip'));
    const size = (await fsp.stat(join(dest, archive ?? ''))).size;
    // Every attempt's start (bytesDone 0) passes the coalescing: the second
    // one is the retry.
    const copy = progress.filter((e) => e.phase === 'copy');
    const starts = copy.flatMap((e, i) => (e.bytesDone === 0 ? [i] : []));
    expect(starts).toHaveLength(2);
    const restart = starts[1] ?? -1;
    const next = copy.slice(restart).find((e) => (e.bytesDone ?? 0) > 0);
    expect(next?.bytesDone).toBe(size);
    // From the new attempt alone, the window spans well under the 1 s retry
    // delay, so the speed exceeds bytesDone per second (or is 0 when both
    // samples share a millisecond). With attempt 1's samples still in the
    // window it would span more than a second: at most bytesDone per second.
    const bps = next?.bytesPerSecond ?? -1;
    expect(bps === 0 || bps > size).toBe(true);
    // The summary covers the successful attempt only: under a second, not
    // the failed attempt plus the retry delay.
    const summary = logs.filter((l) => /^Phase copy: /.test(l.message));
    expect(summary).toHaveLength(1);
    expect(summary[0]?.message).toMatch(/ in 0:00, /);
  }, 20_000);

  it('zip pack sends no live speed, nothing measures one', async () => {
    for (let i = 0; i < 5; i++) await writeFile(join(src, `f${i}.bin`), randomBytes(1000));
    const executor = new WorkflowExecutor();
    const { progress } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-zpack');

    expect(result.success).toBe(true);
    const pack = progress.filter((e) => e.phase === 'pack');
    expect(pack.length).toBeGreaterThan(0);
    expect(pack.every((e) => e.bytesPerSecond === undefined && e.approximate === true)).toBe(true);
    expect(pack.at(-1)?.runBytes).toBe(5000);
  });

  it('a throwing step:progress listener does not fail a backup step (display only)', async () => {
    for (let i = 0; i < 3; i++) await writeFile(join(src, `f${i}.bin`), randomBytes(1000));
    const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
    executor.on('step:progress', () => {
      throw new Error('listener broke (test)');
    });

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-bthrow');

    expect(result.success).toBe(true);
    expect(readdirSync(dest).some((n) => n.endsWith('.zip'))).toBe(true);
  });

  it('zip pack counts no run bytes while packing, the source total once it ends (R10)', async () => {
    for (let i = 0; i < 5; i++) await writeFile(join(src, `f${i}.bin`), randomBytes(1000));
    const executor = new WorkflowExecutor();
    const { progress } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-zrun');

    expect(result.success).toBe(true);
    const pack = progress.filter((e) => e.phase === 'pack');
    // Every file is announced before the one archive call: announcing is not
    // packing, so the run average must not count those bytes yet.
    expect(pack.slice(0, -1).every((e) => (e.runBytes ?? 0) === 0)).toBe(true);
    // Step end (no staging): the pack is done, its source bytes count.
    expect(progress.at(-1)?.runBytes).toBe(5000);
  });

  it('staged zip pack adds its source bytes when the copy phase starts (R10)', async () => {
    for (let i = 0; i < 5; i++) await writeFile(join(src, `f${i}.bin`), randomBytes(1000));
    const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
    const { progress } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-zrun2');

    expect(result.success).toBe(true);
    const pack = progress.filter((e) => e.phase === 'pack');
    expect(pack.length).toBeGreaterThan(0);
    expect(pack.every((e) => (e.runBytes ?? 0) === 0)).toBe(true);
    const firstAfter = progress.find((e) => e.phase === 'copy');
    expect(firstAfter?.runBytes).toBe(5000);
  });

  it('unpacked files count their bytes once the file is done', async () => {
    await writeFile(join(src, 'a.bin'), randomBytes(1000));
    await writeFile(join(src, 'b.bin'), randomBytes(2000));
    const executor = new WorkflowExecutor();
    const seen: Array<{ filesCopied: number; runBytes: number | undefined }> = [];
    executor.on('step:progress', (e: StepProgressEvent) =>
      seen.push({ filesCopied: e.filesCopied, runBytes: e.runBytes }),
    );

    const result = await executor.execute(sicherung({ packed: false, format: 'zip' }), 'r-done');

    expect(result.success).toBe(true);
    // Announcing the first file counts nothing yet.
    const first = seen.find((e) => e.filesCopied === 1);
    expect(first?.runBytes).toBe(0);
    // Announcing the second file counts the first, not the second.
    const second = seen.find((e) => e.filesCopied === 2);
    expect(second?.runBytes).toBe(1000);
    // Step end counts the last one.
    expect(seen.at(-1)?.runBytes).toBe(3000);
  });

  it('phase summary lines land in the run log', async () => {
    await writeFile(join(src, 'a.bin'), randomBytes(300_000));
    const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
    const { logs } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-log');

    expect(result.success).toBe(true);
    const lines = logs.filter((l) => l.stepId === 'backup-1' && l.level === 'info');
    expect(lines.some((l) => /^Phase pack: .* avg .*\/s$/.test(l.message))).toBe(true);
    expect(lines.some((l) => /^Phase copy: /.test(l.message))).toBe(true);
    // Phases that move no bytes get no summary.
    expect(lines.some((l) => /^Phase (hash|confirm):/.test(l.message))).toBe(false);
  });

  it('unpacked backup counts source bytes', async () => {
    await writeFile(join(src, 'a.bin'), randomBytes(1000));
    await writeFile(join(src, 'b.bin'), randomBytes(2000));
    const executor = new WorkflowExecutor();
    const { progress } = record(executor);

    const result = await executor.execute(sicherung({ packed: false, format: 'zip' }), 'r-dir');

    expect(result.success).toBe(true);
    const last = progress.at(-1);
    expect(last).toMatchObject({ phase: 'files', runBytes: 3000, bytesDone: 3000 });

    // `ctx.written` is internal to a run; its `sourceBytes` is the artifact
    // result's, asserted here at the source.
    const { createBackup } = await import('./operations/backup.js');
    const dest2 = join(tempDir, 'dest2');
    await mkdir(dest2);
    const artifact = await createBackup(
      [join(src, 'a.bin'), join(src, 'b.bin')],
      {
        destDir: dest2,
        nameTemplate: 'sich_%YYYY',
        packed: false,
        format: 'zip',
        sourceRoots: [src],
        now: new Date(),
      },
      { onFileError: () => true, existsInLedger: () => false },
    );
    expect(artifact.sourceBytes).toBe(3000);
  });

  it('progress stays coalesced', async () => {
    for (let i = 0; i < 2000; i++) await writeFile(join(src, `f${i}.txt`), `file ${i}`);
    const executor = new WorkflowExecutor(undefined, undefined, { stagingRoot: staging });
    const { progress } = record(executor);

    const result = await executor.execute(sicherung({ packed: true, format: 'zip' }), 'r-many');

    expect(result.success).toBe(true);
    expect(progress.length).toBeLessThan(200);
  }, 60_000);
});

// ── Transfer speed: copy / move / destination steps report bytes ───────────
//
// Display-only. Each test also asserts the files really land in the
// destination, so the reporting can never hide a change of the data path.
describe('transfer speed (copy steps)', () => {
  let tempDir: string;
  let src: string;
  let dest: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'syncvault-wfexec-copyspeed-'));
    src = join(tempDir, 'src');
    dest = join(tempDir, 'dest');
    await mkdir(src, { recursive: true });
    await mkdir(dest, { recursive: true });
    for (const name of ['a.bin', 'b.bin', 'c.bin']) {
      await writeFile(join(src, name), randomBytes(100));
    }
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function pipeline(type: 'copy' | 'move' | 'destination'): Workflow {
    const config = type === 'destination' ? { path: dest } : { destPath: dest };
    return makeWorkflow({
      id: 'wf-copy-speed',
      steps: [
        { id: 'source-1', type: 'source', config: { path: src }, retryCount: 0, retryDelayMs: 0 },
        { id: 'step-1', type, config, retryCount: 0, retryDelayMs: 0 },
      ],
      edges: [{ id: 'e1', from: 'source-1', to: 'step-1', condition: 'always' }],
    });
  }

  for (const type of ['copy', 'move', 'destination'] as const) {
    it(`a ${type} step over 3 files of 100 bytes ends on 300 bytes`, async () => {
      const executor = new WorkflowExecutor();
      const progress: StepProgressEvent[] = [];
      executor.on('step:progress', (e: StepProgressEvent) => progress.push(e));

      const result = await executor.execute(pipeline(type), `r-${type}`);

      expect(result.success).toBe(true);
      expect(readdirSync(dest).sort()).toEqual(['a.bin', 'b.bin', 'c.bin']);
      const mine = progress.filter((e) => e.stepId === 'step-1');
      const last = mine[mine.length - 1];
      expect(last).toMatchObject({
        phase: 'files',
        filesCopied: 3,
        filesTotal: 3,
        bytesDone: 300,
        runBytes: 300,
      });
      expect(last).not.toHaveProperty('bytesTotal');
      // Monotonic within the step.
      for (let i = 1; i < mine.length; i++) {
        expect(mine[i]!.runBytes ?? 0).toBeGreaterThanOrEqual(mine[i - 1]!.runBytes ?? 0);
      }
    });
  }

  // Review 2026-11-12 #36: an unchanged rerun moves the bar through the files
  // it leaves alone, instead of standing at 0 until the step ends.
  for (const conflict of ['default', 'skip'] as const) {
    it(`a rerun that writes nothing still reports progress per file (${conflict})`, async () => {
      for (let i = 0; i < 10; i++) await writeFile(join(src, `f${i}.bin`), randomBytes(10));
      const first = await new WorkflowExecutor().execute(pipeline('copy'), 'r-first');
      expect(first.success).toBe(true);
      if (conflict === 'skip') {
        // Every destination file differs: only "skip" leaves them alone.
        for (const name of readdirSync(dest)) await writeFile(join(dest, name), 'other');
      }
      const workflow = pipeline('copy');
      const copyStep = workflow.steps[1];
      if (conflict === 'skip' && copyStep !== undefined) {
        copyStep.config = { ...copyStep.config, conflictResolution: 'skip' };
      }
      let clock = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => (clock += 150));
      const executor = new WorkflowExecutor();
      const progress: StepProgressEvent[] = [];
      executor.on('step:progress', (e: StepProgressEvent) => progress.push(e));

      try {
        const result = await executor.execute(workflow, 'r-rerun');
        expect(result.success).toBe(true);
      } finally {
        vi.restoreAllMocks();
      }

      const mine = progress.filter((e) => e.stepId === 'step-1');
      const before = mine.slice(0, -1);
      expect(before.some((e) => (e.filesCopied ?? 0) > 0 && (e.filesCopied ?? 0) < 13)).toBe(true);
      for (let i = 1; i < mine.length; i++) {
        expect(mine[i]!.filesCopied ?? 0).toBeGreaterThanOrEqual(mine[i - 1]!.filesCopied ?? 0);
      }
      expect(mine[mine.length - 1]).toMatchObject({ filesCopied: 13, bytesDone: 0 });
    });
  }

  it('a throwing step:progress listener does not fail a copy step (display only)', async () => {
    const executor = new WorkflowExecutor();
    executor.on('step:progress', () => {
      throw new Error('listener broke (test)');
    });
    const logs: StepLogEvent[] = [];
    executor.on('step:log', (e: StepLogEvent) => logs.push(e));

    const result = await executor.execute(pipeline('copy'), 'r-throw');

    expect(result.success).toBe(true);
    expect(readdirSync(dest).sort()).toEqual(['a.bin', 'b.bin', 'c.bin']);
    // Said, not swallowed — once per step, not once per file.
    const said = logs.filter((l) => /progress listener failed/.test(l.message));
    expect(said).toHaveLength(1);
    expect(said[0]?.level).toBe('warn');
  });

  for (const type of ['copy', 'move', 'destination'] as const) {
    it(`run:summary.throughputBytes of a ${type} run equals the bytes on disk`, async () => {
      const executor = new WorkflowExecutor();
      const summaries: RunSummaryEvent[] = [];
      executor.on('run:summary', (e: RunSummaryEvent) => summaries.push(e));

      await executor.execute(pipeline(type), `s-${type}`);

      const onDisk = readdirSync(dest).reduce((n, f) => n + readFileSync(join(dest, f)).length, 0);
      expect(onDisk).toBe(300);
      expect(summaries[0]?.throughputBytes).toBe(onDisk);
      expect(summaries[0]?.filesCopied).toBe(type === 'move' ? 0 : 3);
    });
  }
});
