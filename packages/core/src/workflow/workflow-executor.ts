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
import type { Workflow, WorkflowStep, StepResult, WorkflowRunResult } from './workflow-types.js';
import { copyFiles } from './operations/copy.js';
import { moveFiles } from './operations/move.js';
import { deleteFilesConditionally } from './operations/delete-condition.js';
import { packFiles } from './operations/pack.js';
import type { PackFormat } from './operations/pack.js';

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
}

// ── Executor ──────────────────────────────────────────────────────────────

export class WorkflowExecutor extends EventEmitter {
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

  async execute(workflow: Workflow): Promise<WorkflowRunResult> {
    const startedAt = Date.now();
    const stepResults = new Map<string, StepResult>();
    // Map from step ID to list of output paths it produced
    const stepOutputs = new Map<string, string[]>();

    // Find root steps (no incoming edges)
    const incomingEdges = new Set(workflow.edges.map((e) => e.to));
    const rootSteps = workflow.steps.filter((s) => !incomingEdges.has(s.id));

    // Execute all roots and propagate through the DAG
    await this.executeSteps(rootSteps, workflow, stepResults, stepOutputs);

    const results = Array.from(stepResults.values());
    const success = results.every((r) => r.success);
    const finishedAt = Date.now();

    this.emitFinished({ workflowId: workflow.id, success, stepResults: results });

    return { workflowId: workflow.id, success, stepResults: results, startedAt, finishedAt };
  }

  private async executeSteps(
    steps: WorkflowStep[],
    workflow: Workflow,
    results: Map<string, StepResult>,
    outputs: Map<string, string[]>,
  ): Promise<void> {
    // Execute steps in parallel within the same "level"
    await Promise.all(steps.map((step) => this.executeStep(step, workflow, results, outputs)));
  }

  private async executeStep(
    step: WorkflowStep,
    workflow: Workflow,
    results: Map<string, StepResult>,
    outputs: Map<string, string[]>,
  ): Promise<void> {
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
        const outputPaths = await this.runStep(step, inputPaths, workflow);
        outputs.set(step.id, outputPaths);
        results.set(step.id, { stepId: step.id, success: true, outputPaths });

        this.emitProgress({
          workflowId: workflow.id,
          stepId: step.id,
          stepType: step.type,
          status: 'success',
          attempt,
        });

        // Follow outgoing edges on success
        await this.followEdges(step.id, true, workflow, results, outputs);
        return;
      } catch (err) {
        if (attempt >= maxAttempts) {
          const error = err instanceof Error ? err.message : String(err);
          results.set(step.id, { stepId: step.id, success: false, error });

          this.emitProgress({
            workflowId: workflow.id,
            stepId: step.id,
            stepType: step.type,
            status: 'failed',
            attempt,
          });

          // Follow outgoing edges on failure
          await this.followEdges(step.id, false, workflow, results, outputs);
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
      await this.executeSteps(nextSteps, workflow, results, outputs);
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

  private async runStep(step: WorkflowStep, inputPaths: string[], workflow: Workflow): Promise<string[]> {
    const cfg = step.config;

    switch (step.type) {
      case 'source': {
        const sourcePath = cfgStr(cfg['path'] ?? cfg['localPath']);
        if (!sourcePath) return [];
        return scanDirectory(sourcePath);
      }

      case 'copy': {
        const destPath = this.resolveDestPath(step, workflow);
        if (!destPath || inputPaths.length === 0) return inputPaths;
        return copyFiles(inputPaths, destPath);
      }

      case 'move': {
        const destPath = this.resolveDestPath(step, workflow);
        if (!destPath || inputPaths.length === 0) return inputPaths;
        return moveFiles(inputPaths, destPath);
      }

      case 'delete': {
        for (const p of inputPaths) {
          await fs.unlink(p).catch(() => undefined);
        }
        return [];
      }

      case 'delete-condition': {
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
        return remaining;
      }

      case 'pack': {
        const destPath = this.resolveDestPath(step, workflow);
        const outputName = cfgStr(cfg['outputName']) || 'archive';
        const format = (typeof cfg['format'] === 'string' ? cfg['format'] : 'zip') as PackFormat;
        if (!destPath || inputPaths.length === 0) return inputPaths;
        const archivePath = await packFiles(inputPaths, {
          format,
          outputName,
          destDir: destPath,
        });
        return [archivePath];
      }

      case 'filter': {
        let filtered = [...inputPaths];

        // Include patterns (comma-separated globs)
        const includeRaw = cfgStr(cfg['include']);
        if (includeRaw) {
          const patterns = includeRaw.split(',').map((s) => s.trim()).filter(Boolean);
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
          const patterns = excludeRaw.split(',').map((s) => s.trim()).filter(Boolean);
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

        return filtered;
      }

      case 'wait': {
        const waitMinutes = typeof cfg['waitMinutes'] === 'number' ? cfg['waitMinutes'] : 5;
        await sleep(waitMinutes * 60_000);
        return inputPaths;
      }

      case 'email': {
        // Email action is a pass-through — it sends a notification but does
        // not modify the file list.  The actual sending is delegated to the
        // service layer (EmailService) which is not available inside the
        // executor.  We emit a progress event so the service can pick it up.
        return inputPaths;
      }

      case 'destination': {
        const destPath = cfgStr(cfg['path']);
        if (!destPath || inputPaths.length === 0) return inputPaths;
        return copyFiles(inputPaths, destPath);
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
