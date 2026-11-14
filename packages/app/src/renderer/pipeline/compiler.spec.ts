// ---------------------------------------------------------------------------
// SyncVault — Pipeline Compiler Tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import type { Node, Edge } from '@xyflow/react';
import type { Job, Workflow } from '@syncvault/core';
import {
  JobType,
  TriggerType,
  ConflictStrategy,
  WorkflowStepSchema,
  TriggerSchema,
} from '@syncvault/core';
import {
  compilePipeline,
  decompilePipeline,
  validatePipeline,
  compileWorkflow,
  decompileWorkflow,
  requiresWorkflowApi,
  hiddenConfigKeysForGraph,
  initialNodeConfig,
  JobConflictUnsupportedError,
} from './compiler.js';
import type { PipelineNodeData, PipelineMetadata } from './types.js';
import { buildJobPayload, defaultSimpleForm } from '../pages/simple-job-mapping.js';
import { NODE_REGISTRY } from './node-registry.js';

// ── Helpers ────────────────────────────────────────────────────────────────

function makeNode(
  id: string,
  category: PipelineNodeData['category'],
  nodeType: string,
  config: Record<string, unknown> = {},
  isConfigured = true,
): Node<PipelineNodeData> {
  return {
    id,
    type: 'pipelineNode',
    position: { x: 0, y: 0 },
    data: {
      category,
      nodeType,
      label: `pipeline.nodes.${nodeType}`,
      icon: 'folder',
      config,
      isConfigured,
    },
  };
}

function makeEdge(source: string, target: string): Edge {
  return {
    id: `edge-${source}-${target}`,
    source,
    target,
    type: 'pipelineEdge',
  };
}

const baseMeta: PipelineMetadata = {
  name: 'Test Job',
  description: 'Test description',
  triggers: [{ type: TriggerType.Manual }],
};

// ── compilePipeline ────────────────────────────────────────────────────────

describe('compilePipeline', () => {
  it('compiles local source + local dest into a Job payload', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const edges = [makeEdge('s1', 'd1')];

    const result = compilePipeline(nodes, edges, baseMeta);

    expect(result.name).toBe('Test Job');
    expect(result.type).toBe(JobType.Backup);
    expect(result.source).toEqual({ type: 'local', path: 'C:\\Source' });
    expect(result.destination).toEqual({ type: 'local', path: 'D:\\Backup' });
    expect(result.enabled).toBe(true);
  });

  it('compiles FTP source + SFTP dest', () => {
    const nodes = [
      makeNode('s1', 'source', 'ftp-source', {
        host: 'ftp.example.com',
        port: 21,
        username: 'user',
        password: 'pass',
        path: '/data',
        secure: true,
      }),
      makeNode('d1', 'destination', 'sftp-dest', {
        host: 'sftp.example.com',
        port: 22,
        username: 'sftpuser',
        password: 'sftppass',
        path: '/backup',
      }),
    ];
    const edges = [makeEdge('s1', 'd1')];

    const result = compilePipeline(nodes, edges, baseMeta);

    expect(result.source).toEqual({
      type: 'ftp',
      host: 'ftp.example.com',
      port: 21,
      username: 'user',
      password: 'pass',
      path: '/data',
      secure: true,
    });
    expect(result.destination).toEqual({
      type: 'sftp',
      host: 'sftp.example.com',
      port: 22,
      username: 'sftpuser',
      password: 'sftppass',
      privateKey: undefined,
      path: '/backup',
    });
  });

  it('compiles source + filter + dest with filters populated', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('f1', 'action', 'filter', {
        include: '*.jpg, *.png',
        exclude: 'thumbs.db',
        minSize: 1024,
        includeHidden: true,
      }),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const edges = [makeEdge('s1', 'f1'), makeEdge('f1', 'd1')];

    const result = compilePipeline(nodes, edges, baseMeta);

    expect(result.filters.include).toEqual(['*.jpg', '*.png']);
    expect(result.filters.exclude).toEqual(['thumbs.db']);
    expect(result.filters.minSize).toBe(1024);
    expect(result.filters.includeHidden).toBe(true);
  });

  // B4 (audit v0.4.2): the `version-backup` action node was removed —
  // the corresponding executor branch was a pass-through stub.

  // Owner decision: the job-level retryCount / retryDelayMs / versionBackup
  // options were never read by the engine and are gone. The compiled Job must
  // not carry them — even when a node in the graph has per-step retry config,
  // which only a Workflow can honour.
  it('emits no job-level retry or versionBackup options', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('f1', 'action', 'filter', { include: '*.txt', retry: true, retryCount: 5 }),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const edges = [makeEdge('s1', 'f1'), makeEdge('f1', 'd1')];

    const result = compilePipeline(nodes, edges, baseMeta);

    expect(result.options).toEqual({
      conflictStrategy: ConflictStrategy.NewerWins,
      deleteOrphans: false,
    });
  });

  it('defaults to manual trigger when no triggers provided', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const edges = [makeEdge('s1', 'd1')];
    const meta: PipelineMetadata = { name: 'Test', triggers: [] };

    const result = compilePipeline(nodes, edges, meta);

    expect(result.triggers).toEqual([{ type: TriggerType.Manual }]);
  });

  it('passes through trigger cron and debounce', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const edges = [makeEdge('s1', 'd1')];
    const meta: PipelineMetadata = {
      name: 'Test',
      triggers: [{ type: TriggerType.Schedule, cron: '0 2 * * *' }],
    };

    const result = compilePipeline(nodes, edges, meta);

    const trigger = result.triggers[0];
    expect(trigger?.type).toBe(TriggerType.Schedule);
    expect(trigger?.type === TriggerType.Schedule ? trigger.cron : undefined).toBe('0 2 * * *');
  });

  // Owner decision: the drive-connect trigger never fired anything. It is no
  // longer offered, and a stored one is saved back as the manual trigger it
  // effectively always was — instead of round-tripping a dead option.
  it('saves a legacy drive-connect trigger as manual', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const edges = [makeEdge('s1', 'd1')];
    const meta: PipelineMetadata = { name: 'Test', triggers: [{ type: 'drive-connect' }] };

    const result = compilePipeline(nodes, edges, meta);

    expect(result.triggers).toEqual([{ type: TriggerType.Manual }]);
  });
});

// ── decompilePipeline ──────────────────────────────────────────────────────

describe('decompilePipeline', () => {
  const baseJob: Job = {
    id: 'job-1',
    name: 'My Backup',
    description: 'Nightly backup',
    type: JobType.Backup,
    source: { type: 'local', path: 'C:\\Data' },
    destination: { type: 'local', path: 'D:\\Backup' },
    triggers: [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
    filters: {},
    options: {
      conflictStrategy: ConflictStrategy.NewerWins,
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  it('creates source, action and destination nodes', () => {
    const { nodes } = decompilePipeline(baseJob);

    // source + copy-action + destination
    expect(nodes.length).toBe(3);
    expect(nodes[0]?.data.category).toBe('source');
    expect(nodes[0]?.data.nodeType).toBe('local-source');
    expect(nodes[1]?.data.category).toBe('action');
    expect(nodes[1]?.data.nodeType).toBe('copy-action');
    expect(nodes[2]?.data.category).toBe('destination');
    expect(nodes[2]?.data.nodeType).toBe('local-dest');
  });

  it('creates edges connecting all nodes', () => {
    const { edges } = decompilePipeline(baseJob);

    // source → action → destination = 2 edges
    expect(edges.length).toBe(2);
    expect(edges[0]?.source).toBe('node-0');
    expect(edges[0]?.target).toBe('node-1');
    expect(edges[1]?.source).toBe('node-1');
    expect(edges[1]?.target).toBe('node-2');
  });

  it('creates filter node when job has filters', () => {
    const jobWithFilters: Job = {
      ...baseJob,
      filters: {
        include: ['*.jpg'],
        exclude: ['thumbs.db'],
      },
    };

    const { nodes, edges } = decompilePipeline(jobWithFilters);

    // source + copy-action + filter + dest = 4 nodes, 3 edges
    expect(nodes.length).toBe(4);
    const filterNode = nodes.find((n) => n.data.nodeType === 'filter');
    expect(filterNode).toBeDefined();
    expect(filterNode?.data.config['include']).toBe('*.jpg');
    expect(edges.length).toBe(3);
  });

  // B4 (audit v0.4.2): decompile no longer emits a version-backup pipeline
  // node. The job-level versionBackup / retryCount / retryDelayMs options
  // themselves are gone too (never read by the engine): a job stored by an
  // older version still carries them, and decompiling it must neither emit a
  // version-backup node nor copy the dead retry values onto the copy node.
  it('ignores the removed legacy job options of an old stored job', () => {
    // Test-only cast: a row persisted before the options were removed from
    // the core type — exactly the legacy input this guards.
    const legacyJob = {
      ...baseJob,
      options: { ...baseJob.options, versionBackup: true, retryCount: 3, retryDelayMs: 5000 },
    } as unknown as Job;

    const { nodes } = decompilePipeline(legacyJob);

    expect(nodes.find((n) => n.data.nodeType === 'version-backup')).toBeUndefined();
    const copyNode = nodes.find((n) => n.data.nodeType === 'copy-action');
    expect(copyNode?.data.config).not.toHaveProperty('retryCount');
    expect(copyNode?.data.config).not.toHaveProperty('retryDelayMs');
  });

  it('shows a legacy drive-connect trigger as manual (no longer offered)', () => {
    // Test-only cast: a row persisted before the trigger type was removed
    // from the core union — exactly the legacy input this guards.
    const legacyJob = {
      ...baseJob,
      triggers: [{ type: 'drive-connect' }],
    } as unknown as Job;
    const { metadata } = decompilePipeline(legacyJob);
    expect(metadata.triggers).toEqual([{ type: TriggerType.Manual }]);
  });

  it('extracts metadata correctly', () => {
    const { metadata } = decompilePipeline(baseJob);

    expect(metadata.name).toBe('My Backup');
    expect(metadata.description).toBe('Nightly backup');
    expect(metadata.triggers[0]?.type).toBe(TriggerType.Schedule);
    expect(metadata.triggers[0]?.cron).toBe('0 3 * * *');
  });

  it('handles FTP source in decompilation', () => {
    const ftpJob: Job = {
      ...baseJob,
      source: {
        type: 'ftp',
        host: 'ftp.example.com',
        port: 21,
        username: 'user',
        password: 'pass',
        path: '/data',
        secure: false,
      },
    };

    const { nodes } = decompilePipeline(ftpJob);

    expect(nodes[0]?.data.nodeType).toBe('ftp-source');
    expect(nodes[0]?.data.config['host']).toBe('ftp.example.com');
    expect(nodes[0]?.data.config['port']).toBe(21);
  });
});

// ── Roundtrip ──────────────────────────────────────────────────────────────

describe('roundtrip', () => {
  it('decompile then compile maintains structure', () => {
    const job: Job = {
      id: 'job-rt',
      name: 'Roundtrip Test',
      description: '',
      type: JobType.Backup,
      source: { type: 'local', path: 'C:\\A' },
      destination: { type: 'local', path: 'D:\\B' },
      triggers: [{ type: TriggerType.Manual }],
      filters: { include: ['*.txt'] },
      options: {
        conflictStrategy: ConflictStrategy.NewerWins,
        deleteOrphans: false,
      },
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
    };

    const { nodes, edges, metadata } = decompilePipeline(job);
    const payload = compilePipeline(nodes, edges, metadata);

    expect(payload.name).toBe(job.name);
    expect(payload.source).toEqual(job.source);
    expect(payload.destination).toEqual(job.destination);
    expect(payload.filters.include).toEqual(job.filters.include);
    expect(payload.options).toEqual(job.options);
  });
});

// ── validatePipeline ───────────────────────────────────────────────────────

describe('validatePipeline', () => {
  // Review: a legacy FTP / SFTP node maps to the step type 'source' /
  // 'destination', whose config allowlist keeps only `path`. Compiled into a
  // workflow, an FTP source became a LOCAL folder source nobody chose, and the
  // original job was deleted. Such a graph is refused before any save.
  it.each(['ftp-source', 'sftp-source'])('refuses a legacy %s node', (nodeType) => {
    const nodes = [
      makeNode('s1', 'source', nodeType, { host: 'ftp.example.com', path: '/backup' }),
      makeNode('b1', 'action', 'backup-action', { destDir: '/out', format: 'zip' }),
    ];
    const errors = validatePipeline(nodes, [makeEdge('s1', 'b1')]);
    expect(errors).toContainEqual(
      expect.objectContaining({ nodeId: 's1', messageKey: 'pipeline.errorAdapterNotWired' }),
    );
  });

  it.each(['ftp-dest', 'sftp-dest'])('refuses a legacy %s node', (nodeType) => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('d1', 'destination', nodeType, { host: 'h', path: '/backup' }),
    ];
    const errors = validatePipeline(nodes, [makeEdge('s1', 'd1')]);
    expect(errors).toContainEqual(
      expect.objectContaining({ nodeId: 'd1', messageKey: 'pipeline.errorAdapterNotWired' }),
    );
  });

  it('returns no-source error when pipeline has no source', () => {
    const nodes = [makeNode('d1', 'destination', 'local-dest', { path: '/out' })];
    const errors = validatePipeline(nodes, []);

    expect(errors.some((e) => e.type === 'no-source')).toBe(true);
  });

  it('returns no-destination error when pipeline has no destination', () => {
    const nodes = [makeNode('s1', 'source', 'local-source', { path: '/in' })];
    const errors = validatePipeline(nodes, []);

    expect(errors.some((e) => e.type === 'no-destination')).toBe(true);
  });

  it('returns unconfigured error for nodes not configured', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', {}, false),
      makeNode('d1', 'destination', 'local-dest', { path: '/out' }),
    ];
    const errors = validatePipeline(nodes, [makeEdge('s1', 'd1')]);

    expect(errors.some((e) => e.type === 'unconfigured')).toBe(true);
  });

  it('returns disconnected error for unconnected nodes', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('d1', 'destination', 'local-dest', { path: '/out' }),
    ];
    // No edges — both nodes are disconnected
    const errors = validatePipeline(nodes, []);

    expect(errors.some((e) => e.type === 'disconnected')).toBe(true);
  });

  it('returns no errors for a valid pipeline', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('d1', 'destination', 'local-dest', { path: '/out' }),
    ];
    const edges = [makeEdge('s1', 'd1')];
    const errors = validatePipeline(nodes, edges);

    expect(errors).toEqual([]);
  });

  it('copy-action with destination node passes validation', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('a1', 'action', 'copy-action', {}),
      makeNode('d1', 'destination', 'local-dest', { path: '/out' }),
    ];
    const edges = [makeEdge('s1', 'a1'), makeEdge('a1', 'd1')];
    const errors = validatePipeline(nodes, edges);

    expect(errors.some((e) => e.type === 'no-destination')).toBe(false);
  });

  it('copy-action WITHOUT destination requires destination node', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('a1', 'action', 'copy-action', {}),
    ];
    const edges = [makeEdge('s1', 'a1')];
    const errors = validatePipeline(nodes, edges);

    expect(errors.some((e) => e.type === 'no-destination')).toBe(true);
  });
});

// ── Task 7: backup + retention nodes ────────────────────────────────────

describe('backup + retention nodes', () => {
  function node(id: string, nodeType: string, config: Record<string, unknown>) {
    return {
      id,
      type: 'pipelineNode',
      position: { x: 0, y: 0 },
      data: {
        category: 'action' as const,
        nodeType,
        label: nodeType,
        icon: 'archive',
        config,
        isConfigured: true,
      },
    };
  }

  // No explicit PipelineMetadata annotation: `enabled` is not part of that
  // interface, and TS only excess-property-checks fresh object literals
  // assigned directly to a typed target — passing this named `const` through
  // compileWorkflow()'s parameter is a normal structural-assignability check,
  // which allows (and ignores) the extra field.
  const metadata = { name: 'meinesicherung', description: '', enabled: true, triggers: [] };

  it('compiles the backup node to a backup step, config intact', () => {
    const nodes = [
      node('backup-1', 'backup-action', {
        destDir: 'd:\\sicherung',
        nameTemplate: 'meinesicherung_%YYYY%MM%DD',
        packed: true,
        format: '7z',
      }),
    ];
    const payload = compileWorkflow(nodes, [], metadata);
    expect(payload.steps[0]?.type).toBe('backup');
    expect(payload.steps[0]?.config['nameTemplate']).toBe('meinesicherung_%YYYY%MM%DD');
  });

  it('compiles the retention node to a retention step', () => {
    const nodes = [
      node('retention-1', 'retention-action', { destDir: 'd:\\sicherung', keepCount: 3 }),
    ];
    const payload = compileWorkflow(nodes, [], metadata);
    expect(payload.steps[0]?.type).toBe('retention');
    expect(payload.steps[0]?.config['keepCount']).toBe(3);
  });

  it('preserves an on-success edge between the two', () => {
    const nodes = [
      node('backup-1', 'backup-action', {
        destDir: 'd:\\s',
        nameTemplate: 'x',
        packed: true,
        format: '7z',
      }),
      node('retention-1', 'retention-action', { destDir: 'd:\\s', keepCount: 3 }),
    ];
    const edges = [
      { id: 'e1', source: 'backup-1', target: 'retention-1', data: { condition: 'on-success' } },
    ];
    const payload = compileWorkflow(nodes, edges, metadata);
    expect(payload.edges[0]?.condition).toBe('on-success');
  });

  it('round-trips through decompileWorkflow without losing the node types', () => {
    const nodes = [
      node('backup-1', 'backup-action', {
        destDir: 'd:\\s',
        nameTemplate: 'x',
        packed: true,
        format: '7z',
      }),
    ];
    const payload = compileWorkflow(nodes, [], metadata);
    // Test-only cast: CreateWorkflowPayload uses a loose `type: string` per
    // step, while Workflow.steps is a literal-union discriminated type.
    // `as never` (never is assignable to/from anything) is the established
    // pattern for this in the codebase — see LogConsole.spec.tsx,
    // tray-manager.spec.ts. The runtime shape is exactly what
    // decompileWorkflow expects; only the compile-time type is loosened.
    const back = decompileWorkflow({ id: 'wf1', createdAt: 0, updatedAt: 0, ...payload } as never);
    expect(back.nodes[0]?.data.nodeType).toBe('backup-action');
  });

  it('round-trips an EMPTY-STRING destDir as an empty string, not dropped or defaulted', () => {
    // Fix round 1: an empty destDir on a retention step is the deliberate
    // "prune every destination in this workflow" state (decision b) — a
    // future refactor that helpfully strips or defaults empty strings would
    // silently widen a delete path. Pin the exact round-trip behavior so a
    // regression here is loud, not a passed-by-coincidence test.
    const nodes = [node('retention-1', 'retention-action', { destDir: '', keepCount: 3 })];
    const payload = compileWorkflow(nodes, [], metadata);
    expect(payload.steps[0]?.config['destDir']).toBe('');
    const back = decompileWorkflow({ id: 'wf1', createdAt: 0, updatedAt: 0, ...payload } as never);
    expect(back.nodes[0]?.data.config['destDir']).toBe('');
  });
});

// ---------------------------------------------------------------------------
// CRITICAL 4 — the advanced editor must not silently discard a Sicherung
// ---------------------------------------------------------------------------
// Three hand-maintained lists were never extended when `backup-action` and
// `retention-action` were added. Building the simplest correct graph
// (`source → backup-action → retention-action`) hit all three:
//   • `ALWAYS_TERMINAL` omitted both, so `validatePipeline` reported a false
//     "no destination" and blocked the save outright.
//   • adding a `local-dest` node to satisfy that made the graph valid — and
//     the routing then sent it to the OLD Job API, where `compilePipeline`
//     has no branch for either type and silently dropped `nameTemplate`,
//     `packed`, `format` and `keepCount`. The save reported success.
// Nothing drove either node type through `validatePipeline` or the routing
// decision, which is why it survived.

describe('advanced editor routing for the Sicherung node types', () => {
  function sicherungGraph(): Node<PipelineNodeData>[] {
    return [
      makeNode('src', 'source', 'local-source', { path: 'C:\\Daten' }),
      makeNode('bak', 'action', 'backup-action', {
        destDir: 'D:\\Sicherung',
        nameTemplate: 'meinesicherung_%YYYY%MM%DD',
        packed: true,
        format: '7z',
      }),
      makeNode('ret', 'action', 'retention-action', { destDir: 'D:\\Sicherung', keepCount: 3 }),
    ];
  }

  it('accepts source → backup → retention as a complete pipeline, with no destination node', () => {
    const nodes = sicherungGraph();
    const edges = [makeEdge('src', 'bak'), makeEdge('bak', 'ret')];
    const errors = validatePipeline(nodes, edges);
    expect(errors.map((e) => e.type)).not.toContain('no-destination');
    expect(errors).toEqual([]);
  });

  it('routes a graph containing either Sicherung node to the Workflow API', () => {
    expect(requiresWorkflowApi(sicherungGraph())).toBe(true);
    expect(
      requiresWorkflowApi([
        makeNode('src', 'source', 'local-source', { path: 'C:\\Daten' }),
        makeNode('ret', 'action', 'retention-action', { destDir: 'D:\\S', keepCount: 3 }),
      ]),
    ).toBe(true);
    // Unchanged for the plain single-source/single-destination job.
    expect(
      requiresWorkflowApi([
        makeNode('src', 'source', 'local-source', { path: 'C:\\Daten' }),
        makeNode('dst', 'destination', 'local-dest', { path: 'D:\\Kopie' }),
      ]),
    ).toBe(false);
  });

  it('refuses to compile a Sicherung node into a Job instead of dropping its config', () => {
    // Even with a destination node present — the shape a user reached for to
    // get past the false "no destination" error — the Job path must refuse
    // rather than emit a copy job that has lost nameTemplate/keepCount.
    const nodes = [
      ...sicherungGraph(),
      makeNode('dst', 'destination', 'local-dest', { path: 'D:\\K' }),
    ];
    const edges = [makeEdge('src', 'bak'), makeEdge('bak', 'ret'), makeEdge('ret', 'dst')];
    expect(() => compilePipeline(nodes, edges, baseMeta)).toThrow(/backup-action/);
  });

  // ── W2-17: `wait-action` had CRITICAL 4's exact defect ───────────────────
  //
  // Missing from the routing set, `source → wait-action → dest` went to the
  // OLD Job API. `compilePipeline` has no branch for it, a `Job` has nowhere
  // to put `waitMinutes`, and the save reported success — so the user built a
  // pipeline that waits and got one that does not.
  it('routes a wait-action graph to the Workflow API and keeps waitMinutes', () => {
    const nodes = [
      makeNode('src', 'source', 'local-source', { path: 'C:\\Daten' }),
      makeNode('wait', 'action', 'wait-action', { waitMode: 'time', waitMinutes: 15 }),
      makeNode('dst', 'destination', 'local-dest', { path: 'D:\\Kopie' }),
    ];
    const edges = [makeEdge('src', 'wait'), makeEdge('wait', 'dst')];

    expect(requiresWorkflowApi(nodes)).toBe(true);

    // …and the Job path refuses rather than silently dropping the wait.
    expect(() => compilePipeline(nodes, edges, baseMeta)).toThrow(/wait-action/);

    // The configuration survives the path it is actually routed to.
    const payload = compileWorkflow(nodes, edges, baseMeta);
    const waitStep = payload.steps.find((s) => s.type === 'wait');
    expect(waitStep?.config['waitMinutes']).toBe(15);
  });

  it('emits steps that the real WorkflowStepSchema accepts, retry fields and all', () => {
    // IMPORTANT 12: node-registry spreads RETRY_FIELDS into `backupAction`'s
    // configFields, so ticking "retry on failure" wrote `retry` /
    // `retryCount` / `retryDelayMs` into the step CONFIG — which every
    // `*ConfigSchema` rejects, being `.strict()`. Same bug class as the one
    // already fixed in simple-job-mapping.ts; this is its sibling site.
    const nodes = [
      makeNode('bak', 'action', 'backup-action', {
        destDir: 'D:\\Sicherung',
        nameTemplate: 'meinesicherung_%YYYY%MM%DD',
        packed: true,
        format: '7z',
        retry: true,
        retryCount: 3,
        retryDelayMs: 5000,
      }),
      makeNode('ret', 'action', 'retention-action', {
        destDir: 'D:\\Sicherung',
        keepCount: 3,
        retry: false,
        retryCount: 3,
        retryDelayMs: 5000,
      }),
    ];
    const payload = compileWorkflow(nodes, [], baseMeta);
    for (const step of payload.steps) {
      const parsed = WorkflowStepSchema.safeParse(step);
      expect(parsed.success, `step ${step.id}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
    }
    // The configuration itself is still there — stripping must not overreach.
    expect(payload.steps[0]?.config['nameTemplate']).toBe('meinesicherung_%YYYY%MM%DD');
    expect(payload.steps[1]?.config['keepCount']).toBe(3);
    // …and the retry intent survives where it belongs: on the step.
    expect(payload.steps[0]?.retryCount).toBe(3);
  });
});

// ── Conflict setting of copy / move / destination steps (review 2026-11-12 #69)

describe('conflict setting in a graph saved as a workflow (review 2026-11-12 #69)', () => {
  function graph(value: unknown): { nodes: Node<PipelineNodeData>[]; edges: Edge[] } {
    return {
      nodes: [
        makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
        makeNode('c1', 'action', 'copy-action', { conflictResolution: value }),
        makeNode('m1', 'action', 'move-action', { conflictResolution: value }),
        makeNode('d1', 'destination', 'local-dest', {
          path: 'D:\\Backup',
          conflictResolution: value,
        }),
      ],
      edges: [makeEdge('s1', 'c1'), makeEdge('c1', 'm1'), makeEdge('m1', 'd1')],
    };
  }

  it.each(['overwrite', 'overwrite-if-newer', 'skip'])(
    '"%s" reaches every copy / move / destination step and passes the real schema',
    (value) => {
      const { nodes, edges } = graph(value);
      const payload = compileWorkflow(nodes, edges, baseMeta);
      for (const step of payload.steps) {
        const parsed = WorkflowStepSchema.safeParse(step);
        expect(parsed.success, `step ${step.id}: ${JSON.stringify(parsed.error?.issues)}`).toBe(
          true,
        );
      }
      for (const type of ['copy', 'move', 'destination']) {
        expect(payload.steps.find((st) => st.type === type)?.config['conflictResolution']).toBe(
          value,
        );
      }
    },
  );

  it.each(['copy-with-timestamp', 'manual', ''])(
    'a value the engine has no meaning for ("%s") is left out, never a 400 on save',
    (value) => {
      const { nodes, edges } = graph(value);
      const payload = compileWorkflow(nodes, edges, baseMeta);
      for (const step of payload.steps) {
        expect(step.config).not.toHaveProperty('conflictResolution');
        expect(WorkflowStepSchema.safeParse(step).success).toBe(true);
      }
    },
  );
});

// ── Per-step retry fields in a graph saved as a Job ────────────────────────

describe('hiddenConfigKeysForGraph', () => {
  // A Job has no retry (the job-level retry options were dead and removed), so
  // the editor must not offer the per-step retry fields while the graph would
  // be saved through the Job API. On the Workflow path they are real.
  const jobGraph = (): Node<PipelineNodeData>[] => [
    makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
    makeNode('f1', 'action', 'filter', { include: '*.txt' }),
    makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
  ];

  it('hides the retry fields for a graph routed to the Job API', () => {
    const hidden = hiddenConfigKeysForGraph(jobGraph(), { isWorkflowEdit: false });
    expect([...hidden].sort()).toEqual(['retry', 'retryCount', 'retryDelayMs']);
  });

  it('hides nothing when the graph needs the Workflow API', () => {
    const nodes = [...jobGraph(), makeNode('d2', 'destination', 'local-dest', { path: 'E:\\X' })];
    expect(hiddenConfigKeysForGraph(nodes, { isWorkflowEdit: false }).size).toBe(0);
  });

  it('hides nothing while editing an existing workflow, even a simple one', () => {
    expect(hiddenConfigKeysForGraph(jobGraph(), { isWorkflowEdit: true }).size).toBe(0);
  });
});

// Review 2026-11-12 #33: a schedule trigger without a cron was compiled to
// `cron: ''`, which the service refuses (min length 1).
describe('schedule trigger without a cron (#33)', () => {
  const graph = (): { nodes: Node<PipelineNodeData>[]; edges: Edge[] } => ({
    nodes: [
      makeNode('s', 'source', 'local-source', { path: '/data/src' }),
      makeNode('d', 'destination', 'local-dest', { path: '/data/dst' }),
    ],
    edges: [makeEdge('s', 'd')],
  });

  it.each([undefined, '', '   '])('compiles cron %j to the default the picker shows', (cron) => {
    const meta: PipelineMetadata = { name: 'x', triggers: [{ type: 'schedule', cron }] };
    const { nodes, edges } = graph();
    for (const payload of [
      compilePipeline(nodes, edges, meta),
      compileWorkflow(nodes, edges, meta),
    ]) {
      expect(payload.triggers).toHaveLength(1);
      const parsed = TriggerSchema.safeParse(payload.triggers[0]);
      expect(parsed.success).toBe(true);
      expect(payload.triggers[0]).toEqual({ type: 'schedule', cron: '0 2 * * *' });
    }
  });
});

// Review 2026-11-12 #36: per-step retry was lost on every advanced-editor save
// (the editor never read it back), ticking the box alone stored 0, and
// unticking it kept retrying.
describe('per-step retry round trip (#36)', () => {
  function asWorkflow(payload: ReturnType<typeof compileWorkflow>): Workflow {
    // Test-only: CreateWorkflowPayload carries `type: string` per step,
    // Workflow a literal union; the runtime shape is the same (see above).
    return { id: 'wf-1', createdAt: 0, updatedAt: 0, ...payload } as never;
  }

  it('keeps the Sicherung backup step retry of the simple builder through the editor', () => {
    const built = buildJobPayload({
      ...defaultSimpleForm(),
      name: 'Sicherung',
      mode: 'backup',
      sources: ['/data/a'],
      destination: '/backup',
      nameTemplate: 'sicherung_%YYYY%MM%DD',
    });
    if (built.kind !== 'workflow') throw new Error('expected a workflow');
    const { nodes, edges, metadata } = decompileWorkflow(asWorkflow(built.payload));
    const again = compileWorkflow(nodes, edges, metadata);
    const backup = again.steps.find((st) => st.type === 'backup');
    expect(backup?.retryCount).toBe(3);
    expect(backup?.retryDelayMs).toBe(5000);
    expect(again.steps.find((st) => st.type === 'source')?.retryCount).toBe(0);
    for (const step of again.steps) {
      expect(WorkflowStepSchema.safeParse(step).success, step.id).toBe(true);
      expect(Object.keys(step.config)).not.toContain('retry');
      expect(Object.keys(step.config)).not.toContain('retryCount');
      expect(Object.keys(step.config)).not.toContain('retryDelayMs');
    }
  });

  it('seeds the form from the step', () => {
    const wf = asWorkflow({
      name: 'w',
      description: '',
      enabled: true,
      triggers: [],
      edges: [],
      steps: [
        { id: 'a', type: 'delete', config: {}, retryCount: 2, retryDelayMs: 1000 },
        { id: 'b', type: 'delete', config: {}, retryCount: 0, retryDelayMs: 5000 },
      ],
    });
    const { nodes } = decompileWorkflow(wf);
    expect(nodes[0]?.data.config).toEqual({ retry: true, retryCount: 2, retryDelayMs: 1000 });
    expect(nodes[1]?.data.config).toEqual({ retry: false });
  });

  function stepOf(config: Record<string, unknown>): { retryCount: number; retryDelayMs: number } {
    const payload = compileWorkflow(
      [makeNode('x', 'action', 'delete-action', config)],
      [],
      baseMeta,
    );
    const step = payload.steps[0];
    if (!step) throw new Error('no step');
    return { retryCount: step.retryCount, retryDelayMs: step.retryDelayMs };
  }

  it('ticking the box alone retries with the defaults shown', () => {
    expect(stepOf({ retry: true })).toEqual({ retryCount: 3, retryDelayMs: 5000 });
  });

  it('a cleared count falls back to the default shown', () => {
    expect(stepOf({ retry: true, retryCount: '', retryDelayMs: '' })).toEqual({
      retryCount: 3,
      retryDelayMs: 5000,
    });
  });

  it('unticking turns retry off even with a count left in the form', () => {
    expect(stepOf({ retry: false, retryCount: 5 }).retryCount).toBe(0);
  });

  it('keeps a typed count inside what the service accepts', () => {
    expect(stepOf({ retry: true, retryCount: 99 }).retryCount).toBe(10);
    expect(stepOf({ retry: true, retryCount: 2.6 }).retryCount).toBe(3);
  });
});

// Review 2026-11-12 #4 / #6 / #39: an existing Job opened in the advanced
// editor was routed into the job-to-workflow conversion (refused by the
// service), and the Job path hard-coded type Backup, deleteOrphans false and
// enabled true — a mirror or two-way job became a plain copy, a disabled job
// came back on.
describe('a Job through the advanced editor (#4 / #6 / #39)', () => {
  function jobOf(over: Partial<Job> = {}): Job {
    return {
      id: 'job-1',
      name: 'Praxisdaten',
      description: 'nightly',
      type: JobType.Backup,
      source: { type: 'local', path: '/data/src' },
      destination: { type: 'local', path: '/data/dst' },
      triggers: [{ type: TriggerType.Manual }],
      filters: {},
      options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
      ...over,
    };
  }

  it.each([JobType.Backup, JobType.SyncOne, JobType.SyncTwo])(
    'saves an untouched %s job through the Job API',
    (type) => {
      const { nodes } = decompilePipeline(jobOf({ type }));
      expect(requiresWorkflowApi(nodes)).toBe(false);
    },
  );

  it('still needs the Workflow API once the user adds a workflow-only node', () => {
    const { nodes } = decompilePipeline(jobOf());
    expect(requiresWorkflowApi([...nodes, makeNode('c2', 'action', 'copy-action')])).toBe(true);
    expect(
      requiresWorkflowApi([
        ...nodes,
        makeNode('b', 'action', 'backup-action', { destDir: '/b', nameTemplate: 'x' }),
      ]),
    ).toBe(true);
  });

  const cases: Array<[JobType, boolean, ConflictStrategy, boolean, boolean | undefined]> = [];
  for (const type of [JobType.Backup, JobType.SyncOne, JobType.SyncTwo])
    for (const deleteOrphans of [true, false])
      for (const strategy of Object.values(ConflictStrategy))
        for (const enabled of [true, false])
          for (const verifyIntegrity of [undefined, true])
            cases.push([type, deleteOrphans, strategy, enabled, verifyIntegrity]);

  it.each(cases)(
    'keeps type %s, deleteOrphans %s, strategy %s, enabled %s, verifyIntegrity %s',
    (type, deleteOrphans, conflictStrategy, enabled, verifyIntegrity) => {
      const job = jobOf({
        type,
        enabled,
        options: {
          conflictStrategy,
          deleteOrphans,
          ...(verifyIntegrity !== undefined ? { verifyIntegrity } : {}),
        },
      });
      const { nodes, edges, metadata } = decompilePipeline(job);
      const payload = compilePipeline(nodes, edges, { ...metadata, name: 'renamed' });
      expect(payload.name).toBe('renamed');
      expect(payload.type).toBe(type);
      expect(payload.options).toEqual(job.options);
      expect(payload.enabled).toBe(enabled);
    },
  );

  it('does not carry the removed legacy job options back to the service', () => {
    // Test-only cast: a row stored before these options were removed.
    const legacy = jobOf({
      options: {
        conflictStrategy: ConflictStrategy.NewerWins,
        deleteOrphans: false,
        retryCount: 3,
      },
    } as unknown as Partial<Job>);
    const { nodes, edges, metadata } = decompilePipeline(legacy);
    expect(compilePipeline(nodes, edges, metadata).options).toEqual({
      conflictStrategy: ConflictStrategy.NewerWins,
      deleteOrphans: false,
    });
  });

  it('a conflict setting chosen in the editor wins over the stored one', () => {
    const { nodes, edges, metadata } = decompilePipeline(
      jobOf({ options: { conflictStrategy: ConflictStrategy.Manual, deleteOrphans: false } }),
    );
    const edited = nodes.map((n) =>
      n.data.jobPrimary === true
        ? {
            ...n,
            data: { ...n.data, config: { ...n.data.config, conflictResolution: 'overwrite' } },
          }
        : n,
    );
    expect(compilePipeline(edited, edges, metadata).options.conflictStrategy).toBe(
      ConflictStrategy.SourceWins,
    );
  });

  // Review 2026-11-12 (2) #47: a job has no "leave existing files alone".
  // 'skip' used to be stored as NewerWins, which overwrites.
  it('refuses "Nichts tun" for a job instead of storing NewerWins', () => {
    const { nodes, edges, metadata } = decompilePipeline(jobOf({}));
    const edited = nodes.map((n) =>
      n.data.jobPrimary === true
        ? { ...n, data: { ...n.data, config: { ...n.data.config, conflictResolution: 'skip' } } }
        : n,
    );
    expect(() => compilePipeline(edited, edges, metadata)).toThrow(JobConflictUnsupportedError);
  });

  it('refuses "Nichts tun" on the destination of a new job graph', () => {
    const nodes = [
      makeNode('s', 'source', 'local-source', { path: '/a' }),
      makeNode('d', 'destination', 'local-dest', { path: '/b', conflictResolution: 'skip' }),
    ];
    expect(() => compilePipeline(nodes, [makeEdge('s', 'd')], baseMeta)).toThrow(
      JobConflictUnsupportedError,
    );
  });

  it.each([
    ['overwrite', ConflictStrategy.SourceWins],
    ['overwrite-if-newer', ConflictStrategy.NewerWins],
  ])('still maps %s for a job', (value, expected) => {
    const nodes = [
      makeNode('s', 'source', 'local-source', { path: '/a' }),
      makeNode('d', 'destination', 'local-dest', { path: '/b', conflictResolution: value }),
    ];
    expect(compilePipeline(nodes, [makeEdge('s', 'd')], baseMeta).options.conflictStrategy).toBe(
      expected,
    );
  });

  it('a new pipeline (nothing loaded) is a plain, enabled copy job', () => {
    const nodes = [
      makeNode('s', 'source', 'local-source', { path: '/a' }),
      makeNode('d', 'destination', 'local-dest', { path: '/b' }),
    ];
    const payload = compilePipeline(nodes, [makeEdge('s', 'd')], baseMeta);
    expect(payload.type).toBe(JobType.Backup);
    expect(payload.options.deleteOrphans).toBe(false);
    expect(payload.enabled).toBe(true);
  });

  it('a job converted into a workflow keeps its disabled state and passes the real schema', () => {
    const job = jobOf({ enabled: false, filters: { include: ['*.pdf'] } });
    const { nodes, edges, metadata } = decompilePipeline(job);
    const payload = compileWorkflow(nodes, edges, metadata);
    expect(payload.enabled).toBe(false);
    for (const step of payload.steps) {
      const parsed = WorkflowStepSchema.safeParse(step);
      expect(parsed.success, `${step.id}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
    }
  });

  it('a workflow keeps its disabled state through the editor', () => {
    const wf: Workflow = {
      id: 'wf-1',
      name: 'w',
      description: '',
      enabled: false,
      triggers: [],
      edges: [],
      steps: [{ id: 'x', type: 'delete', config: {}, retryCount: 0, retryDelayMs: 5000 }],
      createdAt: 0,
      updatedAt: 0,
    };
    const { nodes, edges, metadata } = decompileWorkflow(wf);
    expect(compileWorkflow(nodes, edges, metadata).enabled).toBe(false);
    expect(compileWorkflow(nodes, edges, { name: 'n', triggers: [] }).enabled).toBe(true);
  });
});

// Review 2026-11-12 #34: any field the editor offers, set or cleared, must
// give a step the real (strict) WorkflowStepSchema accepts.
describe('every offered node compiles to a valid step (#34)', () => {
  const ABS = process.platform === 'win32' ? 'C:\\data\\x' : '/data/x';

  function variants(
    def: (typeof NODE_REGISTRY)[number],
    numberValue: unknown,
  ): Array<Record<string, unknown>> {
    const base: Record<string, unknown> = {};
    for (const f of def.configFields) {
      if (f.type === 'path') base[f.key] = ABS;
      else if (f.type === 'number') base[f.key] = numberValue;
      else if (f.type === 'checkbox') base[f.key] = true;
      else if (f.type === 'select') base[f.key] = f.options?.[0]?.value;
      else base[f.key] = 'x';
    }
    const out = [base];
    for (const f of def.configFields) {
      if (f.type !== 'select') continue;
      for (const opt of f.options ?? []) out.push({ ...base, [f.key]: opt.value });
    }
    return out;
  }

  for (const def of NODE_REGISTRY) {
    for (const numberValue of [1, '', undefined]) {
      it(`${def.type} with numbers ${JSON.stringify(numberValue)}`, () => {
        for (const config of variants(def, numberValue)) {
          const payload = compileWorkflow(
            [makeNode('n1', def.category, def.type, config)],
            [],
            baseMeta,
          );
          const step = payload.steps[0];
          const parsed = WorkflowStepSchema.safeParse(step);
          expect(
            parsed.success,
            `${def.type} ${JSON.stringify(config)}: ${JSON.stringify(parsed.error?.issues)}`,
          ).toBe(true);
        }
      });
    }
  }

  it('keeps an empty retention destDir (the deliberate "every destination" choice)', () => {
    const payload = compileWorkflow(
      [makeNode('r', 'action', 'retention-action', { destDir: '', keepCount: 2 })],
      [],
      baseMeta,
    );
    expect(payload.steps[0]?.config).toEqual({ destDir: '', keepCount: 2 });
  });
});

// Review 2026-11-12 #37: a loop between steps passed the editor's checks and
// was refused by the service with only "try again".
describe('validatePipeline — loops (#37)', () => {
  it('reports a loop between actions', () => {
    const nodes = [
      makeNode('s', 'source', 'local-source', { path: '/a' }),
      makeNode('a', 'action', 'copy-action'),
      makeNode('b', 'action', 'move-action'),
      makeNode('d', 'destination', 'local-dest', { path: '/b' }),
    ];
    const edges = [makeEdge('s', 'a'), makeEdge('a', 'b'), makeEdge('b', 'a'), makeEdge('b', 'd')];
    const cycle = validatePipeline(nodes, edges).filter((e) => e.type === 'cycle');
    expect(cycle).toHaveLength(1);
    expect(cycle[0]?.messageKey).toBe('pipeline.validation.cycle');
    expect(['a', 'b']).toContain(cycle[0]?.nodeId);
  });

  it('does not take two sources joining one step for a loop', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/a' }),
      makeNode('s2', 'source', 'local-source', { path: '/c' }),
      makeNode('b', 'action', 'backup-action', { destDir: '/b', nameTemplate: 'x' }),
      makeNode('r', 'action', 'retention-action', { keepCount: 1 }),
    ];
    const edges = [makeEdge('s1', 'b'), makeEdge('s2', 'b'), makeEdge('b', 'r')];
    expect(validatePipeline(nodes, edges)).toEqual([]);
  });
});

// Review 2026-11-12 #11: Kopieren, Verschieben and Packen write only into a
// destination that follows them DIRECTLY. With a filter or a wait in between
// the step silently did nothing and the run went green without the archive.
describe('validatePipeline — a writing step needs its destination next (#11)', () => {
  it.each(['copy-action', 'move-action', 'pack-action'])(
    '%s followed by a filter, then the destination',
    (nodeType) => {
      const nodes = [
        makeNode('s', 'source', 'local-source', { path: '/a' }),
        makeNode('w', 'action', nodeType, { format: 'zip', outputName: 'archiv' }),
        makeNode('f', 'action', 'filter', { exclude: '*.tmp' }),
        makeNode('d', 'destination', 'local-dest', { path: '/b' }),
      ];
      const edges = [makeEdge('s', 'w'), makeEdge('w', 'f'), makeEdge('f', 'd')];
      const errors = validatePipeline(nodes, edges).filter((e) => e.type === 'needs-destination');
      expect(errors).toEqual([
        {
          type: 'needs-destination',
          nodeId: 'w',
          messageKey: 'pipeline.validation.needsDestination',
        },
      ]);
    },
  );

  it('accepts the destination right after the step', () => {
    const nodes = [
      makeNode('s', 'source', 'local-source', { path: '/a' }),
      makeNode('p', 'action', 'pack-action', { format: 'zip', outputName: 'archiv' }),
      makeNode('d', 'destination', 'local-dest', { path: '/b' }),
    ];
    expect(validatePipeline(nodes, [makeEdge('s', 'p'), makeEdge('p', 'd')])).toEqual([]);
  });
});

// Review 2026-11-12 #69: Löschen after Kopieren, Packen or Sichern deletes
// what that step just made — the copies, the archive, the Sicherung.
describe('validatePipeline — no deleting a step’s own output (#69)', () => {
  it.each([
    ['backup-action', { destDir: '/b', nameTemplate: 'x' }],
    ['pack-action', { format: 'zip', outputName: 'a' }],
    ['copy-action', {}],
  ])('%s → … → delete', (producer, config) => {
    const nodes = [
      makeNode('s', 'source', 'local-source', { path: '/a' }),
      makeNode('p', 'action', producer, config),
      makeNode('f', 'action', 'filter', { exclude: '*.tmp' }),
      makeNode('x', 'action', 'delete-condition-action', { olderThanDays: 3 }),
      makeNode('d', 'destination', 'local-dest', { path: '/b' }),
    ];
    const edges = [makeEdge('s', 'p'), makeEdge('p', 'd'), makeEdge('p', 'f'), makeEdge('f', 'x')];
    const errors = validatePipeline(nodes, edges).filter((e) => e.type === 'deletes-output');
    expect(errors).toEqual([
      { type: 'deletes-output', nodeId: 'x', messageKey: 'pipeline.validation.deletesOutput' },
    ]);
  });

  it('accepts a delete straight after the source', () => {
    const nodes = [
      makeNode('s', 'source', 'local-source', { path: '/a' }),
      makeNode('f', 'action', 'filter', { exclude: '*.pdf' }),
      makeNode('x', 'action', 'delete-action'),
    ];
    expect(validatePipeline(nodes, [makeEdge('s', 'f'), makeEdge('f', 'x')])).toEqual([]);
  });
});

// Review 2026-11-12 (3) #10 / owner decision #50: dot-files are included by
// default — a job or Sicherung from the advanced editor too.
describe('dot-files from the advanced editor (#10)', () => {
  const src = makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' });
  const dst = makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' });

  it('a new job without a filter node includes dot-files', () => {
    const result = compilePipeline([src, dst], [makeEdge('s1', 'd1')], baseMeta);
    expect(result.filters.includeHidden).toBe(true);
  });

  it('a loaded mirror without a filter node keeps leaving them out', () => {
    const meta: PipelineMetadata = {
      ...baseMeta,
      jobSettings: {
        type: JobType.SyncOne,
        options: { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: true },
      },
    };
    const result = compilePipeline([src, dst], [makeEdge('s1', 'd1')], meta);
    expect(result.filters.includeHidden).not.toBe(true);
  });

  it('a loaded copy job that left them out keeps leaving them out', () => {
    const meta: PipelineMetadata = {
      ...baseMeta,
      jobSettings: {
        type: JobType.Backup,
        options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
      },
    };
    const result = compilePipeline([src, dst], [makeEdge('s1', 'd1')], meta);
    expect(result.filters.includeHidden).not.toBe(true);
  });

  // Review of fix run 4: a copy job saved from the editor stores
  // includeHidden: true. On reopen that showed a "Filter" node nobody placed;
  // deleting it and saving dropped the value, and .ssh / .git / .env were
  // silently left out of every later run.
  it('a loaded copy job that includes them shows no filter node and keeps them on save', () => {
    const job: Job = {
      id: 'job-dot',
      description: '',
      name: 'Copy',
      type: JobType.Backup,
      source: { type: 'local', path: 'C:\\Source' },
      destination: { type: 'local', path: 'D:\\Backup' },
      triggers: [{ type: TriggerType.Manual }],
      filters: { includeHidden: true },
      options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const { nodes, edges, metadata } = decompilePipeline(job);
    expect(nodes.some((n) => n.data.nodeType === 'filter')).toBe(false);
    expect(compilePipeline(nodes, edges, metadata).filters.includeHidden).toBe(true);
  });

  it('removing the filter node of a loaded copy job that includes them keeps them', () => {
    const job: Job = {
      id: 'job-dot2',
      description: '',
      name: 'Copy',
      type: JobType.Backup,
      source: { type: 'local', path: 'C:\\Source' },
      destination: { type: 'local', path: 'D:\\Backup' },
      triggers: [{ type: TriggerType.Manual }],
      filters: { includeHidden: true, exclude: ['*.tmp'] },
      options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const { nodes, edges, metadata } = decompilePipeline(job);
    const filter = nodes.find((n) => n.data.nodeType === 'filter');
    expect(filter).toBeDefined();
    const kept = nodes.filter((n) => n !== filter);
    const src = kept.find((n) => n.data.category === 'source')!;
    const rest = kept.filter((n) => n.data.category !== 'source');
    const rewired = [
      ...edges.filter((e) => e.source !== filter!.id && e.target !== filter!.id),
      makeEdge(src.id, rest[0]!.id),
    ];
    expect(compilePipeline(kept, rewired, metadata).filters.includeHidden).toBe(true);
  });

  it('a loaded mirror that includes them shows the filter node, ticked', () => {
    const job: Job = {
      id: 'job-dot3',
      description: '',
      name: 'Mirror',
      type: JobType.SyncOne,
      source: { type: 'local', path: 'C:\\Source' },
      destination: { type: 'local', path: 'D:\\Backup' },
      triggers: [{ type: TriggerType.Manual }],
      filters: { includeHidden: true },
      options: { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: true },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const filter = decompilePipeline(job).nodes.find((n) => n.data.nodeType === 'filter');
    expect(filter?.data.config['includeHidden']).toBe(true);
  });

  it('a filter node left at its default includes them in a new job', () => {
    const f = makeNode('f1', 'action', 'filter', { exclude: '*.tmp' });
    const result = compilePipeline(
      [src, f, dst],
      [makeEdge('s1', 'f1'), makeEdge('f1', 'd1')],
      baseMeta,
    );
    expect(result.filters.includeHidden).toBe(true);
  });

  it('a filter node with the box unticked leaves them out', () => {
    const f = makeNode('f1', 'action', 'filter', { exclude: '*.tmp', includeHidden: false });
    const result = compilePipeline(
      [src, f, dst],
      [makeEdge('s1', 'f1'), makeEdge('f1', 'd1')],
      baseMeta,
    );
    expect(result.filters.includeHidden).toBe(false);
  });

  it('a filter node added to a loaded mirror or two-way job starts unticked', () => {
    const options = { conflictStrategy: ConflictStrategy.SourceWins, deleteOrphans: true };
    for (const type of [JobType.SyncOne, JobType.SyncTwo]) {
      expect(initialNodeConfig('filter', { ...baseMeta, jobSettings: { type, options } })).toEqual({
        includeHidden: false,
      });
    }
    expect(
      initialNodeConfig('filter', { ...baseMeta, jobSettings: { type: JobType.Backup, options } }),
    ).toEqual({});
    expect(initialNodeConfig('filter', baseMeta)).toEqual({});
    expect(initialNodeConfig('local-source', baseMeta)).toEqual({});
  });

  it('the filter node offers the box ticked by default', () => {
    const def = NODE_REGISTRY.find((d) => d.type === 'filter');
    expect(def?.configFields.find((f) => f.key === 'includeHidden')?.defaultValue).toBe(true);
  });

  it('a workflow filter step left at its default includes them, and the step parses', () => {
    const f = makeNode('f1', 'action', 'filter', { exclude: '*.tmp' });
    const payload = compileWorkflow(
      [src, f, dst],
      [makeEdge('s1', 'f1'), makeEdge('f1', 'd1')],
      baseMeta,
    );
    const step = payload.steps.find((s) => s.id === 'f1');
    expect(step?.config['includeHidden']).toBe(true);
    expect(WorkflowStepSchema.safeParse(step).success).toBe(true);
  });

  it('a stored workflow filter step without the setting keeps leaving them out', () => {
    const step = (
      id: string,
      type: Workflow['steps'][number]['type'],
      config: Record<string, unknown>,
    ) => ({ id, type, config, retryCount: 0, retryDelayMs: 5000 });
    const wf: Workflow = {
      id: 'w1',
      name: 'W',
      description: '',
      enabled: true,
      steps: [
        step('s1', 'source', { path: 'C:\\Source' }),
        step('f1', 'filter', { exclude: '*.tmp' }),
        step('d1', 'destination', { path: 'D:\\Backup' }),
      ],
      edges: [
        { id: 'e1', from: 's1', to: 'f1', condition: 'always' },
        { id: 'e2', from: 'f1', to: 'd1', condition: 'always' },
      ],
      triggers: [{ type: TriggerType.Manual }],
      createdAt: 0,
      updatedAt: 0,
    };
    const { nodes, edges, metadata } = decompileWorkflow(wf);
    const payload = compileWorkflow(nodes, edges, metadata);
    expect(payload.steps.find((s) => s.id === 'f1')?.config['includeHidden']).toBe(false);
  });
});

// Review 2026-11-12 (3) #78: a stored shutdown trigger came back as manual.
describe('a shutdown trigger through the advanced editor (#78)', () => {
  it('keeps it, alone and next to a schedule', () => {
    for (const triggers of [
      [{ type: TriggerType.SystemShutdown }],
      [{ type: TriggerType.Schedule, cron: '0 2 * * *' }, { type: TriggerType.SystemShutdown }],
    ] as const) {
      const job: Job = {
        id: 'j1',
        name: 'Herunterfahren',
        description: '',
        type: JobType.Backup,
        source: { type: 'local', path: 'C:\\Source' },
        destination: { type: 'local', path: 'D:\\Backup' },
        triggers: [...triggers],
        filters: {},
        options: { conflictStrategy: ConflictStrategy.NewerWins, deleteOrphans: false },
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      };
      const { nodes, edges, metadata } = decompilePipeline(job);
      expect(compilePipeline(nodes, edges, metadata).triggers).toEqual(triggers);
    }
  });
});

// Review 2026-11-12 (3) #79: an edge trigger was folded into a workflow-wide
// trigger on every save — and added again on the next one.
describe('no triggers on edges (#79)', () => {
  it('ignores a trigger an old graph still carries on an edge', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const edge: Edge = {
      ...makeEdge('s1', 'd1'),
      data: { condition: 'always', trigger: { type: 'schedule', cron: '0 2 * * *' } },
    };
    const result = compileWorkflow(nodes, [edge], { name: 'W', triggers: [] });
    expect(result.triggers).toEqual([{ type: TriggerType.Manual }]);
    expect(result.edges[0]).not.toHaveProperty('trigger');
  });

  it('keeps exactly the workflow’s own schedule through a round trip', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const meta: PipelineMetadata = {
      name: 'W',
      triggers: [{ type: TriggerType.Schedule, cron: '0 3 * * *' }],
    };
    const once = compileWorkflow(nodes, [makeEdge('s1', 'd1')], meta);
    const wf: Workflow = { id: 'w', createdAt: 0, updatedAt: 0, description: '', ...once } as never;
    const back = decompileWorkflow(wf);
    expect(compileWorkflow(back.nodes, back.edges, back.metadata).triggers).toEqual([
      { type: TriggerType.Schedule, cron: '0 3 * * *' },
    ]);
  });
});

// Review 2026-11-12 (3) #80: a value out of the schema's range was refused by
// the service with only "try again", and no node was marked.
describe('validatePipeline — number bounds (#80)', () => {
  function single(nodeType: string, config: Record<string, unknown>) {
    const node = makeNode('n1', 'action', nodeType, config);
    return validatePipeline([node], []).filter((e) => e.type === 'invalid-value');
  }

  it.each([
    ['retention-action', { keepCount: 1000 }],
    ['wait-action', { waitMinutes: 2880 }],
    ['delete-condition-action', { olderThanDays: 1.5 }],
    ['delete-condition-action', { largerThanKb: -1 }],
    ['filter', { minSize: -5 }],
  ])('%s %j is marked on the node', (nodeType, config) => {
    const errors = single(nodeType, config);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.nodeId).toBe('n1');
    expect(errors[0]?.messageKey).toBe('pipeline.validation.invalidValue');
  });

  it.each([
    ['retention-action', { keepCount: 999 }],
    ['wait-action', { waitMinutes: 1440 }],
    ['delete-condition-action', { olderThanDays: 0 }],
    ['filter', { minSize: '' }],
  ])('%s %j passes', (nodeType, config) => {
    expect(single(nodeType, config)).toEqual([]);
  });

  it('every bound in the registry is one the real step schema agrees with', () => {
    const ABS = process.platform === 'win32' ? 'C:\\data\\x' : '/data/x';
    let checked = 0;
    for (const def of NODE_REGISTRY) {
      for (const field of def.configFields) {
        if (field.type !== 'number' || (field.min === undefined && field.max === undefined)) {
          continue;
        }
        const base: Record<string, unknown> = {};
        for (const f of def.configFields) if (f.type === 'path') base[f.key] = ABS;
        const parses = (value: number): boolean =>
          WorkflowStepSchema.safeParse(
            compileWorkflow(
              [makeNode('n1', def.category, def.type, { ...base, [field.key]: value })],
              [],
              baseMeta,
            ).steps[0],
          ).success;
        if (field.min !== undefined) {
          expect(parses(field.min), `${def.type}.${field.key} = min`).toBe(true);
          expect(parses(field.min - 1), `${def.type}.${field.key} below min`).toBe(false);
        }
        if (field.max !== undefined) {
          expect(parses(field.max), `${def.type}.${field.key} = max`).toBe(true);
          expect(parses(field.max + 1), `${def.type}.${field.key} above max`).toBe(false);
        }
        if (field.integer === true) {
          expect(parses((field.min ?? 0) + 1.5), `${def.type}.${field.key} fraction`).toBe(false);
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(6);
  });
});
