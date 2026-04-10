// ---------------------------------------------------------------------------
// SyncVault — Workflow Executor
// ---------------------------------------------------------------------------
// Executes a Workflow DAG: topological traversal, conditional edges,
// per-step retry logic, and progress events.
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { minimatch } from 'minimatch';
import type {
  Workflow,
  WorkflowStep,
  StepResult,
  WorkflowRunResult,
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from './workflow-types.js';
import { copyFiles } from './operations/copy.js';
import { moveFiles } from './operations/move.js';
import { deleteFilesConditionally } from './operations/delete-condition.js';
import { packFiles } from './operations/pack.js';
import type { PackFormat } from './operations/pack.js';
import { resolveSafePath } from '../models/file-path-policy.js';

// ── Event types ────────────────────────────────────────────────────────────

export interface WorkflowProgressEvent {
  workflowId: string;
  stepId: string;
  stepType: string;
  status: 'started' | 'success' | 'failed' | 'retrying';
  attempt: number;
}

export interface WorkflowFinishedEvent {
  workflowId: string;
  success: boolean;
  stepResults: StepResult[];
}

export interface WorkflowExecutorEvents {
  progress: (event: WorkflowProgressEvent) => void;
  finished: (event: WorkflowFinishedEvent) => void;
  'step:started': (event: StepStartedEvent) => void;
  'step:progress': (event: StepProgressEvent) => void;
  'step:completed': (event: StepCompletedEvent) => void;
  'step:log': (event: StepLogEvent) => void;
  'run:summary': (event: RunSummaryEvent) => void;
}

// ── Executor ──────────────────────────────────────────────────────────────

export class WorkflowExecutor extends EventEmitter {
  /** Internal tracking for step durations (stepId -> { start, end }) */
  private stepTimings: Map<string, { start: number; end: number }> = new Map();

  /**
   * Optional allowlist of root directories passed through to `resolveSafePath()`.
   * - undefined (default): structural checks only (no allowlist)
   * - [] (empty): reject all paths
   * - [...roots]: only allow paths inside one of the roots
   */
  constructor(private readonly allowedRoots?: string[]) {
    super();
  }

  emitProgress(data: WorkflowProgressEvent): void {
    this.emit('progress', data);
  }

  emitFinished(data: WorkflowFinishedEvent): void {
    this.emit('finished', data);
  }

  onProgress(listener: (data: WorkflowProgressEvent) => void): this {
    return this.on('progress', listener as (...args: unknown[]) => void);
  }

  onFinished(listener: (data: WorkflowFinishedEvent) => void): this {
    return this.on('finished', listener as (...args: unknown[]) => void);
  }

  async execute(workflow: Workflow, runId: string = ''): Promise<WorkflowRunResult> {
    const startedAt = Date.now();
    const stepResults = new Map<string, StepResult>();
    // Map from step ID to list of output paths it produced
    const stepOutputs = new Map<string, string[]>();

    // Find root steps (no incoming edges)
    const incomingEdges = new Set(workflow.edges.map((e) => e.to));
    const rootSteps = workflow.steps.filter((s) => !incomingEdges.has(s.id));

    // Execute all roots and propagate through the DAG
    await this.executeSteps(rootSteps, workflow, stepResults, stepOutputs, runId);

    const results = Array.from(stepResults.values());
    const success = results.every((r) => r.success);
    const finishedAt = Date.now();

    this.emitFinished({ workflowId: workflow.id, success, stepResults: results });

    // Emit run:summary
    if (runId) {
      // Gather aggregate stats from step outputs
      let filesScanned = 0;
      let filesCopied = 0;
      let skipped = 0;
      const errorCount = results.filter((r) => !r.success).length;

      // Count outputs per step type for rough stats
      for (const step of workflow.steps) {
        const stepResult = stepResults.get(step.id);
        const outputCount = stepOutputs.get(step.id)?.length ?? 0;
        if (step.type === 'source') {
          filesScanned += outputCount;
        } else if (step.type === 'copy' || step.type === 'destination') {
          filesCopied += outputCount;
        } else if (step.type === 'filter') {
          // Files removed by filtering are "skipped"
          const inEdges = workflow.edges.filter((e) => e.to === step.id);
          let inputCount = 0;
          for (const edge of inEdges) {
            inputCount += stepOutputs.get(edge.from)?.length ?? 0;
          }
          skipped += Math.max(0, inputCount - outputCount);
        }
        // If step failed and had no result, skip timing
        if (!stepResult) continue;
      }

      const summaryStepResults: RunSummaryEvent['stepResults'] = [];
      for (const step of workflow.steps) {
        const sr = stepResults.get(step.id);
        if (!sr) continue;
        const timing = this.stepTimings.get(step.id);
        const durationMs = timing ? timing.end - timing.start : 0;
        summaryStepResults.push({
          stepId: step.id,
          stepType: step.type,
          status: sr.success ? 'success' : 'error',
          durationMs,
        });
      }

      this.emit('run:summary', {
        runId,
        workflowId: workflow.id,
        success,
        durationMs: finishedAt - startedAt,
        filesScanned,
        filesCopied,
        bytesTransferred: 0, // Not tracked at this level
        errors: errorCount,
        skipped,
        stepResults: summaryStepResults,
      } satisfies RunSummaryEvent);
    }

    return { workflowId: workflow.id, success, stepResults: results, startedAt, finishedAt };
  }

  private async executeSteps(
    steps: WorkflowStep[],
    workflow: Workflow,
    results: Map<string, StepResult>,
    outputs: Map<string, string[]>,
    runId: string,
  ): Promise<void> {
    // Execute steps in parallel within the same "level"
    await Promise.all(
      steps.map((step) => this.executeStep(step, workflow, results, outputs, runId)),
    );
  }

  private async executeStep(
    step: WorkflowStep,
    workflow: Workflow,
    results: Map<string, StepResult>,
    outputs: Map<string, string[]>,
    runId: string,
  ): Promise<void> {
    const stepStartTime = Date.now();
    this.stepTimings.set(step.id, { start: stepStartTime, end: stepStartTime });

    // Emit step:started before the retry loop
    if (runId) {
      const stepIndex = workflow.steps.indexOf(step);
      this.emit('step:started', {
        runId,
        workflowId: workflow.id,
        stepId: step.id,
        stepType: step.type,
        stepIndex,
        totalSteps: workflow.steps.length,
      } satisfies StepStartedEvent);
    }

    // Collect input paths from predecessor steps
    const inEdges = workflow.edges.filter((e) => e.to === step.id);
    const inputPaths: string[] = [];
    for (const edge of inEdges) {
      const predOutputs = outputs.get(edge.from) ?? [];
      inputPaths.push(...predOutputs);
    }

    let attempt = 0;
    const maxAttempts = step.retryCount + 1;

    while (attempt < maxAttempts) {
      attempt++;
      this.emitProgress({
        workflowId: workflow.id,
        stepId: step.id,
        stepType: step.type,
        status: attempt === 1 ? 'started' : 'retrying',
        attempt,
      });

      try {
        const outputPaths = await this.runStep(step, inputPaths, workflow, runId);
        outputs.set(step.id, outputPaths);
        results.set(step.id, { stepId: step.id, success: true, outputPaths });
        this.stepTimings.set(step.id, { start: stepStartTime, end: Date.now() });

        this.emitProgress({
          workflowId: workflow.id,
          stepId: step.id,
          stepType: step.type,
          status: 'success',
          attempt,
        });

        // Emit step:completed with success
        if (runId) {
          this.emit('step:completed', {
            runId,
            stepId: step.id,
            status: 'success',
            durationMs: Date.now() - stepStartTime,
          } satisfies StepCompletedEvent);
        }

        // Follow outgoing edges on success
        await this.followEdges(step.id, true, workflow, results, outputs, runId);
        return;
      } catch (err) {
        if (attempt >= maxAttempts) {
          const error = err instanceof Error ? err.message : String(err);
          results.set(step.id, { stepId: step.id, success: false, error });
          this.stepTimings.set(step.id, { start: stepStartTime, end: Date.now() });

          this.emitProgress({
            workflowId: workflow.id,
            stepId: step.id,
            stepType: step.type,
            status: 'failed',
            attempt,
          });

          // Emit step:completed with error
          if (runId) {
            this.emit('step:completed', {
              runId,
              stepId: step.id,
              status: 'error',
              durationMs: Date.now() - stepStartTime,
              error,
            } satisfies StepCompletedEvent);
          }

          // Follow outgoing edges on failure
          await this.followEdges(step.id, false, workflow, results, outputs, runId);
          return;
        }

        // Wait before retrying
        await sleep(step.retryDelayMs);
      }
    }
  }

  private async followEdges(
    fromStepId: string,
    success: boolean,
    workflow: Workflow,
    results: Map<string, StepResult>,
    outputs: Map<string, string[]>,
    runId: string,
  ): Promise<void> {
    const outEdges = workflow.edges.filter((e) => {
      if (e.from !== fromStepId) return false;
      if (e.condition === 'always') return true;
      if (e.condition === 'on-success') return success;
      if (e.condition === 'on-failure') return !success;
      return false;
    });

    const nextSteps = outEdges
      .map((e) => workflow.steps.find((s) => s.id === e.to))
      .filter((s): s is WorkflowStep => s !== undefined)
      // Skip steps already executed (handles diamond shapes)
      .filter((s) => !results.has(s.id));

    if (nextSteps.length > 0) {
      await this.executeSteps(nextSteps, workflow, results, outputs, runId);
    }
  }

  /**
   * Resolve destination path for an action step by looking at the successor
   * destination node in the DAG.  Falls back to the step's own `destPath` config
   * for backward compatibility with older workflows.
   */
  private resolveDestPath(step: WorkflowStep, workflow: Workflow): string {
    // 1. Check step's own config (legacy / migration)
    const own = cfgStr(step.config['destPath']);
    if (own) return own;

    // 2. Walk outgoing edges to find a successor destination step
    const outEdges = workflow.edges.filter((e) => e.from === step.id);
    for (const edge of outEdges) {
      const successor = workflow.steps.find((s) => s.id === edge.to);
      if (successor && successor.type === 'destination') {
        const destPath = cfgStr(successor.config['path']);
        if (destPath) return destPath;
      }
    }

    return '';
  }

  /** Emit a step:log event. */
  private emitStepLog(
    runId: string,
    stepId: string,
    message: string,
    level: 'info' | 'warn' | 'error' = 'info',
  ): void {
    if (!runId) return;
    this.emit('step:log', {
      runId,
      stepId,
      timestamp: Date.now(),
      message,
      level,
    } satisfies StepLogEvent);
  }

  private async runStep(
    step: WorkflowStep,
    inputPaths: string[],
    workflow: Workflow,
    runId: string,
  ): Promise<string[]> {
    const cfg = step.config;

    switch (step.type) {
      case 'source': {
        const sourcePath = cfgStr(cfg['path'] ?? cfg['localPath']);
        if (!sourcePath) return [];
        // SEC-C2: validate source path before any I/O
        const safeSourcePath = resolveSafePath(sourcePath, { allowedRoots: this.allowedRoots });
        this.emitStepLog(runId, step.id, `Scanning source directory: ${safeSourcePath}`);
        const files = await scanDirectory(safeSourcePath);
        this.emitStepLog(runId, step.id, `Found ${files.length} file(s) in source`);
        return files;
      }

      case 'copy': {
        const destPath = this.resolveDestPath(step, workflow);
        if (!destPath || inputPaths.length === 0) return inputPaths;
        // SEC-C2: validate destination path and all input paths
        const safeDest = resolveSafePath(destPath, { allowedRoots: this.allowedRoots });
        const safeInputs = inputPaths.map((p) =>
          resolveSafePath(p, { allowedRoots: this.allowedRoots }),
        );
        this.emitStepLog(runId, step.id, `Copying ${safeInputs.length} file(s) to ${safeDest}`);
        const result = await copyFiles(safeInputs, safeDest);
        this.emitStepLog(runId, step.id, `Copied ${result.length} file(s)`);
        return result;
      }

      case 'move': {
        const destPath = this.resolveDestPath(step, workflow);
        if (!destPath || inputPaths.length === 0) return inputPaths;
        // SEC-C2: validate destination path and all input paths
        const safeDest = resolveSafePath(destPath, { allowedRoots: this.allowedRoots });
        const safeInputs = inputPaths.map((p) =>
          resolveSafePath(p, { allowedRoots: this.allowedRoots }),
        );
        this.emitStepLog(runId, step.id, `Moving ${safeInputs.length} file(s) to ${safeDest}`);
        const result = await moveFiles(safeInputs, safeDest);
        this.emitStepLog(runId, step.id, `Moved ${result.length} file(s)`);
        return result;
      }

      case 'delete': {
        this.emitStepLog(runId, step.id, `Deleting ${inputPaths.length} file(s)`);
        for (const p of inputPaths) {
          // SEC-C2: validate each path before deletion — never delete an unsafe path
          const safe = resolveSafePath(p, { allowedRoots: this.allowedRoots });
          await fs.unlink(safe).catch(() => undefined);
        }
        this.emitStepLog(runId, step.id, `Deleted ${inputPaths.length} file(s)`);
        return [];
      }

      case 'delete-condition': {
        this.emitStepLog(
          runId,
          step.id,
          `Applying conditional delete on ${inputPaths.length} file(s)`,
        );
        await deleteFilesConditionally(inputPaths, {
          olderThanDays:
            typeof cfg['olderThanDays'] === 'number' ? cfg['olderThanDays'] : undefined,
          largerThanKb: typeof cfg['largerThanKb'] === 'number' ? cfg['largerThanKb'] : undefined,
          nameRegex: typeof cfg['nameRegex'] === 'string' ? cfg['nameRegex'] : undefined,
        });
        const remaining: string[] = [];
        for (const p of inputPaths) {
          const exists = await fs
            .access(p)
            .then(() => true)
            .catch(() => false);
          if (exists) remaining.push(p);
        }
        this.emitStepLog(
          runId,
          step.id,
          `${inputPaths.length - remaining.length} file(s) deleted, ${remaining.length} remaining`,
        );
        return remaining;
      }

      case 'pack': {
        const destPath = this.resolveDestPath(step, workflow);
        const outputName = cfgStr(cfg['outputName']) || 'archive';
        const format = (typeof cfg['format'] === 'string' ? cfg['format'] : 'zip') as PackFormat;
        if (!destPath || inputPaths.length === 0) return inputPaths;
        // SEC-C2: validate destination path and all input paths
        const safeDest = resolveSafePath(destPath, { allowedRoots: this.allowedRoots });
        const safeInputs = inputPaths.map((p) =>
          resolveSafePath(p, { allowedRoots: this.allowedRoots }),
        );
        this.emitStepLog(runId, step.id, `Packing ${safeInputs.length} file(s) as ${format}`);
        const archivePath = await packFiles(safeInputs, {
          format,
          outputName,
          destDir: safeDest,
        });
        this.emitStepLog(runId, step.id, `Created archive: ${archivePath}`);
        return [archivePath];
      }

      case 'filter': {
        this.emitStepLog(runId, step.id, `Filtering ${inputPaths.length} file(s)`);
        let filtered = [...inputPaths];

        // Include patterns (comma-separated globs)
        const includeRaw = cfgStr(cfg['include']);
        if (includeRaw) {
          const patterns = includeRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (patterns.length > 0) {
            filtered = filtered.filter((p) => {
              const basename = path.basename(p);
              return patterns.some((pat) => minimatch(basename, pat, { nocase: true }));
            });
          }
        }

        // Exclude patterns
        const excludeRaw = cfgStr(cfg['exclude']);
        if (excludeRaw) {
          const patterns = excludeRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (patterns.length > 0) {
            filtered = filtered.filter((p) => {
              const basename = path.basename(p);
              return !patterns.some((pat) => minimatch(basename, pat, { nocase: true }));
            });
          }
        }

        // Size filters
        const minSize = typeof cfg['minSize'] === 'number' ? cfg['minSize'] : undefined;
        const maxSize = typeof cfg['maxSize'] === 'number' ? cfg['maxSize'] : undefined;
        if (minSize !== undefined || maxSize !== undefined) {
          const sizeFiltered: string[] = [];
          for (const p of filtered) {
            try {
              const stat = await fs.stat(p);
              if (minSize !== undefined && stat.size < minSize) continue;
              if (maxSize !== undefined && stat.size > maxSize) continue;
              sizeFiltered.push(p);
            } catch {
              // Skip inaccessible files
            }
          }
          filtered = sizeFiltered;
        }

        // Hidden files filter
        const includeHidden = Boolean(cfg['includeHidden']);
        if (!includeHidden) {
          filtered = filtered.filter((p) => !path.basename(p).startsWith('.'));
        }

        this.emitStepLog(
          runId,
          step.id,
          `Filter result: ${filtered.length} of ${inputPaths.length} file(s) passed`,
        );
        return filtered;
      }

      case 'wait': {
        const waitMinutes = typeof cfg['waitMinutes'] === 'number' ? cfg['waitMinutes'] : 5;
        this.emitStepLog(runId, step.id, `Waiting ${waitMinutes} minute(s)`);
        await sleep(waitMinutes * 60_000);
        return inputPaths;
      }

      case 'compare': {
        this.emitStepLog(
          runId,
          step.id,
          'Compare step is not yet fully implemented — passing files through',
          'warn',
        );
        return inputPaths;
      }

      case 'encrypt': {
        this.emitStepLog(
          runId,
          step.id,
          'Encryption in workflow mode is not yet implemented — passing files through',
          'warn',
        );
        return inputPaths;
      }

      case 'version-backup': {
        this.emitStepLog(
          runId,
          step.id,
          'Version-backup in workflow mode is not yet implemented — passing files through',
          'warn',
        );
        return inputPaths;
      }

      case 'email': {
        // Email action is a pass-through — it sends a notification but does
        // not modify the file list.  The actual sending is delegated to the
        // service layer (EmailService) which is not available inside the
        // executor.  We emit a progress event so the service can pick it up.
        this.emitStepLog(runId, step.id, 'Email notification step (pass-through)');
        return inputPaths;
      }

      case 'destination': {
        const destPath = cfgStr(cfg['path']);
        if (!destPath || inputPaths.length === 0) return inputPaths;
        // SEC-C2: validate destination path and all input paths — matches the
        // copy/move/pack branches so a standalone `destination` step cannot be
        // used to bypass the allowlist.
        const safeDest = resolveSafePath(destPath, { allowedRoots: this.allowedRoots });
        const safeInputs = inputPaths.map((p) =>
          resolveSafePath(p, { allowedRoots: this.allowedRoots }),
        );
        this.emitStepLog(
          runId,
          step.id,
          `Copying ${safeInputs.length} file(s) to destination: ${safeDest}`,
        );
        const result = await copyFiles(safeInputs, safeDest);
        this.emitStepLog(runId, step.id, `Copied ${result.length} file(s) to destination`);
        return result;
      }

      default:
        return inputPaths;
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Safely extract a string from an unknown config value. */
function cfgStr(val: unknown): string {
  return typeof val === 'string' ? val : typeof val === 'number' ? String(val) : '';
}

async function scanDirectory(dir: string): Promise<string[]> {
  const results: string[] = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true, recursive: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const fullPath = path.join(
          typeof entry.parentPath === 'string' ? entry.parentPath : dir,
          entry.name,
        );
        results.push(fullPath);
      }
    }
  } catch {
    // Return empty list for inaccessible directories
  }
  return results;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
