// ---------------------------------------------------------------------------
// SyncVault — Pipeline Compiler
// ---------------------------------------------------------------------------
// Converts between the visual pipeline graph and the Job/Workflow API model.
// ---------------------------------------------------------------------------

import type { Node, Edge } from '@xyflow/react';
import type { Job, Location, FileFilter, JobOptions, Trigger, Workflow } from '@syncvault/core';
import { JobType, TriggerType, ConflictStrategy } from '@syncvault/core';
import type { PipelineNodeData, PipelineMetadata, PipelineError, EdgeCondition } from './types.js';
import type { CreateJobPayload, CreateWorkflowPayload } from '../hooks/useServiceApi.js';
import { getNodeDefinition } from './node-registry.js';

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
      return { type: TriggerType.Schedule, cron: t.cron ?? '' };
    case TriggerType.FileWatcher:
      return { type: TriggerType.FileWatcher, debounceMs: t.debounceMs };
    case TriggerType.FileAdded:
      return { type: TriggerType.FileAdded, debounceMs: t.debounceMs };
    case TriggerType.FileDeleted:
      return { type: TriggerType.FileDeleted, debounceMs: t.debounceMs };
    case TriggerType.DriveConnect:
      return { type: TriggerType.DriveConnect };
    case TriggerType.SystemStart:
      return { type: TriggerType.SystemStart };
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

/** Action types that are always terminal (no output). */
const ALWAYS_TERMINAL = new Set(['delete-action', 'delete-condition-action']);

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

  return errors;
}

// ── Compile: Pipeline → Job ────────────────────────────────────────────────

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
  const jobType: JobType = JobType.Backup;
  let versionBackup = false;

  for (const node of ordered) {
    const { category, nodeType, config } = node.data;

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
        if (config['includeHidden']) {
          filters.includeHidden = true;
        }
      } else if (nodeType === 'version-backup') {
        versionBackup = true;
      }
      // encrypt is handled at backup level, no special mapping needed
    }
  }

  const triggers: Trigger[] = metadata.triggers.map(metaTriggerToTrigger);

  // Default to manual if no triggers specified
  if (triggers.length === 0) {
    triggers.push({ type: TriggerType.Manual });
  }

  // Read conflictResolution from any action/destination node that carries it,
  // falling back to NewerWins when no node specifies it.
  let conflictStrategy: ConflictStrategy = ConflictStrategy.NewerWins;
  for (const node of ordered) {
    const cr = node.data.config['conflictResolution'];
    if (typeof cr === 'string' && cr !== '') {
      // Map UI values (from node-registry CONFLICT_FIELDS) to ConflictStrategy enum
      const uiToEnum: Record<string, ConflictStrategy> = {
        overwrite: ConflictStrategy.SourceWins,
        'source-wins': ConflictStrategy.SourceWins,
        'overwrite-if-newer': ConflictStrategy.NewerWins,
        'newer-wins': ConflictStrategy.NewerWins,
        skip: ConflictStrategy.NewerWins, // closest match — skip has no enum equivalent
        'copy-with-timestamp': ConflictStrategy.NewerWins, // closest match
        manual: ConflictStrategy.Manual,
      };
      conflictStrategy = uiToEnum[cr] ?? ConflictStrategy.NewerWins;
      break;
    }
  }

  const options: JobOptions = {
    conflictStrategy,
    retryCount: 3,
    retryDelayMs: 5000,
    versionBackup,
    deleteOrphans: false,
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
    enabled: true,
  };
}

// ── Decompile: Job → Pipeline ──────────────────────────────────────────────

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
    // TODO: When sync-one-action / sync-two-action node types are added to the
    // registry, map JobType.SyncOne and JobType.SyncTwo to the corresponding
    // node types here. For now, all job types decompile to 'copy-action'.
    const actionNodeType = 'copy-action';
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
        config: {
          conflictStrategy: job.options.conflictStrategy,
          retryCount: job.options.retryCount,
          retryDelayMs: job.options.retryDelayMs,
          deleteOrphans: job.options.deleteOrphans,
        },
        isConfigured: true,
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
    job.filters.includeHidden === true;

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
        config: {
          include: job.filters.include?.join(', ') ?? '',
          exclude: job.filters.exclude?.join(', ') ?? '',
          minSize: job.filters.minSize ?? '',
          maxSize: job.filters.maxSize ?? '',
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

  // Create version-backup action node if enabled
  if (job.options.versionBackup) {
    const vbId = `node-${nodeIndex++}`;
    nodes.push({
      id: vbId,
      type: 'pipelineNode',
      position: { x: NODE_START_X + NODE_SPACING_X * nodes.length, y: NODE_Y },
      data: {
        category: 'action',
        nodeType: 'version-backup',
        label: 'pipeline.nodes.versionBackup',
        icon: 'layers',
        config: {},
        isConfigured: true,
      },
    });
    edges.push({
      id: `edge-${lastId}-${vbId}`,
      source: lastId,
      target: vbId,
      type: 'pipelineEdge',
      data: { condition: 'always' },
    });
    lastId = vbId;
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
    case 'compare':
      return 'compare-action';
    case 'wait':
      return 'wait-action';
    case 'email':
      return 'email-action';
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
        config: step.config,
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

  const steps = realNodes.map((node) => ({
    id: node.id,
    type: mapNodeTypeToStepType(node.data.nodeType),
    config: node.data.config,
    retryCount:
      typeof node.data.config['retryCount'] === 'number' ? node.data.config['retryCount'] : 0,
    retryDelayMs:
      typeof node.data.config['retryDelayMs'] === 'number'
        ? node.data.config['retryDelayMs']
        : 5000,
  }));

  const workflowEdges = edges
    .filter((e) => !e.target.startsWith('add-node') && !e.source.startsWith('add-node'))
    .map((e) => {
      const condition = (
        typeof e.data?.['condition'] === 'string' ? e.data['condition'] : 'always'
      ) as EdgeCondition;

      const edgeTrigger = e.data?.['trigger'] as Record<string, unknown> | undefined;
      const trigger =
        edgeTrigger && typeof edgeTrigger === 'object' && edgeTrigger['type']
          ? (edgeTrigger as { type: string; cron?: string; debounceMs?: number })
          : undefined;

      return { id: e.id, from: e.source, to: e.target, condition, ...(trigger ? { trigger } : {}) };
    });

  // Collect triggers: from metadata (global) + edge triggers
  const triggers: Trigger[] = metadata.triggers.map(metaTriggerToTrigger);

  // Also include edge triggers in the workflow-level triggers list
  for (const e of edges) {
    const edgeTrigger = e.data?.['trigger'] as Record<string, unknown> | undefined;
    if (edgeTrigger && typeof edgeTrigger === 'object' && typeof edgeTrigger['type'] === 'string') {
      triggers.push(
        metaTriggerToTrigger({
          type: edgeTrigger['type'],
          cron: typeof edgeTrigger['cron'] === 'string' ? edgeTrigger['cron'] : undefined,
          debounceMs:
            typeof edgeTrigger['debounceMs'] === 'number' ? edgeTrigger['debounceMs'] : undefined,
        }),
      );
    }
  }

  if (triggers.length === 0) {
    triggers.push({ type: TriggerType.Manual });
  }

  return {
    name: metadata.name,
    description: metadata.description,
    steps,
    edges: workflowEdges,
    triggers,
    enabled: true,
  };
}

function mapNodeTypeToStepType(nodeType: string): string {
  const mapping: Record<string, string> = {
    'local-source': 'source',
    'ftp-source': 'source',
    'sftp-source': 'source',
    filter: 'filter',
    encrypt: 'encrypt',
    'version-backup': 'version-backup',
    'copy-action': 'copy',
    'move-action': 'move',
    'delete-action': 'delete',
    'delete-condition-action': 'delete-condition',
    'pack-action': 'pack',
    'compare-action': 'compare',
    'wait-action': 'wait',
    'email-action': 'email',
    'local-dest': 'destination',
    'ftp-dest': 'destination',
    'sftp-dest': 'destination',
  };
  return mapping[nodeType] ?? nodeType;
}
