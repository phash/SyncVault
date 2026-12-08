// ---------------------------------------------------------------------------
// SyncVault — does a Sicherung ever delete its old backups?
// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP6): a workflow wrote a ~130 GB dated run folder
// every day and had no retention step, so after a week the NAS was full and
// the backup failed with ENOSPC. The UI now warns about every `backup` step
// no retention step limits, and offers a one-click fix built here.
//
// The fix is only ever applied by an explicit user action: silently giving an
// existing workflow a keepCount would delete user backups nobody asked to
// delete. Retention itself stays ledger-based (core `retention.ts`).
// ---------------------------------------------------------------------------

import type { Workflow, WorkflowEdge, WorkflowStep } from '@syncvault/core';

/**
 * How many Sicherungen the one-click fix keeps: the simple job builder's
 * default (`defaultSimpleForm().keepCount`) — one number, one meaning.
 */
export const DEFAULT_KEEP_COUNT = 3;

/** The parts of a workflow step this module reads (also a pipeline node). */
export interface RetentionGraphStep {
  id: string;
  type: string;
  config: Record<string, unknown>;
}

export interface RetentionGraphEdge {
  id: string;
  from: string;
  to: string;
  condition?: 'always' | 'on-success' | 'on-failure';
}

/** A finite keepCount ≥ 1, or null (= keeps everything). */
function effectiveKeepCount(config: Record<string, unknown>): number | null {
  const raw = config['keepCount'];
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  return Number.isFinite(n) && n >= 1 ? n : null;
}

/**
 * Review C3: the comparison form of a folder. A Windows path (drive letter or
 * UNC) is case-insensitive and takes `/` for `\` — `M:\Backup` and
 * `m:/backup/` are one folder; a POSIX path keeps its case. Trailing
 * separators are ignored either way (a drive root keeps its one).
 */
function folderKey(raw: string): string {
  const trimmed = raw.trim();
  if (/^[A-Za-z]:([\\/]|$)/.test(trimmed) || /^[\\/]{2}[^\\/]/.test(trimmed)) {
    const win = trimmed.replace(/\//g, '\\').toLowerCase();
    const stripped = win.replace(/\\+$/, '');
    return /^[a-z]:$/.test(stripped) ? `${stripped}\\` : stripped;
  }
  const stripped = trimmed.replace(/\/+$/, '');
  return stripped === '' && trimmed !== '' ? '/' : stripped;
}

function folderOf(config: Record<string, unknown>, key: string): string {
  const raw = config[key];
  return typeof raw === 'string' ? folderKey(raw) : '';
}

/**
 * Whether `retention` limits the artifacts `backupDir` receives. A retention
 * without a folder prunes every destination recorded for the workflow; one
 * with a folder only that folder's. Folders are compared in their
 * {@link folderKey} form — a false warning costs a click, never data.
 */
function covers(retention: RetentionGraphStep, backupDir: string): boolean {
  const dir = folderOf(retention.config, 'destDir');
  return dir === '' || dir === backupDir;
}

/**
 * Ids of the `backup` steps whose destination no retention step with
 * keepCount ≥ 1 limits: each run adds a backup there and none is ever deleted.
 */
export function unboundedBackupStepIds(steps: readonly RetentionGraphStep[]): string[] {
  const limiting = steps.filter(
    (s) => s.type === 'retention' && effectiveKeepCount(s.config) !== null,
  );
  return steps
    .filter((s) => s.type === 'backup')
    .filter((b) => !limiting.some((r) => covers(r, folderOf(b.config, 'destDir'))))
    .map((b) => b.id);
}

export interface WithRetentionResult<S extends RetentionGraphStep, E extends RetentionGraphEdge> {
  steps: Array<S | RetentionGraphStep>;
  edges: Array<E | RetentionGraphEdge>;
  /** Ids of the retention steps this call added (empty when it only set keepCount). */
  addedStepIds: string[];
  /** Ids of the existing retention steps whose keepCount it set. */
  changedStepIds: string[];
}

/**
 * The one-click fix: every unbounded backup FOLDER gets `keepCount` =
 * {@link DEFAULT_KEEP_COUNT}. An existing retention step for its folder that
 * keeps everything is set to the default (a workflow-wide one only when the
 * workflow has a single backup folder — review C2); otherwise a retention step for the
 * backup's folder is added behind it on an `on-success` edge (a failed backup
 * must never trigger a prune). A keepCount the user chose is never changed.
 * Pure: the inputs are not mutated.
 */
export function withDefaultRetention<S extends RetentionGraphStep, E extends RetentionGraphEdge>(
  steps: readonly S[],
  edges: readonly E[],
  keepCount: number = DEFAULT_KEEP_COUNT,
): WithRetentionResult<S, E> {
  const outSteps: Array<S | RetentionGraphStep> = steps.map((s) => ({
    ...s,
    config: { ...s.config },
  }));
  const outEdges: Array<E | RetentionGraphEdge> = [...edges];
  const addedStepIds: string[] = [];
  const changedStepIds: string[] = [];
  const taken = new Set([...steps.map((s) => s.id), ...edges.map((e) => e.id)]);
  const freeId = (base: string): string => {
    let id = base;
    for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
    taken.add(id);
    return id;
  };

  const backupFolders = new Set(
    steps.filter((s) => s.type === 'backup').map((s) => folderOf(s.config, 'destDir')),
  );
  for (const backupId of unboundedBackupStepIds(outSteps)) {
    // Re-checked per backup: a retention set for the previous one may cover this one.
    if (!unboundedBackupStepIds(outSteps).includes(backupId)) continue;
    const backupStep = outSteps.find((s) => s.id === backupId);
    if (backupStep === undefined) continue;
    const dir = folderOf(backupStep.config, 'destDir');
    // Review C2: a retention without a folder keeps `keepCount` across EVERY
    // folder of the workflow — with two backup folders "keep 3" would keep 3
    // in total. It is only reused when the workflow has a single folder;
    // otherwise each folder gets its own step and the wide one stays as is.
    const singleFolder = backupFolders.size <= 1;
    const unlimited = outSteps.find(
      (s) =>
        s.type === 'retention' &&
        effectiveKeepCount(s.config) === null &&
        covers(s, dir) &&
        (singleFolder || folderOf(s.config, 'destDir') !== ''),
    );
    if (unlimited !== undefined) {
      unlimited.config = { ...unlimited.config, keepCount };
      changedStepIds.push(unlimited.id);
      continue;
    }
    const rawDir = backupStep.config['destDir'];
    const id = freeId(`retention-${backupId}`);
    outSteps.push({
      id,
      type: 'retention',
      config: { ...(typeof rawDir === 'string' ? { destDir: rawDir } : {}), keepCount },
    });
    outEdges.push({
      id: freeId(`e-${backupId}-${id}`),
      from: backupId,
      to: id,
      condition: 'on-success',
    });
    addedStepIds.push(id);
  }
  return { steps: outSteps, edges: outEdges, addedStepIds, changedStepIds };
}

/**
 * {@link withDefaultRetention} for a stored workflow: the added retention
 * steps get the simple builder's retry settings (no retry; a prune is not
 * repeated), so the result is a valid `PATCH /api/workflows/:id` body.
 */
export function workflowWithDefaultRetention(
  workflow: Pick<Workflow, 'steps' | 'edges'>,
  keepCount: number = DEFAULT_KEEP_COUNT,
): Pick<Workflow, 'steps' | 'edges'> {
  const out = withDefaultRetention(workflow.steps, workflow.edges, keepCount);
  const configOf = (id: string): Record<string, unknown> =>
    out.steps.find((x) => x.id === id)?.config ?? {};
  return {
    steps: [
      ...workflow.steps.map((orig): WorkflowStep => ({ ...orig, config: configOf(orig.id) })),
      ...out.addedStepIds.map((id): WorkflowStep => ({
        id,
        type: 'retention',
        config: configOf(id),
        retryCount: 0,
        retryDelayMs: 5000,
      })),
    ],
    edges: [
      ...workflow.edges,
      ...out.edges
        .slice(workflow.edges.length)
        .map((e): WorkflowEdge => ({ id: e.id, from: e.from, to: e.to, condition: 'on-success' })),
    ],
  };
}
