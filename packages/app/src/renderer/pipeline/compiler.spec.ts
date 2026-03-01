// ---------------------------------------------------------------------------
// SyncVault — Pipeline Compiler Tests
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import type { Node, Edge } from '@xyflow/react';
import type { Job } from '@syncvault/core';
import { JobType, TriggerType, ConflictStrategy } from '@syncvault/core';
import { compilePipeline, decompilePipeline, validatePipeline } from './compiler.js';
import type { PipelineNodeData, PipelineMetadata } from './types.js';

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

  it('enables version backup when version-backup action is present', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: 'C:\\Source' }),
      makeNode('v1', 'action', 'version-backup'),
      makeNode('d1', 'destination', 'local-dest', { path: 'D:\\Backup' }),
    ];
    const edges = [makeEdge('s1', 'v1'), makeEdge('v1', 'd1')];

    const result = compilePipeline(nodes, edges, baseMeta);

    expect(result.options.versionBackup).toBe(true);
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

    expect(result.triggers[0]?.type).toBe(TriggerType.Schedule);
    expect(result.triggers[0]?.cron).toBe('0 2 * * *');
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
      retryCount: 3,
      retryDelayMs: 5000,
      versionBackup: false,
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

  it('creates version-backup node when option enabled', () => {
    const jobWithVersions: Job = {
      ...baseJob,
      options: { ...baseJob.options, versionBackup: true },
    };

    const { nodes } = decompilePipeline(jobWithVersions);

    const vbNode = nodes.find((n) => n.data.nodeType === 'version-backup');
    expect(vbNode).toBeDefined();
    expect(vbNode?.data.category).toBe('action');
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
        retryCount: 3,
        retryDelayMs: 5000,
        versionBackup: true,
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
    expect(payload.options.versionBackup).toBe(true);
  });
});

// ── validatePipeline ───────────────────────────────────────────────────────

describe('validatePipeline', () => {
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

  it('copy-action with destPath counts as terminal — no destination needed', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('a1', 'action', 'copy-action', { destPath: 'D:\\Backup' }),
    ];
    const edges = [makeEdge('s1', 'a1')];
    const errors = validatePipeline(nodes, edges);

    expect(errors.some((e) => e.type === 'no-destination')).toBe(false);
  });

  it('move-action with destPath counts as terminal — no destination needed', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('a1', 'action', 'move-action', { destPath: 'D:\\Moved' }),
    ];
    const edges = [makeEdge('s1', 'a1')];
    const errors = validatePipeline(nodes, edges);

    expect(errors.some((e) => e.type === 'no-destination')).toBe(false);
  });

  it('pack-action with destPath counts as terminal — no destination needed', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('a1', 'action', 'pack-action', { destPath: 'D:\\Archive.zip' }),
    ];
    const edges = [makeEdge('s1', 'a1')];
    const errors = validatePipeline(nodes, edges);

    expect(errors.some((e) => e.type === 'no-destination')).toBe(false);
  });

  it('copy-action WITHOUT destPath still requires destination node', () => {
    const nodes = [
      makeNode('s1', 'source', 'local-source', { path: '/in' }),
      makeNode('a1', 'action', 'copy-action', {}),
    ];
    const edges = [makeEdge('s1', 'a1')];
    const errors = validatePipeline(nodes, edges);

    expect(errors.some((e) => e.type === 'no-destination')).toBe(true);
  });
});
