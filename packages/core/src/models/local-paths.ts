// ---------------------------------------------------------------------------
// SyncVault — Local path collection
// ---------------------------------------------------------------------------
// Answers "which local filesystem paths does this job / workflow reference?".
//
// Used by the allowed-roots settings UI: before removing a root, the user is
// told which jobs reference a path inside it. Under-reporting here means the
// user removes a root while being told nothing uses it and the job starts
// failing at its next run — the silent misbehaviour a backup tool must not
// have. Hence the exhaustive Record below rather than a lookup that returns
// `undefined` for unknown step types.
//
// Only LOCAL paths are collected. A stored FTP / SFTP location (removed
// adapters) is read as `unsupported` and has no local path.
// ---------------------------------------------------------------------------

import type { Job } from './types.js';
import type { Workflow, WorkflowStepType } from '../workflow/workflow-types.js';

/**
 * The config keys holding a local filesystem path, per step type.
 *
 * Exhaustive over `WorkflowStepType`: adding a step type to the union without
 * adding it here is a TypeScript error. Adding one WITH a path field but
 * listing it as `[]` here compiles — that is what the drift test in
 * `local-paths.spec.ts` and this comment are for.
 */
export const STEP_PATH_FIELDS: Record<WorkflowStepType, readonly string[]> = {
  // `localPath` is the pre-v0.2 alias for `path`; both still parse.
  source: ['path', 'localPath'],
  destination: ['path'],
  copy: ['destPath'],
  move: ['destPath'],
  pack: ['destDir'],
  backup: ['destDir'],
  retention: ['destDir'],
  // No path of their own — they act on the files handed to them by the step
  // above. Listed explicitly so a new step type cannot be forgotten.
  delete: [],
  'delete-condition': [],
  filter: [],
  wait: [],
};

/**
 * The folder a `source` step reads: `path`, else the legacy `localPath`
 * (`path ?? localPath`, as the executor has always read it). Round 3, T8:
 * the ONE place that answers this — the executor and the service's alias
 * check both call it, so a second key cannot be honoured by one and missed by
 * the other (a move onto its own source under another server name ran).
 */
export function sourceStepPath(config: Readonly<Record<string, unknown>>): string {
  const value = config['path'] ?? config['localPath'];
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
}

/** Keeps first-seen order, drops empty strings and non-strings. */
function distinctPaths(values: unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if (!out.includes(value)) out.push(value);
  }
  return out;
}

/** Every distinct local path referenced by `workflow`'s steps. */
export function collectWorkflowLocalPaths(workflow: Workflow): string[] {
  const values: unknown[] = [];
  for (const step of workflow.steps) {
    const fields = STEP_PATH_FIELDS[step.type];
    // A stored workflow can carry a step type this build no longer knows
    // (downgrade, hand-edited DB). Skip it rather than throw — the caller is
    // rendering a warning dialog, not executing the workflow.
    if (fields === undefined) continue;
    for (const field of fields) {
      values.push(step.config[field]);
    }
  }
  return distinctPaths(values);
}

/** Every distinct local path referenced by `job`'s source and destination. */
export function collectJobLocalPaths(job: Job): string[] {
  const values: unknown[] = [];
  for (const location of [job.source, job.destination]) {
    if (location.type === 'local') values.push(location.path);
  }
  return distinctPaths(values);
}
