// ---------------------------------------------------------------------------
// SyncVault — Pipeline Compiler
// ---------------------------------------------------------------------------
// Converts between the visual pipeline graph and the Job/Workflow API model.
// ---------------------------------------------------------------------------

import type { Node, Edge } from '@xyflow/react';
import type { Job, Location, FileFilter, JobOptions, Trigger, Workflow } from '@syncvault/core';
import { JobType, TriggerType, ConflictStrategy, CONFLICT_RESOLUTIONS } from '@syncvault/core';
import type {
  ActionType,
  PipelineNodeData,
  PipelineMetadata,
  PipelineError,
  EdgeCondition,
} from './types.js';
import { DEFAULT_SCHEDULE_CRON } from './types.js';
import type { CreateJobPayload, CreateWorkflowPayload } from '../hooks/useServiceApi.js';
import { getNodeDefinition, LEGACY_NODE_TYPES, RETRY_DEFAULTS } from './node-registry.js';

// ── Constants ──────────────────────────────────────────────────────────────

const NODE_SPACING_X = 280;
const NODE_START_X = 80;
const NODE_Y = 200;

// ── Helpers ────────────────────────────────────────────────────────────────

/** Safely convert an unknown config value to string. */
function toStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : typeof val === 'number' ? String(val) : fallback;
}

/**
 * Convert a core Trigger back to the loosely-typed pipeline-metadata format
 * used by the visual pipeline editor.
 */
function triggerToMetaTrigger(t: Trigger): { type: string; cron?: string; debounceMs?: number } {
  // A job stored before the dead drive-connect trigger was removed (owner
  // decision — it never fired anything) still carries it. Shown, and saved,
  // as the manual trigger it effectively always was, so the editor never
  // displays an option it no longer offers. Compared as a plain string:
  // the value is no longer part of the `TriggerType` union.
  if (String(t.type) === 'drive-connect') return { type: TriggerType.Manual };
  switch (t.type) {
    case TriggerType.Schedule:
      return { type: t.type, cron: t.cron };
    case TriggerType.FileWatcher:
    case TriggerType.FileAdded:
    case TriggerType.FileDeleted:
      return { type: t.type, debounceMs: t.debounceMs };
    default:
      return { type: t.type };
  }
}

/**
 * Convert a loosely-typed pipeline-metadata trigger (UI representation) to the
 * strongly-typed discriminated-union Trigger used by the core model.
 * Falls back to ManualTrigger for any unrecognised type string.
 */
function metaTriggerToTrigger(t: { type: string; cron?: string; debounceMs?: number }): Trigger {
  switch (t.type as TriggerType) {
    case TriggerType.Schedule:
      // Review 2026-11-12 #33: a schedule with no cron yet is the one the
      // picker shows, never '' (which the service refuses).
      return {
        type: TriggerType.Schedule,
        cron: t.cron !== undefined && t.cron.trim() !== '' ? t.cron : DEFAULT_SCHEDULE_CRON,
      };
    case TriggerType.FileWatcher:
      return { type: TriggerType.FileWatcher, debounceMs: t.debounceMs };
    case TriggerType.FileAdded:
      return { type: TriggerType.FileAdded, debounceMs: t.debounceMs };
    case TriggerType.FileDeleted:
      return { type: TriggerType.FileDeleted, debounceMs: t.debounceMs };
    // DriveConnect is no longer offered — it never fired anything. A stored
    // one falls through to the manual trigger it effectively always was.
    case TriggerType.SystemStart:
      return { type: TriggerType.SystemStart };
    // Review 2026-11-12 (3) #78: not offered in the editor, but a stored one
    // (API, CLI, import) is kept — it used to become manual on every save.
    case TriggerType.SystemShutdown:
      return { type: TriggerType.SystemShutdown };
    default:
      return { type: TriggerType.Manual };
  }
}

/** Walk the graph from source to destination, returning ordered nodes. */
function walkPipeline(nodes: Node<PipelineNodeData>[], edges: Edge[]): Node<PipelineNodeData>[] {
  // Find source node
  const sourceNode = nodes.find((n) => n.data.category === 'source');
  if (!sourceNode) return [];

  const ordered: Node<PipelineNodeData>[] = [sourceNode];
  const visited = new Set<string>([sourceNode.id]);

  let currentId = sourceNode.id;
  for (let i = 0; i < nodes.length; i++) {
    const outEdge = edges.find((e) => e.source === currentId && !visited.has(e.target));
    if (!outEdge) break;
    const nextNode = nodes.find((n) => n.id === outEdge.target);
    if (!nextNode) break;
    visited.add(nextNode.id);
    ordered.push(nextNode);
    currentId = nextNode.id;
  }

  return ordered;
}

/** Build a Location object from node config + type. */
function buildLocation(nodeType: string, config: Record<string, unknown>): Location {
  const locationType = nodeType.replace('-source', '').replace('-dest', '');

  if (locationType === 'local') {
    return { type: 'local', path: toStr(config['path']) };
  }

  if (locationType === 'ftp') {
    return {
      type: 'ftp',
      host: toStr(config['host']),
      port: Number(config['port'] ?? 21),
      username: toStr(config['username']),
      password: toStr(config['password']),
      path: toStr(config['path'], '/'),
      secure: Boolean(config['secure'] ?? false),
    };
  }

  // sftp
  return {
    type: 'sftp',
    host: toStr(config['host']),
    port: Number(config['port'] ?? 22),
    username: toStr(config['username']),
    password: config['password'] ? toStr(config['password']) : undefined,
    privateKey: config['privateKey'] ? toStr(config['privateKey']) : undefined,
    path: toStr(config['path'], '/'),
  };
}

// ── Validate ───────────────────────────────────────────────────────────────

/**
 * Node types whose configuration a `Job` cannot carry at all, so compiling one
 * into a `CreateJobPayload` can only LOSE it — `nameTemplate`, `packed`,
 * `format`, `keepCount`, `waitMinutes` have no Job equivalent.
 *
 * Deliberately narrower than `WORKFLOW_ONLY_NODE_TYPES`: `copy-action` is in
 * the routing set but must NOT be refused here, because `decompilePipeline`
 * emits exactly that node for every existing Job and the
 * decompile → edit → `compilePipeline` round-trip is its normal path. Nothing
 * listed here is ever produced by `decompilePipeline`.
 *
 * Typed as `ActionType[]` rather than as bare strings: the union in
 * `pipeline/types.ts` is otherwise imported nowhere and free to drift away
 * from the registry it describes, and a typo here would silently route a
 * Sicherung back to the Job API.
 */
const JOB_INEXPRESSIBLE: readonly ActionType[] = [
  'backup-action',
  'retention-action',
  'wait-action',
];

const JOB_INEXPRESSIBLE_NODE_TYPES: ReadonlySet<string> = new Set(JOB_INEXPRESSIBLE);

/**
 * Node types the Job API cannot express, so a graph containing any of them
 * MUST be compiled with `compileWorkflow`.
 *
 * Exported and consumed by `PipelineEditorPage.handleSave` rather than
 * duplicated there. The hand-maintained copy that used to live in that file
 * was never extended when `backup-action` / `retention-action` were added, so
 * a Sicherung built in the advanced editor was routed to the OLD Job API and
 * `compilePipeline` — which has no branch for either type — emitted a plain
 * copy job, silently discarding `nameTemplate`, `packed`, `format` and
 * `keepCount`. The save reported success. One list, one place.
 *
 * `wait-action` carried the identical defect until W2-17: absent from this
 * set, `source → wait-action → dest` routed to the Job API and dropped
 * `waitMinutes` on the floor.
 */
const WORKFLOW_ONLY: readonly ActionType[] = [
  'copy-action',
  'move-action',
  'delete-action',
  'delete-condition-action',
  'pack-action',
  ...JOB_INEXPRESSIBLE,
];

export const WORKFLOW_ONLY_NODE_TYPES: ReadonlySet<string> = new Set(WORKFLOW_ONLY);

/**
 * Which of the two save paths a graph must take.
 *
 * Lives here, next to `WORKFLOW_ONLY_NODE_TYPES` and the `compilePipeline`
 * guard that refuses the same node types, so the routing decision can be
 * tested against a real node array instead of only through a React Flow
 * canvas. `PipelineEditorPage.handleSave` is its only production caller.
 */
export function requiresWorkflowApi(nodes: Node<PipelineNodeData>[]): boolean {
  const realNodes = nodes.filter((n) => n.type !== 'addNode');
  // A loaded Job's own action node stands for the job's sync, not for a
  // workflow copy step (review 2026-11-12 #6): an untouched job saves as a job.
  if (
    realNodes.some(
      (n) => n.data.jobPrimary !== true && WORKFLOW_ONLY_NODE_TYPES.has(n.data.nodeType),
    )
  ) {
    return true;
  }
  const sourceCount = realNodes.filter((n) => n.data.category === 'source').length;
  const destCount = realNodes.filter((n) => n.data.category === 'destination').length;
  return sourceCount > 1 || destCount > 1;
}

/**
 * Action types that satisfy the "a pipeline needs somewhere to put its
 * output" rule on their own, so `validatePipeline` must not demand a separate
 * destination node next to them.
 *
 * `delete` / `delete-condition` qualify because they produce no output at all.
 * `backup` / `retention` qualify because they carry their own `destDir`: a
 * `source → backup-action → retention-action` graph is the SIMPLEST correct
 * Sicherung, and without them here it was rejected with a false
 * "no destination" error that blocked the save outright.
 */
const ALWAYS_TERMINAL: ReadonlySet<string> = new Set<ActionType>([
  'delete-action',
  'delete-condition-action',
  'backup-action',
  'retention-action',
]);

/** Validate a pipeline graph, returning errors if any. */
export function validatePipeline(nodes: Node<PipelineNodeData>[], edges: Edge[]): PipelineError[] {
  const errors: PipelineError[] = [];

  const realNodes = nodes.filter((n) => n.type !== 'addNode');
  const sourceNodes = realNodes.filter((n) => n.data.category === 'source');
  const destNodes = realNodes.filter((n) => n.data.category === 'destination');
  const terminalActionNodes = realNodes.filter(
    (n) => n.data.category === 'action' && ALWAYS_TERMINAL.has(n.data.nodeType),
  );

  if (sourceNodes.length === 0) {
    errors.push({ type: 'no-source', messageKey: 'pipeline.validation.noSource' });
  }

  // Valid if there is at least one destination OR at least one always-terminal action
  if (destNodes.length === 0 && terminalActionNodes.length === 0) {
    errors.push({ type: 'no-destination', messageKey: 'pipeline.validation.noDestination' });
  }

  // A removed FTP / SFTP adapter: the service refuses it as a job, and as a
  // workflow step its connection keys are dropped by the step-config
  // allowlist — the remote folder would quietly become a local one.
  for (const node of realNodes) {
    if (LEGACY_NODE_TYPES.has(node.data.nodeType)) {
      errors.push({
        type: 'legacy-adapter',
        nodeId: node.id,
        messageKey: 'pipeline.errorAdapterNotWired',
      });
    }
  }

  // Check all real nodes are configured (skip add-node buttons)
  for (const node of realNodes) {
    if (!node.data.isConfigured) {
      errors.push({
        type: 'unconfigured',
        nodeId: node.id,
        messageKey: 'pipeline.validation.unconfigured',
      });
    }
  }

  // Check all real nodes are connected (at least one edge per non-isolated node)
  if (realNodes.length > 1) {
    const connectedIds = new Set<string>();
    for (const edge of edges) {
      connectedIds.add(edge.source);
      connectedIds.add(edge.target);
    }
    for (const node of realNodes) {
      if (!connectedIds.has(node.id)) {
        errors.push({
          type: 'disconnected',
          nodeId: node.id,
          messageKey: 'pipeline.validation.disconnected',
        });
      }
    }
  }

  // Review 2026-11-12 #37: a loop passed every check above and was refused
  // by the service with only "try again". A pure graph check — the
  // service still decides everything about the folders.
  const loopNode = findNodeInCycle(realNodes, edges);
  if (loopNode !== undefined) {
    errors.push({ type: 'cycle', nodeId: loopNode, messageKey: 'pipeline.validation.cycle' });
  }

  errors.push(...writingStepsWithoutDestination(realNodes, edges));
  errors.push(...deletesOfStepOutput(realNodes, edges));
  errors.push(...valuesOutOfRange(realNodes));

  return errors;
}

/**
 * Review 2026-11-12 (3) #80: a number outside the range the step schema
 * accepts (keep 1000, wait 2880 minutes, 1.5 days) was refused by the service
 * with only "try again". The node is marked before the save instead. An empty
 * field is "not set" and passes.
 */
function valuesOutOfRange(nodes: Node<PipelineNodeData>[]): PipelineError[] {
  const errors: PipelineError[] = [];
  for (const node of nodes) {
    const fields = getNodeDefinition(node.data.nodeType)?.configFields ?? [];
    const bad = fields.some((field) => {
      if (field.type !== 'number') return false;
      const value = finiteNumber(node.data.config[field.key]);
      if (value === undefined) return false;
      return (
        (field.integer === true && !Number.isInteger(value)) ||
        (field.min !== undefined && value < field.min) ||
        (field.max !== undefined && value > field.max)
      );
    });
    if (bad) {
      errors.push({
        type: 'invalid-value',
        nodeId: node.id,
        messageKey: 'pipeline.validation.invalidValue',
      });
    }
  }
  return errors;
}

/** Steps that write into the destination that DIRECTLY follows them. */
const NEEDS_NEXT_DESTINATION: ReadonlySet<string> = new Set<ActionType>([
  'copy-action',
  'move-action',
  'pack-action',
]);

/**
 * Review 2026-11-12 #11: Kopieren, Verschieben and Packen write into the
 * destination connected right after them. With a filter or a wait in
 * between, the step had no target, silently did nothing, and the run went
 * green — a "Packen" without an archive. The engine now fails such a step;
 * the editor says it before the save. A loaded job's own action is not a
 * workflow step (it is saved as the job's sync), so it is left alone.
 */
function writingStepsWithoutDestination(
  nodes: Node<PipelineNodeData>[],
  edges: Edge[],
): PipelineError[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const errors: PipelineError[] = [];
  for (const node of nodes) {
    if (node.data.jobPrimary === true || !NEEDS_NEXT_DESTINATION.has(node.data.nodeType)) continue;
    const own = node.data.config['destPath'] ?? node.data.config['destDir'];
    if (typeof own === 'string' && own.trim() !== '') continue;
    const hasNext = edges.some(
      (e) => e.source === node.id && byId.get(e.target)?.data.category === 'destination',
    );
    if (hasNext) continue;
    errors.push({
      type: 'needs-destination',
      nodeId: node.id,
      messageKey: 'pipeline.validation.needsDestination',
    });
  }
  return errors;
}

/** Steps whose output is files they just wrote (copies, an archive, a Sicherung). */
const OUTPUT_PRODUCERS: ReadonlySet<string> = new Set<ActionType>([
  'copy-action',
  'move-action',
  'pack-action',
  'backup-action',
]);

const DELETE_NODE_TYPES: ReadonlySet<string> = new Set<ActionType>([
  'delete-action',
  'delete-condition-action',
]);

/**
 * Review 2026-11-12 #69: a delete step receives what the step before it
 * delivers. After Kopieren, Packen or Sichern that is the fresh copies or
 * the archive — "back up, then clear the folder" deleted the backup in a
 * green run. Any such step upstream of a delete is refused.
 */
function deletesOfStepOutput(nodes: Node<PipelineNodeData>[], edges: Edge[]): PipelineError[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const errors: PipelineError[] = [];
  for (const node of nodes) {
    if (!DELETE_NODE_TYPES.has(node.data.nodeType)) continue;
    const seen = new Set<string>([node.id]);
    const queue = [node.id];
    let producer = false;
    while (queue.length > 0 && !producer) {
      const current = queue.shift();
      for (const e of edges) {
        if (e.target !== current || seen.has(e.source)) continue;
        seen.add(e.source);
        queue.push(e.source);
        const up = byId.get(e.source);
        if (
          up !== undefined &&
          (OUTPUT_PRODUCERS.has(up.data.nodeType) || up.data.category === 'destination')
        ) {
          producer = true;
        }
      }
    }
    if (producer) {
      errors.push({
        type: 'deletes-output',
        nodeId: node.id,
        messageKey: 'pipeline.validation.deletesOutput',
      });
    }
  }
  return errors;
}

/** A node that lies on a directed cycle, or undefined (Kahn's algorithm). */
function findNodeInCycle(nodes: Node<PipelineNodeData>[], edges: Edge[]): string | undefined {
  const ids = new Set(nodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  const out = new Map<string, string[]>();
  for (const id of ids) {
    inDegree.set(id, 0);
    out.set(id, []);
  }
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target)) continue;
    out.get(e.source)?.push(e.target);
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
  }
  const ready = [...ids].filter((id) => inDegree.get(id) === 0);
  while (ready.length > 0) {
    const id = ready.pop();
    if (id === undefined) break;
    for (const next of out.get(id) ?? []) {
      const left = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  // What is left with incoming edges sits on a cycle or below one; walk
  // backwards inside that rest until a node repeats — that one is on it.
  const rest = new Set([...ids].filter((id) => (inDegree.get(id) ?? 0) > 0));
  const start = rest.values().next().value;
  if (start === undefined) return undefined;
  const seen = new Set<string>();
  let current: string = start;
  while (!seen.has(current)) {
    seen.add(current);
    const prev = edges.find((e) => e.target === current && rest.has(e.source))?.source;
    if (prev === undefined) return current;
    current = prev;
  }
  return current;
}

// ── Compile: Pipeline → Job ────────────────────────────────────────────────

/**
 * Review 2026-11-12 (3) #10: whether a job of this type includes dot-files
 * when nothing says otherwise — the simple builder's rule
 * (`dotFilesDefaultForMode`): a copy includes them; a mirror and a two-way
 * sync leave them out, so a NAS's .@__thumb or .snapshot is never deleted as
 * an orphan or copied back.
 */
export function dotFilesDefaultForJobType(type: JobType): boolean {
  return type === JobType.Backup;
}

/**
 * The config a node starts with when it is added to the canvas. Empty, except
 * a filter node in a loaded mirror or two-way job: its box starts unticked, as
 * that job's mode wants, instead of the registry's "include" default.
 */
export function initialNodeConfig(
  nodeType: string,
  metadata: PipelineMetadata,
): Record<string, unknown> {
  const type = metadata.jobSettings?.type;
  if (nodeType === 'filter' && type !== undefined && !dotFilesDefaultForJobType(type)) {
    return { includeHidden: false };
  }
  return {};
}

/**
 * A conflict choice a Job has no strategy for (review 2026-11-12 (2) #47):
 * "Nichts tun" exists only for workflow steps. The editor shows the reason
 * instead of saving a job that would overwrite.
 */
export class JobConflictUnsupportedError extends Error {
  readonly i18nKey = 'pipeline.errorConflictSkipJob';
  constructor(readonly value: string) {
    super(`A job cannot carry out the conflict choice "${value}"`);
    this.name = 'JobConflictUnsupportedError';
  }
}

/**
 * Convert a visual pipeline (React Flow nodes + edges) into a CreateJobPayload
 * that can be sent to the SyncVault REST API.
 */
export function compilePipeline(
  nodes: Node<PipelineNodeData>[],
  edges: Edge[],
  metadata: PipelineMetadata,
): CreateJobPayload {
  const ordered = walkPipeline(nodes, edges);

  let source: Location = { type: 'local', path: '' };
  let destination: Location = { type: 'local', path: '' };
  const filters: FileFilter = {};
  // Review 2026-11-12 #4: the loaded job's mode and options, which the graph
  // does not show. A new pipeline is a plain copy job.
  const base = metadata.jobSettings;
  const jobType: JobType = base?.type ?? JobType.Backup;
  // Review 2026-11-12 (3) #10: a new pipeline is a copy job, and a copy
  // includes dot-files (owner decision #50). A loaded job keeps what it was
  // saved with — decompile shows a stored `true` as a filter node.
  // Without a filter node the graph shows the mode's default: written for a
  // new pipeline and for a loaded job that stored a value (a stored value
  // other than the default came with a filter node — removing it resets).
  // An old job that never stored one stays as it was.
  const writeDotFileDefault = base === undefined || base.includeHidden !== undefined;

  for (const node of ordered) {
    const { category, nodeType, config } = node.data;

    // Loud beats silent. A Job cannot carry a `nameTemplate`, a `keepCount` or
    // a pack format, so compiling one of these into a `CreateJobPayload` can
    // only lose the user's configuration — which is exactly what happened
    // before `WORKFLOW_ONLY_NODE_TYPES` covered the Sicherung node types. The
    // caller routes on the same set, so this is defence in depth rather than a
    // reachable path; a plain `Error` because the renderer resolves
    // `@syncvault/core` to the browser-safe `models/types.ts`, which does not
    // carry `SyncVaultError`.
    if (JOB_INEXPRESSIBLE_NODE_TYPES.has(nodeType)) {
      throw new Error(
        `compilePipeline cannot express node type "${nodeType}" — compile this graph with compileWorkflow()`,
      );
    }

    if (category === 'source') {
      source = buildLocation(nodeType, config);
    } else if (category === 'destination') {
      destination = buildLocation(nodeType, config);
    } else if (category === 'action') {
      if (nodeType === 'filter') {
        if (config['include']) {
          filters.include = toStr(config['include'])
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
        if (config['exclude']) {
          filters.exclude = toStr(config['exclude'])
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        }
        if (config['minSize'] !== undefined && config['minSize'] !== '') {
          filters.minSize = Number(config['minSize']);
        }
        if (config['maxSize'] !== undefined && config['maxSize'] !== '') {
          filters.maxSize = Number(config['maxSize']);
        }
        // An untouched box means the default it shows: written out, so an
        // unticked box is `false` and never "not set".
        const hidden = config['includeHidden'];
        filters.includeHidden =
          typeof hidden === 'boolean' ? hidden : dotFilesDefaultForJobType(jobType);
      }
      // B4 (audit v0.4.2): `version-backup`, `encrypt` branches removed —
      // those node types no longer exist in the registry.
    }
  }

  if (filters.includeHidden === undefined && writeDotFileDefault) {
    filters.includeHidden = dotFilesDefaultForJobType(jobType);
  }

  const triggers: Trigger[] = metadata.triggers.map(metaTriggerToTrigger);

  // Default to manual if no triggers specified
  if (triggers.length === 0) {
    triggers.push({ type: TriggerType.Manual });
  }

  // Read conflictResolution from any action/destination node that carries it,
  // falling back to the loaded job's strategy, then NewerWins.
  let conflictStrategy: ConflictStrategy =
    base?.options.conflictStrategy ?? ConflictStrategy.NewerWins;
  for (const node of ordered) {
    const cr = node.data.config['conflictResolution'];
    if (typeof cr === 'string' && cr !== '') {
      // Map UI values (from node-registry CONFLICT_FIELDS) to ConflictStrategy enum
      // Review 2026-11-12 (2) #47: a value a job cannot carry out ('skip',
      // a removed 'copy-with-timestamp') is refused, never replaced by
      // NewerWins — that overwrites what the user asked to leave alone.
      const uiToEnum: Record<string, ConflictStrategy> = {
        overwrite: ConflictStrategy.SourceWins,
        'source-wins': ConflictStrategy.SourceWins,
        'overwrite-if-newer': ConflictStrategy.NewerWins,
        'newer-wins': ConflictStrategy.NewerWins,
        manual: ConflictStrategy.Manual,
      };
      const mapped = uiToEnum[cr];
      if (mapped === undefined) throw new JobConflictUnsupportedError(cr);
      conflictStrategy = mapped;
      break;
    }
  }

  // Only the options a Job has today: a row stored by an older version may
  // still carry removed ones (retry, versionBackup), which must not go back.
  const options: JobOptions = {
    conflictStrategy,
    deleteOrphans: base?.options.deleteOrphans ?? false,
    ...(base?.options.verifyIntegrity !== undefined
      ? { verifyIntegrity: base.options.verifyIntegrity }
      : {}),
  };

  return {
    name: metadata.name,
    description: metadata.description,
    type: jobType,
    source,
    destination,
    triggers,
    filters,
    options,
    enabled: metadata.enabled ?? true,
  };
}

// ── Decompile: Job → Pipeline ──────────────────────────────────────────────

/**
 * A job conflict strategy as the conflict select shows it, where the two mean
 * the same; `compilePipeline` maps it back. `manual` has no select value.
 */
const JOB_STRATEGY_TO_CONFLICT: Partial<Record<ConflictStrategy, string>> = {
  [ConflictStrategy.SourceWins]: 'overwrite',
  [ConflictStrategy.NewerWins]: 'overwrite-if-newer',
};

/**
 * Convert an existing Job into a visual pipeline graph (nodes + edges).
 * Used when editing an existing job in the pipeline editor.
 */
export function decompilePipeline(job: Job): {
  nodes: Node<PipelineNodeData>[];
  edges: Edge[];
  metadata: PipelineMetadata;
} {
  const nodes: Node<PipelineNodeData>[] = [];
  const edges: Edge[] = [];
  let nodeIndex = 0;

  // Derive source node type from location type
  const sourceNodeType = `${job.source.type}-source`;
  const sourceDef = getNodeDefinition(sourceNodeType);
  const sourceConfig: Record<string, unknown> = { ...job.source };
  delete sourceConfig['type'];

  const sourceId = `node-${nodeIndex++}`;
  nodes.push({
    id: sourceId,
    type: 'pipelineNode',
    position: { x: NODE_START_X, y: NODE_Y },
    data: {
      category: 'source',
      nodeType: sourceNodeType,
      label: sourceDef?.labelKey ?? 'Source',
      icon: sourceDef?.icon ?? 'folder',
      config: sourceConfig,
      isConfigured: true,
    },
  });

  let lastId = sourceId;

  // Create primary action node based on job type
  {
    // Every job type decompiles to a 'copy-action' marked `jobPrimary`: it
    // stands for the job's own sync. The mode (mirror, two-way) and options
    // travel in `metadata.jobSettings` (review 2026-11-12 #4 / #6).
    const actionNodeType = 'copy-action';
    const conflictResolution = JOB_STRATEGY_TO_CONFLICT[job.options.conflictStrategy];
    const actionDef = getNodeDefinition(actionNodeType);
    const actionId = `node-${nodeIndex++}`;
    const actionLabelByType: Record<string, string> = {
      [JobType.Backup]: 'pipeline.nodes.copyAction',
      [JobType.SyncOne]: 'pipeline.nodes.syncOneAction',
      [JobType.SyncTwo]: 'pipeline.nodes.syncTwoAction',
    };
    nodes.push({
      id: actionId,
      type: 'pipelineNode',
      position: { x: NODE_START_X + NODE_SPACING_X, y: NODE_Y },
      data: {
        category: 'action',
        nodeType: actionNodeType,
        label: actionLabelByType[job.type] ?? actionDef?.labelKey ?? 'pipeline.nodes.copyAction',
        icon: actionDef?.icon ?? 'copy',
        // The conflict select shows the job's strategy where it has an exact
        // equivalent; `manual` has none and is carried in jobSettings.
        config: conflictResolution !== undefined ? { conflictResolution } : {},
        isConfigured: true,
        jobPrimary: true,
      },
    });
    edges.push({
      id: `edge-${lastId}-${actionId}`,
      source: lastId,
      target: actionId,
      type: 'pipelineEdge',
      data: { condition: 'always' },
    });
    lastId = actionId;
  }

  // Create filter action node if filters exist
  const hasFilters =
    (job.filters.include && job.filters.include.length > 0) ||
    (job.filters.exclude && job.filters.exclude.length > 0) ||
    job.filters.minSize !== undefined ||
    job.filters.maxSize !== undefined ||
    // Only a stored choice OTHER than the mode's default needs a node to show it.
    (job.filters.includeHidden !== undefined &&
      job.filters.includeHidden !== dotFilesDefaultForJobType(job.type));

  if (hasFilters) {
    const filterId = `node-${nodeIndex++}`;
    nodes.push({
      id: filterId,
      type: 'pipelineNode',
      position: { x: NODE_START_X + NODE_SPACING_X * nodes.length, y: NODE_Y },
      data: {
        category: 'action',
        nodeType: 'filter',
        label: 'pipeline.nodes.filter',
        icon: 'filter',
        // An unset size stays unset: '' is not a number, and the workflow
        // schema refuses it should the job ever be converted (#6).
        config: {
          include: job.filters.include?.join(', ') ?? '',
          exclude: job.filters.exclude?.join(', ') ?? '',
          ...(job.filters.minSize !== undefined ? { minSize: job.filters.minSize } : {}),
          ...(job.filters.maxSize !== undefined ? { maxSize: job.filters.maxSize } : {}),
          includeHidden: job.filters.includeHidden ?? false,
        },
        isConfigured: true,
      },
    });
    edges.push({
      id: `edge-${lastId}-${filterId}`,
      source: lastId,
      target: filterId,
      type: 'pipelineEdge',
      data: { condition: 'always' },
    });
    lastId = filterId;
  }

  // Create destination node
  const destNodeType = `${job.destination.type}-dest`;
  const destDef = getNodeDefinition(destNodeType);
  const destConfig: Record<string, unknown> = { ...job.destination };
  delete destConfig['type'];

  const destId = `node-${nodeIndex++}`;
  nodes.push({
    id: destId,
    type: 'pipelineNode',
    position: { x: NODE_START_X + NODE_SPACING_X * nodes.length, y: NODE_Y },
    data: {
      category: 'destination',
      nodeType: destNodeType,
      label: destDef?.labelKey ?? 'Destination',
      icon: destDef?.icon ?? 'folder',
      config: destConfig,
      isConfigured: true,
    },
  });

  edges.push({
    id: `edge-${lastId}-${destId}`,
    source: lastId,
    target: destId,
    type: 'pipelineEdge',
  });

  const metadata: PipelineMetadata = {
    name: job.name,
    description: job.description,
    triggers: job.triggers.map(triggerToMetaTrigger),
    enabled: job.enabled,
    jobSettings: {
      type: job.type,
      options: job.options,
      ...(job.filters.includeHidden !== undefined
        ? { includeHidden: job.filters.includeHidden }
        : {}),
    },
  };

  return { nodes, edges, metadata };
}

// ── Decompile: Workflow → Pipeline ─────────────────────────────────────

/** Map workflow step type back to pipeline node type. */
function mapStepTypeToNodeType(stepType: string, config: Record<string, unknown>): string {
  switch (stepType) {
    case 'source': {
      const locType = typeof config['type'] === 'string' ? config['type'] : 'local';
      return `${locType}-source`;
    }
    case 'copy':
      return 'copy-action';
    case 'move':
      return 'move-action';
    case 'delete':
      return 'delete-action';
    case 'delete-condition':
      return 'delete-condition-action';
    case 'pack':
      return 'pack-action';
    case 'backup':
      return 'backup-action';
    case 'retention':
      return 'retention-action';
    case 'wait':
      return 'wait-action';
    case 'filter':
      return 'filter';
    case 'destination': {
      const locType = typeof config['type'] === 'string' ? config['type'] : 'local';
      return `${locType}-dest`;
    }
    default:
      return stepType;
  }
}

/** Determine the node category from the step type. */
function stepTypeToCategory(stepType: string): 'source' | 'action' | 'destination' {
  if (stepType === 'source') return 'source';
  if (stepType === 'destination') return 'destination';
  return 'action';
}

/**
 * Review 2026-11-12 (3) #10: a stored filter step without `includeHidden`
 * leaves dot-files out (the executor reads it as false). Shown and saved as
 * that, so opening and saving it never switches them on behind the user's back
 * — the box's "include" default is for new filter nodes only.
 */
function hiddenFormOf(step: {
  type: string;
  config: Record<string, unknown>;
}): Record<string, unknown> {
  if (step.type !== 'filter' || typeof step.config['includeHidden'] === 'boolean') return {};
  return { includeHidden: false };
}

/**
 * Convert a Workflow into a visual pipeline graph (nodes + edges).
 * Used when editing an existing workflow in the pipeline editor.
 */
export function decompileWorkflow(workflow: Workflow): {
  nodes: Node<PipelineNodeData>[];
  edges: Edge[];
  metadata: PipelineMetadata;
} {
  const nodes: Node<PipelineNodeData>[] = [];
  const edges: Edge[] = [];

  // Topological sort for X positions
  const incomingSet = new Set(workflow.edges.map((e) => e.to));
  const rootIds = workflow.steps.filter((s) => !incomingSet.has(s.id)).map((s) => s.id);

  // BFS to assign levels (X positions)
  const levelMap = new Map<string, number>();
  const queue = rootIds.map((id) => ({ id, level: 0 }));
  while (queue.length > 0) {
    const { id, level } = queue.shift()!;
    if (levelMap.has(id)) continue;
    levelMap.set(id, level);
    for (const edge of workflow.edges) {
      if (edge.from === id && !levelMap.has(edge.to)) {
        queue.push({ id: edge.to, level: level + 1 });
      }
    }
  }

  // Build nodes
  for (const step of workflow.steps) {
    const nodeType = mapStepTypeToNodeType(step.type, step.config);
    const category = stepTypeToCategory(step.type);
    const def = getNodeDefinition(nodeType);
    const level = levelMap.get(step.id) ?? 0;

    nodes.push({
      id: step.id,
      type: 'pipelineNode',
      position: { x: NODE_START_X + NODE_SPACING_X * level, y: NODE_Y },
      data: {
        category,
        nodeType,
        label: def?.labelKey ?? `pipeline.nodes.${step.type}`,
        icon: def?.icon ?? 'folder',
        config: { ...step.config, ...hiddenFormOf(step), ...retryFormOf(step) },
        isConfigured: true,
      },
    });
  }

  // Build edges
  for (const wfEdge of workflow.edges) {
    edges.push({
      id: wfEdge.id,
      source: wfEdge.from,
      target: wfEdge.to,
      type: 'pipelineEdge',
      data: { condition: wfEdge.condition ?? 'always' },
    });
  }

  const metadata: PipelineMetadata = {
    name: workflow.name,
    description: workflow.description,
    triggers: workflow.triggers.map(triggerToMetaTrigger),
    enabled: workflow.enabled,
  };

  return { nodes, edges, metadata };
}

// ── Compile: Pipeline → Workflow ───────────────────────────────────────────

/**
 * Convert a visual DAG pipeline into a CreateWorkflowPayload for the
 * SyncVault Workflow REST API.  Unlike compilePipeline() this supports
 * multiple source nodes, multiple destination nodes, and arbitrary DAG edges.
 */
export function compileWorkflow(
  nodes: Node<PipelineNodeData>[],
  edges: Edge[],
  metadata: PipelineMetadata,
): CreateWorkflowPayload {
  const realNodes = nodes.filter((n) => n.type !== 'addNode');

  const steps = realNodes.map((node) => {
    const type = mapNodeTypeToStepType(node.data.nodeType);
    const config = toStepConfig(node.data.config, type);
    // Review 2026-11-12 (3) #10: a filter box left alone means the "include"
    // default it shows; the executor reads a missing value as "leave out".
    if (type === 'filter' && typeof config['includeHidden'] !== 'boolean') {
      config['includeHidden'] = true;
    }
    return { id: node.id, type, config, ...stepRetry(node.data.config) };
  });

  const workflowEdges = edges
    .filter((e) => !e.target.startsWith('add-node') && !e.source.startsWith('add-node'))
    .map((e) => {
      const condition = (
        typeof e.data?.['condition'] === 'string' ? e.data['condition'] : 'always'
      ) as EdgeCondition;

      return { id: e.id, from: e.source, to: e.target, condition };
    });

  // Review 2026-11-12 (3) #79: the workflow's own triggers only. An edge
  // trigger an older editor left on a graph is ignored — the engine has none
  // per edge, and folding it in made the whole workflow run on it.
  const triggers: Trigger[] = metadata.triggers.map(metaTriggerToTrigger);

  if (triggers.length === 0) {
    triggers.push({ type: TriggerType.Manual });
  }

  return {
    name: metadata.name,
    description: metadata.description,
    steps,
    edges: workflowEdges,
    triggers,
    enabled: metadata.enabled ?? true,
  };
}

/**
 * Keys the node registry puts in a node's config for the EDITOR's benefit that
 * are NOT part of a workflow step's `config`: they become the step-level
 * `retryCount` / `retryDelayMs` fields instead.
 *
 * Every `*ConfigSchema` in `core/src/models/workflow-schemas.ts` is
 * `.strict()`, so forwarding the node config verbatim made
 * `WorkflowStepSchema.safeParse` fail with `Unrecognized keys: retry,
 * retryCount, retryDelayMs` the moment a user ticked "retry on failure" in the
 * advanced editor. Loud, but the same bug class already fixed once in
 * `simple-job-mapping.ts` — this is its sibling construction site.
 */
const EDITOR_ONLY_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'retry',
  'retryCount',
  'retryDelayMs',
]);

/** Bounds of the step-level retry fields in `WorkflowStepSchema`. */
const MAX_RETRY_COUNT = 10;
const MAX_RETRY_DELAY_MS = 10 * 60 * 1000;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clampInt(value: number, max: number): number {
  return Math.min(max, Math.max(0, Math.round(value)));
}

/**
 * The step's retry fields as the editor's form holds them (review 2026-11-12
 * #36). A step that retries ticks the box and shows its numbers; one that
 * does not leaves the count unset, so ticking the box shows the default.
 */
function retryFormOf(step: { retryCount: number; retryDelayMs: number }): Record<string, unknown> {
  if (step.retryCount > 0) {
    return { retry: true, retryCount: step.retryCount, retryDelayMs: step.retryDelayMs };
  }
  return step.retryDelayMs !== RETRY_DEFAULTS.delayMs
    ? { retry: false, retryDelayMs: step.retryDelayMs }
    : { retry: false };
}

/**
 * The step-level retry fields from the form: the checkbox decides, a number
 * left alone or cleared means the default the form showed, and the result
 * stays inside what the service accepts (review 2026-11-12 #36).
 */
function stepRetry(config: Record<string, unknown>): { retryCount: number; retryDelayMs: number } {
  const delay = finiteNumber(config['retryDelayMs']) ?? RETRY_DEFAULTS.delayMs;
  const retryDelayMs = clampInt(delay, MAX_RETRY_DELAY_MS);
  if (config['retry'] !== true) return { retryCount: 0, retryDelayMs };
  const count = finiteNumber(config['retryCount']) ?? RETRY_DEFAULTS.count;
  return { retryCount: clampInt(count, MAX_RETRY_COUNT), retryDelayMs };
}

const NO_HIDDEN_CONFIG_KEYS: ReadonlySet<string> = new Set();

/**
 * Config field keys the editor must not offer for this graph.
 *
 * The retry fields are per-STEP settings that only a Workflow carries. A graph
 * the editor saves through the Job API has nowhere to put them — the job-level
 * retry options were never read by the engine and have been removed — so
 * offering them there would let the user configure a retry that silently never
 * happens. Mirrors the routing in `PipelineEditorPage.handleSave`.
 */
export function hiddenConfigKeysForGraph(
  nodes: Node<PipelineNodeData>[],
  { isWorkflowEdit }: { isWorkflowEdit: boolean },
): ReadonlySet<string> {
  if (isWorkflowEdit || requiresWorkflowApi(nodes)) return NO_HIDDEN_CONFIG_KEYS;
  return EDITOR_ONLY_CONFIG_KEYS;
}

/** Step types whose config carries a `conflictResolution` (review 2026-11-12 #69). */
const CONFLICT_STEP_TYPES: ReadonlySet<string> = new Set(['copy', 'move', 'destination']);

/**
 * The config keys each step type's `.strict()` schema accepts
 * (core `workflow-schemas.ts`). Review 2026-11-12 #34: the editor kept keys
 * of its own in a node's config (a wait mode, an FTP host, a job's conflict
 * strategy) and forwarded them, so the service refused the whole workflow.
 * A step type not listed here (a removed legacy one) is forwarded as it is
 * and refused loudly, as the legacy-steps banner says.
 */
const STEP_CONFIG_KEYS: Readonly<Record<string, readonly string[]>> = {
  source: ['path', 'localPath'],
  destination: ['path', 'conflictResolution'],
  copy: ['destPath', 'conflictResolution'],
  move: ['destPath', 'conflictResolution'],
  delete: [],
  'delete-condition': ['olderThanDays', 'largerThanKb', 'nameRegex'],
  pack: ['destDir', 'archiveName', 'format', 'outputName'],
  backup: ['destDir', 'nameTemplate', 'packed', 'format'],
  retention: ['destDir', 'keepCount'],
  wait: ['waitMinutes'],
  filter: ['include', 'exclude', 'minSize', 'maxSize', 'includeHidden'],
};

/** Keys whose schema is a number: an empty or cleared field means "not set". */
const NUMERIC_STEP_KEYS: ReadonlySet<string> = new Set([
  'olderThanDays',
  'largerThanKb',
  'keepCount',
  'waitMinutes',
  'minSize',
  'maxSize',
]);

function isConflictResolution(value: unknown): boolean {
  return CONFLICT_RESOLUTIONS.some((r) => r === value);
}

/**
 * A node's config minus the keys that belong on the step, not in it.
 *
 * `conflictResolution` goes to a copy / move / destination step only, and only
 * with a value the engine carries out. Anything else (a legacy
 * "copy-with-timestamp", an empty select) is left out — the step's
 * `.strict()` schema would otherwise refuse the whole workflow, and the
 * engine's default (`overwrite-if-newer`) applies.
 */
function toStepConfig(config: Record<string, unknown>, stepType: string): Record<string, unknown> {
  const allowed = STEP_CONFIG_KEYS[stepType];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (EDITOR_ONLY_CONFIG_KEYS.has(key)) continue;
    if (allowed !== undefined && !allowed.includes(key)) continue;
    if (value === undefined) continue;
    if (NUMERIC_STEP_KEYS.has(key) && finiteNumber(value) === undefined) continue;
    if (
      key === 'conflictResolution' &&
      (!CONFLICT_STEP_TYPES.has(stepType) || !isConflictResolution(value))
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function mapNodeTypeToStepType(nodeType: string): string {
  const mapping: Record<string, string> = {
    'local-source': 'source',
    'ftp-source': 'source',
    'sftp-source': 'source',
    filter: 'filter',
    'copy-action': 'copy',
    'move-action': 'move',
    'delete-action': 'delete',
    'delete-condition-action': 'delete-condition',
    'pack-action': 'pack',
    'backup-action': 'backup',
    'retention-action': 'retention',
    'wait-action': 'wait',
    'local-dest': 'destination',
    'ftp-dest': 'destination',
    'sftp-dest': 'destination',
  };
  return mapping[nodeType] ?? nodeType;
}
