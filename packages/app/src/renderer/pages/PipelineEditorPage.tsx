// ---------------------------------------------------------------------------
// SyncVault — Pipeline Editor Page
// ---------------------------------------------------------------------------
// Visual node-based editor for creating and editing backup jobs.
// Uses React Flow for the canvas, custom nodes, and edges.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useEdgesState,
  addEdge,
  Background,
  BackgroundVariant,
} from '@xyflow/react';
import type { Node, Edge, Connection, NodeTypes, EdgeTypes } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useTranslation } from 'react-i18next';
import type { Job } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useNavigation } from '../context/NavigationContext.js';
import {
  PipelineNode,
  PipelineEdge,
  AddNodeButton,
  PipelineToolbar,
  NodeConfigPanel,
  SuggestionPopup,
} from '../pipeline/components/index.js';
import { compilePipeline, decompilePipeline, validatePipeline } from '../pipeline/compiler.js';
import type {
  PipelineNodeData,
  NodeDefinition,
  NodeCategory,
  PipelineMetadata,
} from '../pipeline/types.js';

// ── Constants ──────────────────────────────────────────────────────────────

const NODE_SPACING_X = 280;
const NODE_START_X = 80;
const NODE_Y = 200;

// ── Custom node/edge type maps ─────────────────────────────────────────────

const nodeTypes: NodeTypes = {
  pipelineNode: PipelineNode as unknown as NodeTypes[string],
  addNode: AddNodeButton as unknown as NodeTypes[string],
};

const edgeTypes: EdgeTypes = {
  pipelineEdge: PipelineEdge as unknown as EdgeTypes[string],
};

// ── Helper to create add-node data ─────────────────────────────────────────

function makeAddNodeData(category: NodeCategory = 'source'): PipelineNodeData {
  return {
    category,
    nodeType: 'add',
    label: 'pipeline.addNode',
    icon: 'plus',
    config: {},
    isConfigured: true,
  };
}

// ── Component ──────────────────────────────────────────────────────────────

function PipelineEditorInner(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const { params, navigate } = useNavigation();
  const jobId = params['jobId'];
  const isEditing = Boolean(jobId);

  // State
  const [nodes, setNodes, onNodesChange] = useNodesState([] as Node[]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([] as Edge[]);
  const [metadata, setMetadata] = useState<PipelineMetadata>({
    name: '',
    triggers: [],
  });
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [showSuggestion, setShowSuggestion] = useState<{
    fromCategory: NodeCategory | null;
    position: { x: number; y: number };
    afterNodeId?: string;
  } | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isLoading, setIsLoading] = useState(isEditing);

  // Load existing job for editing
  useEffect(() => {
    if (!jobId) return;

    let cancelled = false;
    setIsLoading(true);

    api
      .fetchJob(jobId)
      .then((job: Job) => {
        if (cancelled) return;
        const { nodes: pNodes, edges: pEdges, metadata: pMeta } = decompilePipeline(job);

        // Add the "add node" button at the end
        const addNodeId = 'add-node';
        const lastNode = pNodes[pNodes.length - 1];
        const addNode: Node = {
          id: addNodeId,
          type: 'addNode',
          position: { x: (lastNode?.position.x ?? NODE_START_X) + NODE_SPACING_X, y: NODE_Y },
          data: makeAddNodeData('action'),
        };

        setNodes([...pNodes, addNode]);
        setEdges(pEdges);
        setMetadata(pMeta);
        setIsLoading(false);
      })
      .catch(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);

  // Set up empty canvas for new job
  useEffect(() => {
    if (isEditing) return;

    const addNode: Node = {
      id: 'add-node-initial',
      type: 'addNode',
      position: { x: NODE_START_X, y: NODE_Y },
      data: makeAddNodeData('source'),
    };
    setNodes([addNode]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEditing]);

  // Validation
  const validationErrors = useMemo(() => {
    const realNodes = nodes.filter((n) => n.type !== 'addNode');
    return validatePipeline(realNodes as Node<PipelineNodeData>[], edges);
  }, [nodes, edges]);

  // ── Handlers ──────────────────────────────────────────────────────────────

  const onConnect = useCallback(
    (connection: Connection) => {
      setEdges((eds) => addEdge({ ...connection, type: 'pipelineEdge' }, eds));
    },
    [setEdges],
  );

  const onNodeClick = useCallback(
    (_event: React.MouseEvent, node: Node) => {
      if (node.type === 'addNode') {
        // Determine the category of the last real node
        const realNodes = nodes.filter((n) => n.type !== 'addNode');
        const lastReal = realNodes[realNodes.length - 1];
        const fromCategory: NodeCategory | null = lastReal
          ? (lastReal.data as PipelineNodeData).category
          : null;

        setShowSuggestion({
          fromCategory,
          position: { x: node.position.x + 60, y: node.position.y - 20 },
          afterNodeId: lastReal?.id,
        });
      } else {
        setSelectedNodeId(node.id);
      }
    },
    [nodes],
  );

  const handleAddNode = useCallback(
    (definition: NodeDefinition) => {
      const nodeId = `node-${Date.now()}`;
      const realNodes = nodes.filter((n) => n.type !== 'addNode');
      const xPos = NODE_START_X + NODE_SPACING_X * realNodes.length;

      const newNode: Node = {
        id: nodeId,
        type: 'pipelineNode',
        position: { x: xPos, y: NODE_Y },
        data: {
          category: definition.category,
          nodeType: definition.type,
          label: definition.labelKey,
          icon: definition.icon,
          config: {},
          isConfigured: definition.configFields.length === 0,
        } satisfies PipelineNodeData,
      };

      // Connect from previous node
      const newEdges: Edge[] = [];
      if (showSuggestion?.afterNodeId) {
        newEdges.push({
          id: `edge-${showSuggestion.afterNodeId}-${nodeId}`,
          source: showSuggestion.afterNodeId,
          target: nodeId,
          type: 'pipelineEdge',
        });
      }

      // Move add-node button further right
      const addNodeBtnId = `add-node-${Date.now()}`;
      const addNode: Node = {
        id: addNodeBtnId,
        type: 'addNode',
        position: { x: xPos + NODE_SPACING_X, y: NODE_Y },
        data: makeAddNodeData(definition.category),
      };

      // Only add "add node" if the new node isn't a destination
      const updatedNodes: Node[] = [
        ...realNodes,
        newNode,
        ...(definition.category !== 'destination' ? [addNode] : []),
      ];

      // Connect new node to add button if not destination
      if (definition.category !== 'destination') {
        newEdges.push({
          id: `edge-${nodeId}-${addNodeBtnId}`,
          source: nodeId,
          target: addNodeBtnId,
          type: 'pipelineEdge',
        });
      }

      setNodes(updatedNodes);
      setEdges((prev) => {
        // Remove edges to old add-node buttons
        const filtered = prev.filter((e) => !e.target.startsWith('add-node'));
        return [...filtered, ...newEdges];
      });

      setShowSuggestion(null);

      // Open config panel if node has config fields
      if (definition.configFields.length > 0) {
        setSelectedNodeId(nodeId);
      }
    },
    [nodes, showSuggestion, setNodes, setEdges],
  );

  const handleNodeConfigUpdate = useCallback(
    (nodeId: string, config: Record<string, unknown>) => {
      setNodes((nds) =>
        nds.map((n) => {
          if (n.id !== nodeId) return n;
          const prevData = n.data as PipelineNodeData;
          return {
            ...n,
            data: {
              ...prevData,
              config,
              isConfigured: true,
            } satisfies PipelineNodeData,
          };
        }),
      );
    },
    [setNodes],
  );

  const handleSave = useCallback(async () => {
    const realNodes = nodes.filter((n) => n.type !== 'addNode') as Node<PipelineNodeData>[];
    const payload = compilePipeline(realNodes, edges, metadata);

    setIsSaving(true);
    try {
      if (isEditing && jobId) {
        await api.updateJob(jobId, payload);
      } else {
        await api.createJob(payload);
      }
      navigate('jobs');
    } catch {
      // Error handling — stay on page
    } finally {
      setIsSaving(false);
    }
  }, [nodes, edges, metadata, isEditing, jobId, api, navigate]);

  const handleCancel = useCallback(() => {
    navigate('jobs');
  }, [navigate]);

  const handleRun = useCallback(async () => {
    if (!jobId) return;
    try {
      await api.runJob(jobId);
    } catch {
      // ignore
    }
  }, [jobId, api]);

  // Selected node data for config panel
  const selectedNode = selectedNodeId ? nodes.find((n) => n.id === selectedNodeId) : undefined;

  if (isLoading) {
    return (
      <div className="sv-page sv-pipeline-editor" data-testid="pipeline-editor">
        <div className="sv-pipeline-editor__loading">
          <span className="sv-spinner" aria-hidden="true" />
          <span>{t('common.loading')}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="sv-page sv-pipeline-editor" data-testid="pipeline-editor">
      <PipelineToolbar
        name={metadata.name}
        onNameChange={(name) => setMetadata((m) => ({ ...m, name }))}
        onSave={() => {
          void handleSave();
        }}
        onCancel={handleCancel}
        onRun={
          isEditing
            ? () => {
                void handleRun();
              }
            : undefined
        }
        isSaving={isSaving}
        isEditing={isEditing}
        hasErrors={
          validationErrors.length > 0 &&
          metadata.name.trim() !== '' &&
          nodes.filter((n) => n.type !== 'addNode').length > 0
        }
      />

      <div className="sv-canvas" data-testid="pipeline-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeClick={onNodeClick}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={{ padding: 0.3 }}
          proOptions={{ hideAttribution: true }}
          deleteKeyCode="Delete"
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={20}
            size={1}
            color="var(--sv-canvas-dot, rgba(255,255,255,0.06))"
          />
        </ReactFlow>
      </div>

      {/* Suggestion popup */}
      {showSuggestion && (
        <SuggestionPopup
          fromCategory={showSuggestion.fromCategory}
          position={showSuggestion.position}
          onSelect={handleAddNode}
          onClose={() => setShowSuggestion(null)}
        />
      )}

      {/* Node config panel */}
      {selectedNode && selectedNode.type !== 'addNode' && (
        <NodeConfigPanel
          nodeId={selectedNode.id}
          data={selectedNode.data as PipelineNodeData}
          onUpdate={handleNodeConfigUpdate}
          onClose={() => setSelectedNodeId(null)}
        />
      )}
    </div>
  );
}

export function PipelineEditorPage(): React.JSX.Element {
  return (
    <ReactFlowProvider>
      <PipelineEditorInner />
    </ReactFlowProvider>
  );
}
