// ---------------------------------------------------------------------------
// SyncVault — Pipeline Editor Page
// ---------------------------------------------------------------------------
// Visual node-based editor for creating and editing backup jobs.
// Uses React Flow for the canvas, custom nodes, and edges.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useEdgesState,
  useReactFlow,
  addEdge,
  Background,
  BackgroundVariant,
} from '@xyflow/react';
import type { Node, Edge, Connection, NodeTypes, EdgeTypes } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useTranslation } from 'react-i18next';
import type { Job, Workflow } from '@syncvault/core';
import { JobType } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useWebSocket } from '../hooks/useWebSocket.js';
import { Toast } from '../components/ui/Toast.js';
import { useNavigation, useUnsavedWork } from '../context/NavigationContext.js';
import { useNodeFrequency } from '../hooks/useNodeFrequency.js';
import {
  PipelineNode,
  PipelineEdge,
  AddNodeButton,
  PipelineToolbar,
  SuggestionPopup,
  PipelineEditorContext,
  NodeSidebar,
} from '../pipeline/components/index.js';
import { ValidationErrorPanel } from '../pipeline/components/ValidationErrorPanel.js';
import { TriggerEditor } from '../pipeline/components/TriggerEditor.js';
import {
  compilePipeline,
  compileWorkflow,
  decompilePipeline,
  decompileWorkflow,
  requiresWorkflowApi,
  hiddenConfigKeysForGraph,
  JobConflictUnsupportedError,
  validatePipeline,
} from '../pipeline/compiler.js';
import { getNodeDefinition } from '../pipeline/node-registry.js';
import { computeLayout } from '../pipeline/auto-layout.js';
import { useUndoRedo } from '../hooks/useUndoRedo.js';
import { runStartErrorKey } from '../utils/run-start-error.js';
import { saveErrorKey } from '../utils/save-error-key.js';
import { motionDuration } from '../utils/reduced-motion.js';
import type {
  PipelineNodeData,
  NodeDefinition,
  NodeCategory,
  PipelineMetadata,
  EdgeTrigger,
} from '../pipeline/types.js';
import { DEFAULT_SCHEDULE_CRON } from '../pipeline/types.js';

// ── Constants ──────────────────────────────────────────────────────────────

const NODE_SPACING_X = 280;
const NODE_START_X = 80;
const NODE_Y = 200;

// ── Custom node/edge type maps ─────────────────────────────────────────────

const nodeTypes: NodeTypes = {
  pipelineNode: PipelineNode,
  addNode: AddNodeButton,
};

const edgeTypes: EdgeTypes = {
  pipelineEdge: PipelineEdge,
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

/**
 * APP-26: true when a keyboard event originates from somewhere the user is
 * typing. Ctrl+Z / Ctrl+Y there belong to the text field, not to the graph's
 * undo history.
 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable || target.closest('[contenteditable="true"]') !== null;
}

// ── Component ──────────────────────────────────────────────────────────────

function PipelineEditorInner(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const { params, navigate } = useNavigation();
  const { fitView, screenToFlowPosition } = useReactFlow();
  const jobId = params['jobId'];
  const workflowId = params['workflowId'];
  const editId = jobId ?? workflowId;
  const isEditing = Boolean(editId);
  const isWorkflowEdit = Boolean(workflowId);

  // State
  const [nodes, setNodes, onNodesChange] = useNodesState([] as Node[]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([] as Edge[]);
  const [metadata, setMetadata] = useState<PipelineMetadata>({
    name: '',
    triggers: [],
  });
  const [expandedNodeId, setExpandedNodeId] = useState<string | null>(null);
  const [showSuggestion, setShowSuggestion] = useState<{
    fromCategory: NodeCategory | null;
    fromNodeType?: string;
    position: { x: number; y: number };
    afterNodeId?: string;
  } | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isLoading, setIsLoading] = useState(isEditing);
  // APP-11: an edited entity that failed to load must never present an
  // editable graph — neither the empty default nor (without a remount) the
  // previous entity's — because Save would then overwrite `editId` with it.
  const [loadError, setLoadError] = useState(false);
  /** Bumped by "Retry" to re-run the load effect. */
  const [loadAttempt, setLoadAttempt] = useState(0);
  // APP-7: a failed "run now" is announced, and the button is disabled while
  // the request is in flight.
  const [isStartingRun, setIsStartingRun] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  // APP-19: id of the workflow already created while converting the edited
  // JOB into a workflow. Set once the create succeeded, so a retry after a
  // failed delete of the old job only repeats the delete — never a second
  // create (which would leave a duplicate).
  const convertedWorkflowIdRef = useRef<string | null>(null);
  // N3 (audit v0.4.2 re-review): non-empty when the loaded workflow still
  // carries step types removed by B4 (encrypt/compare/version-backup/email).
  // The UI renders a warning banner + the user can't PATCH successfully
  // until those nodes are removed.
  const [legacyStepTypes, setLegacyStepTypes] = useState<string[]>([]);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  /** ID of a node that was just added but not yet confirmed via the config panel. */
  const [pendingNodeId, setPendingNodeId] = useState<string | null>(null);
  /** ID of node pending deletion confirmation. */
  const [deleteConfirmNodeId, setDeleteConfirmNodeId] = useState<string | null>(null);
  /** Whether the pipeline has unsaved changes. */
  const [isDirty, setIsDirty] = useState(false);
  // Review 2026-11-12 #31 / #79: leaving with unsaved changes asks first
  // (Cancel, sidebar, deep link), and a pairing reload waits for them.
  const { setUnsavedWork } = useUnsavedWork();
  useEffect(() => {
    setUnsavedWork(isDirty ? t('simpleJob.discardConfirm') : null);
  }, [isDirty, setUnsavedWork, t]);
  useEffect(() => (): void => setUnsavedWork(null), [setUnsavedWork]);
  /** Validation error shown near the Save button (i18n key or null). */
  const [saveError, setSaveError] = useState<string | null>(null);
  /** Whether the name field should be shown as invalid (set after a failed save attempt). */
  const [nameErrorVisible, setNameErrorVisible] = useState(false);

  // ── Undo / Redo ────────────────────────────────────────────────────────────
  const history = useUndoRedo<{ nodes: Node[]; edges: Edge[] }>();

  // ── Live run status via WebSocket ──────────────────────────────────────────
  const { recordEdge } = useNodeFrequency();
  // APP-12/APP-18: the step tracker lives in the shared WebSocket provider,
  // so events are never lost to React batching and a run that started before
  // this page opened is still shown.
  const { workflowRuns: runs } = useWebSocket();

  // The running run of THIS workflow — the tracker holds every run of the
  // session, so an unfiltered "any running run" would paint another
  // workflow's step statuses onto this graph.
  const activeRunId = workflowId
    ? Array.from(runs.values()).find((run) => run.workflowId === workflowId && run.isRunning)?.runId
    : undefined;

  useEffect(() => {
    if (!activeRunId) return;
    const run = runs.get(activeRunId);
    if (!run) return;

    // Review 2026-11-12 #128: keep the same array when no status changed —
    // every progress sample and log line of the run lands here, and a new
    // array re-ran validation, the memos and every node.
    setNodes((nds) => {
      let changed = false;
      const next = nds.map((n) => {
        if (n.type === 'addNode') return n;
        const stepProgress = run.steps.get(n.id);
        const prevData = n.data as PipelineNodeData;
        const newStatus = stepProgress?.status;
        if (prevData.runStatus === newStatus) return n;
        changed = true;
        return {
          ...n,
          data: { ...prevData, runStatus: newStatus } satisfies PipelineNodeData,
        };
      });
      return changed ? next : nds;
    });
  }, [activeRunId, runs, setNodes]);

  // Load existing job or workflow for editing
  useEffect(() => {
    if (!editId) return;

    let cancelled = false;
    setIsLoading(true);
    setLoadError(false);
    setLegacyStepTypes([]);

    const loadPromise = isWorkflowEdit
      ? api.fetchWorkflow(editId).then((workflow: Workflow) => {
          if (cancelled) return;
          // N3 (audit v0.4.2 re-review): the service annotates GET responses
          // with `legacyStepTypes` so the UI can warn the user about removed
          // step types (compare/encrypt/version-backup/email). The Workflow
          // type doesn't know about this field so we read it through an
          // index access cast.
          const legacy =
            (workflow as Workflow & { legacyStepTypes?: string[] }).legacyStepTypes ?? [];
          if (legacy.length > 0) setLegacyStepTypes(legacy);
          return decompileWorkflow(workflow);
        })
      : api.fetchJob(editId).then((job: Job) => {
          if (cancelled) return;
          return decompilePipeline(job);
        });

    loadPromise
      .then((result) => {
        if (cancelled || !result) return;
        const { nodes: pNodes, edges: pEdges, metadata: pMeta } = result;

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
        if (cancelled) return;
        setLoadError(true);
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId, loadAttempt]);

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
      history.push({ nodes: [...nodes], edges: [...edges] });
      setEdges((eds) =>
        addEdge({ ...connection, type: 'pipelineEdge', data: { condition: 'always' } }, eds),
      );
      setIsDirty(true);
    },
    [setEdges, nodes, edges, history],
  );

  const onEdgeClick = useCallback((_event: React.MouseEvent, edge: Edge) => {
    setSelectedEdgeId(edge.id);
  }, []);

  const handleEdgeConditionChange = useCallback(
    (edgeId: string, condition: 'always' | 'on-success' | 'on-failure') => {
      setEdges((eds) =>
        eds.map((e) =>
          e.id === edgeId
            ? { ...e, data: { ...((e.data as Record<string, unknown>) ?? {}), condition } }
            : e,
        ),
      );
      setSelectedEdgeId(null);
    },
    [setEdges],
  );

  const onNodeClick = useCallback(
    (event: React.MouseEvent, node: Node) => {
      if (node.type === 'addNode') {
        // Determine the category of the last real node
        const realNodes = nodes.filter((n) => n.type !== 'addNode');
        const lastReal = realNodes[realNodes.length - 1];
        const fromCategory: NodeCategory | null = lastReal
          ? (lastReal.data as PipelineNodeData).category
          : null;

        // Use screen coordinates so the popup appears at the cursor, not at canvas coords
        setShowSuggestion({
          fromCategory,
          fromNodeType: lastReal ? (lastReal.data as PipelineNodeData).nodeType : undefined,
          position: { x: event.clientX, y: event.clientY },
          afterNodeId: lastReal?.id,
        });
      } else {
        setExpandedNodeId((prev) => (prev === node.id ? null : node.id));
      }
    },
    [nodes],
  );

  // Re-fit the viewport shortly after nodes change so freshly added nodes stay
  // visible instead of marching off the right edge. The small delay lets React
  // Flow register the new node before measuring the bounding box. maxZoom is
  // capped so a 1–2 node graph never blows up to fill the screen.
  const scheduleRefit = useCallback(() => {
    window.setTimeout(() => {
      // #179: no animated pan and zoom under reduced motion.
      void fitView({ maxZoom: 1, padding: 0.3, duration: motionDuration(200) });
    }, 60);
  }, [fitView]);

  const handleAddNode = useCallback(
    (definition: NodeDefinition) => {
      history.push({ nodes: [...nodes], edges: [...edges] });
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

      // Only add "add node" if the new node has valid successors
      const hasSuccessors = definition.validSuccessors.length > 0;
      const updatedNodes: Node[] = [...realNodes, newNode, ...(hasSuccessors ? [addNode] : [])];

      // Connect new node to add button if it has successors
      if (hasSuccessors) {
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
        const filtered = prev.filter(
          (e) => !e.target.startsWith('add-node') && !e.source.startsWith('add-node'),
        );
        return [...filtered, ...newEdges];
      });

      setShowSuggestion(null);
      scheduleRefit();

      // Record edge frequency for smart suggestions
      if (showSuggestion?.fromNodeType) {
        recordEdge(showSuggestion.fromNodeType, definition.type);
      }

      // Open inline config if node has config fields; mark as pending until confirmed
      if (definition.configFields.length > 0) {
        setExpandedNodeId(nodeId);
        setPendingNodeId(nodeId);
      }
      setIsDirty(true);
    },
    [nodes, edges, showSuggestion, setNodes, setEdges, recordEdge, history],
  );

  // Add a new isolated source node (multi-source DAG support)
  const addSourceBtnRef = React.useRef<HTMLButtonElement>(null);
  const handleAddSource = useCallback(() => {
    const rect = addSourceBtnRef.current?.getBoundingClientRect();
    const x = rect ? rect.right + 8 : 200;
    const y = rect ? rect.top : 100;
    setShowSuggestion({
      fromCategory: null,
      position: { x, y },
      afterNodeId: undefined,
    });
  }, []);

  // Add a new action node directly (not chained from canvas)
  const addActionBtnRef = React.useRef<HTMLButtonElement>(null);
  const handleAddAction = useCallback(() => {
    const rect = addActionBtnRef.current?.getBoundingClientRect();
    const x = rect ? rect.right + 8 : 200;
    const y = rect ? rect.top : 140;
    setShowSuggestion({
      fromCategory: 'source',
      position: { x, y },
      afterNodeId: undefined,
    });
  }, []);

  const handleNodeConfigUpdate = useCallback(
    (nodeId: string, config: Record<string, unknown>) => {
      history.push({ nodes: [...nodes], edges: [...edges] });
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
      // Node is now confirmed — clear pending state
      setPendingNodeId((prev) => (prev === nodeId ? null : prev));
      setExpandedNodeId(null);
      setIsDirty(true);
    },
    [setNodes, nodes, edges, history],
  );

  const handleSave = useCallback(async () => {
    const realNodes = nodes.filter((n) => n.type !== 'addNode') as Node<PipelineNodeData>[];

    // Guard: name required
    if (metadata.name.trim() === '') {
      setNameErrorVisible(true);
      setSaveError('pipeline.errorNoName');
      return;
    }
    // Guard: pipeline must be valid
    if (realNodes.length === 0 || validationErrors.length > 0) {
      setSaveError('pipeline.errorInvalid');
      return;
    }
    setSaveError(null);
    setNameErrorVisible(false);

    // Determine if we should use the Workflow API (new action types or
    // multi-source/dest). The decision lives in compiler.ts next to the
    // `compilePipeline` guard that refuses the same node types — the second
    // hand-maintained copy that used to sit here is what let `backup-action`
    // and `retention-action` fall through to the Job API, which cannot carry
    // `nameTemplate`, `packed`, `format` or `keepCount` and dropped all four
    // while reporting a successful save.
    const useWorkflowApi = requiresWorkflowApi(realNodes);

    setIsSaving(true);
    try {
      if (jobId && (useWorkflowApi || convertedWorkflowIdRef.current !== null)) {
        // APP-19: a JOB that now contains workflow-only nodes (Sicherung,
        // Aufbewahrung) can only be stored as a workflow. `updateWorkflow`
        // with the job's id is a 404 — convert instead: create the workflow
        // FIRST (a failed create never loses the job), then delete the job.
        if (convertedWorkflowIdRef.current === null) {
          // Review 2026-11-12 #6: a workflow has no mirror or two-way mode and
          // no orphan deletion. Converting such a job would quietly turn it
          // into a plain copy — refused, with the reason and the way out.
          // The effective mode only: a Backup job never deletes at the
          // destination, whatever its stored `deleteOrphans` says.
          const base = metadata.jobSettings;
          if (base && base.type !== JobType.Backup) {
            setSaveError('pipeline.errorConvertSyncMode');
            return;
          }
          // The conversion deletes the job and its restore copies (Undo):
          // asked like a delete, before anything is created.
          if (!window.confirm(t('jobs.convertConfirm'))) return;
          const created = await api.createWorkflow(compileWorkflow(realNodes, edges, metadata));
          convertedWorkflowIdRef.current = created.id;
        }
        try {
          await api.deleteJob(jobId);
        } catch {
          // Partial success: the workflow exists, the old job too. Say so,
          // and make the next Save repeat ONLY the delete.
          setSaveError('pipeline.errorConvertPartial');
          return;
        }
      } else if (useWorkflowApi || isWorkflowEdit) {
        const wfPayload = compileWorkflow(realNodes, edges, metadata);
        if (isEditing && editId) {
          await api.updateWorkflow(editId, wfPayload);
        } else {
          await api.createWorkflow(wfPayload);
        }
      } else {
        const payload = compilePipeline(realNodes, edges, metadata);
        if (isEditing && editId) {
          await api.updateJob(editId, payload);
        } else {
          await api.createJob(payload);
        }
      }
      setIsDirty(false);
      // Saved: nothing left to ask about before leaving.
      setUnsavedWork(null);
      navigate('jobs');
    } catch (err) {
      // Review 2026-11-12 #37: the service's reason, when it gave one.
      // (2) #47: a conflict choice a job cannot carry out is named as such.
      setSaveError(
        err instanceof JobConflictUnsupportedError
          ? err.i18nKey
          : saveErrorKey(err, 'pipeline.errorSave'),
      );
    } finally {
      setIsSaving(false);
    }
  }, [
    nodes,
    edges,
    metadata,
    isEditing,
    isWorkflowEdit,
    editId,
    jobId,
    api,
    navigate,
    setUnsavedWork,
  ]);

  const handleCancel = useCallback(() => {
    navigate('jobs');
  }, [navigate]);

  const handleNodeFocus = useCallback(
    (nodeId: string) => {
      void fitView({ nodes: [{ id: nodeId }], duration: motionDuration(300), padding: 0.5 });
    },
    [fitView],
  );

  const handleRun = useCallback(async () => {
    // Review 2026-11-12 #40: the service runs the stored version — never
    // while the screen shows something else.
    if (!editId || isStartingRun || isDirty) return;
    setIsStartingRun(true);
    setRunError(null);
    try {
      if (isWorkflowEdit) {
        await api.runWorkflow(editId);
      } else {
        await api.runJob(editId);
      }
    } catch (err) {
      // Never silent: without this the user believes a run is in progress.
      setRunError(t(runStartErrorKey(err)));
    } finally {
      setIsStartingRun(false);
    }
  }, [editId, isWorkflowEdit, isStartingRun, isDirty, api, t]);

  // Discard a pending node when the user cancels the inline config
  const handleNodeConfigCancel = useCallback(
    (nodeId: string) => {
      // If this is a pendingNodeId (just added, no config yet), delete it
      if (pendingNodeId === nodeId) {
        setNodes((nds) => nds.filter((n) => n.id !== nodeId));
        setEdges((eds) => eds.filter((e) => e.source !== nodeId && e.target !== nodeId));
        setPendingNodeId(null);
      }
      setExpandedNodeId(null);
    },
    [pendingNodeId, setNodes, setEdges],
  );

  // Handle drop from NodeSidebar
  const onDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }, []);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      const nodeType = event.dataTransfer.getData('application/syncvault-node-type');
      if (!nodeType) return;

      const definition = getNodeDefinition(nodeType);
      if (!definition) return;

      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      const nodeId = `node-${Date.now()}`;
      const newNode: Node = {
        id: nodeId,
        type: 'pipelineNode',
        position,
        data: {
          category: definition.category,
          nodeType: definition.type,
          label: definition.labelKey,
          icon: definition.icon,
          config: {},
          isConfigured: definition.configFields.length === 0,
        } satisfies PipelineNodeData,
      };

      history.push({ nodes: [...nodes], edges: [...edges] });
      setNodes((nds) => [...nds, newNode]);
      setIsDirty(true);
      scheduleRefit();

      // Open inline config if node has config fields
      if (definition.configFields.length > 0) {
        setExpandedNodeId(nodeId);
        setPendingNodeId(nodeId);
      }
    },
    [screenToFlowPosition, setNodes, scheduleRefit, nodes, edges, history],
  );

  // Request deletion of a node (shows confirmation)
  const handleDeleteNodeRequest = useCallback((nodeId: string) => {
    setDeleteConfirmNodeId(nodeId);
  }, []);

  // Confirmed deletion
  const handleDeleteNodeConfirm = useCallback(() => {
    if (!deleteConfirmNodeId) return;
    history.push({ nodes: [...nodes], edges: [...edges] });
    const id = deleteConfirmNodeId;
    setNodes((nds) => nds.filter((n) => n.id !== id));
    setEdges((eds) => eds.filter((e) => e.source !== id && e.target !== id));
    if (expandedNodeId === id) setExpandedNodeId(null);
    setDeleteConfirmNodeId(null);
    setIsDirty(true);
  }, [deleteConfirmNodeId, expandedNodeId, nodes, edges, history, setNodes, setEdges]);

  // ── Auto-layout ────────────────────────────────────────────────────────────
  const handleAutoLayout = useCallback(() => {
    history.push({ nodes: [...nodes], edges: [...edges] });
    const realNodes = nodes.filter((n) => n.type !== 'addNode');
    const realEdges = edges.filter(
      (e) => !e.source.startsWith('add-node') && !e.target.startsWith('add-node'),
    );
    const layouted = computeLayout(realNodes, realEdges);
    setNodes([...layouted, ...nodes.filter((n) => n.type === 'addNode')]);
    setIsDirty(true);
    scheduleRefit();
  }, [nodes, edges, history, setNodes, scheduleRefit]);

  // ── Undo / Redo handlers ──────────────────────────────────────────────────
  // Review 2026-11-12 #38: the history gets the state on screen and returns
  // the one to show. An open config panel belongs to a node that may no
  // longer exist, so it closes.
  const applyHistoryState = useCallback(
    (state: { nodes: Node[]; edges: Edge[] } | undefined) => {
      if (!state) return;
      setNodes(state.nodes);
      setEdges(state.edges);
      setExpandedNodeId(null);
      setPendingNodeId(null);
      setIsDirty(true);
    },
    [setNodes, setEdges],
  );

  const handleUndo = useCallback(() => {
    applyHistoryState(history.undo({ nodes: [...nodes], edges: [...edges] }));
  }, [history, nodes, edges, applyHistoryState]);

  const handleRedo = useCallback(() => {
    applyHistoryState(history.redo({ nodes: [...nodes], edges: [...edges] }));
  }, [history, nodes, edges, applyHistoryState]);

  // Keyboard shortcuts: Ctrl+Z = undo, Ctrl+Shift+Z / Ctrl+Y = redo
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // APP-26: typing in the name field, a config input or a select must
      // keep the native text undo instead of rewinding the graph.
      if (isEditableTarget(e.target)) return;
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      }
      if ((e.ctrlKey || e.metaKey) && ((e.key === 'z' && e.shiftKey) || e.key === 'y')) {
        e.preventDefault();
        handleRedo();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handleUndo, handleRedo]);

  // Compute which real nodes have at least one handle with no connected edge
  const unconnectedNodeIds = useMemo<Set<string>>(() => {
    const realNodes = nodes.filter((n) => n.type !== 'addNode');
    const result = new Set<string>();
    for (const n of realNodes) {
      const d = n.data as PipelineNodeData;
      const hasIncoming = d.category !== 'source';
      const hasOutgoing = d.category !== 'destination';
      if (hasIncoming && !edges.some((e) => e.target === n.id)) result.add(n.id);
      if (hasOutgoing && !edges.some((e) => e.source === n.id)) result.add(n.id);
    }
    return result;
  }, [nodes, edges]);

  // Compute action types for trigger event filtering
  const actionTypes = useMemo(() => {
    return nodes
      .filter((n) => n.type !== 'addNode')
      .map((n) => n.data as PipelineNodeData)
      .filter((d) => d.category === 'action')
      .map((d) => d.nodeType);
  }, [nodes]);

  // Per-step retry fields are only offered when the graph saves as a Workflow.
  const hiddenConfigKeys = useMemo(
    () =>
      hiddenConfigKeysForGraph(
        // Same narrowing as handleSave: every non-placeholder node carries
        // PipelineNodeData.
        nodes.filter((n) => n.type !== 'addNode') as Node<PipelineNodeData>[],
        { isWorkflowEdit },
      ),
    [nodes, isWorkflowEdit],
  );

  // Context value for child node components
  const editorContextValue = useMemo(
    () => ({
      onDeleteNode: handleDeleteNodeRequest,
      unconnectedNodeIds,
      expandedNodeId,
      onExpandNode: setExpandedNodeId,
      onNodeConfigUpdate: handleNodeConfigUpdate,
      onNodeConfigCancel: handleNodeConfigCancel,
      hiddenConfigKeys,
    }),
    [
      handleDeleteNodeRequest,
      unconnectedNodeIds,
      expandedNodeId,
      handleNodeConfigUpdate,
      handleNodeConfigCancel,
      hiddenConfigKeys,
    ],
  );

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

  if (loadError) {
    return (
      <div className="sv-page sv-pipeline-editor" data-testid="pipeline-editor">
        <div
          role="alert"
          className="sv-status-message sv-status-message--error"
          style={{ margin: 'var(--sv-space-3)' }}
          data-testid="pipeline-load-error"
        >
          <span aria-hidden="true">⚠</span> {t('pipeline.loadError')}
        </div>
        <div style={{ display: 'flex', gap: 'var(--sv-space-2)', margin: 'var(--sv-space-3)' }}>
          <button type="button" className="sv-btn sv-btn--ghost" onClick={handleCancel}>
            {t('pipeline.close')}
          </button>
          <button
            type="button"
            className="sv-btn sv-btn--primary"
            onClick={() => setLoadAttempt((n) => n + 1)}
          >
            {t('common.retry')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="sv-page sv-pipeline-editor" data-testid="pipeline-editor">
      {runError !== null && (
        <div style={{ margin: 'var(--sv-space-3)' }} data-testid="pipeline-run-error">
          <Toast
            message={runError}
            type="error"
            onClose={() => setRunError(null)}
            closeLabel={t('common.close')}
          />
        </div>
      )}
      {/* N3 (audit v0.4.2 re-review): warn when the loaded workflow carries
          step types removed by B4. Saving such a workflow without removing
          the legacy nodes will fail with a 400 at the Zod layer. */}
      {legacyStepTypes.length > 0 && (
        <div
          role="alert"
          className="sv-status-message sv-status-message--warning"
          style={{ margin: 'var(--sv-space-3)' }}
          data-testid="legacy-steps-banner"
        >
          <span aria-hidden="true">⚠</span>{' '}
          {t('pipeline.legacyStepsWarning', { types: legacyStepTypes.join(', ') })}
        </div>
      )}
      <PipelineToolbar
        name={metadata.name}
        onNameChange={(name) => {
          setMetadata((m) => ({ ...m, name }));
          setIsDirty(true);
          if (name.trim() !== '') {
            setNameErrorVisible(false);
            setSaveError(null);
          }
        }}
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
        isStartingRun={isStartingRun}
        isEditing={isEditing}
        isDirty={isDirty}
        hasErrors={validationErrors.length > 0}
        saveError={saveError}
        nameError={nameErrorVisible}
        onAutoLayout={handleAutoLayout}
        onUndo={handleUndo}
        onRedo={handleRedo}
        canUndo={history.canUndo}
        canRedo={history.canRedo}
      />

      <ValidationErrorPanel errors={validationErrors} onNodeFocus={handleNodeFocus} />

      <div className="sv-pipeline-editor__add-source">
        <button
          ref={addSourceBtnRef}
          type="button"
          className="sv-btn sv-btn--ghost sv-pipeline-editor__fab"
          onClick={handleAddSource}
          aria-label={t('pipeline.addSource')}
        >
          + {t('pipeline.addSource')}
        </button>
        <button
          ref={addActionBtnRef}
          type="button"
          className="sv-btn sv-btn--ghost sv-pipeline-editor__fab"
          onClick={handleAddAction}
          aria-label={t('pipeline.addAction')}
        >
          + {t('pipeline.addAction')}
        </button>
      </div>

      <div className="sv-pipeline-editor__workspace">
        <NodeSidebar />
        <div
          className="sv-canvas"
          data-testid="pipeline-canvas"
          onDragOver={onDragOver}
          onDrop={onDrop}
        >
          <PipelineEditorContext.Provider value={editorContextValue}>
            <ReactFlow
              nodes={nodes}
              edges={edges}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              onNodeClick={onNodeClick}
              onEdgeClick={onEdgeClick}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              snapToGrid
              snapGrid={[20, 20]}
              fitView
              fitViewOptions={{ padding: 0.3, maxZoom: 1 }}
              minZoom={0.2}
              maxZoom={1.5}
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
          </PipelineEditorContext.Provider>
        </div>
      </div>

      {/* Trigger editor */}
      <TriggerEditor
        triggers={metadata.triggers}
        onChange={(triggers) => {
          setMetadata((m) => ({ ...m, triggers }));
          setIsDirty(true);
        }}
        actionTypes={actionTypes}
      />

      {/* Delete confirmation dialog */}
      {deleteConfirmNodeId && (
        <div
          className="sv-confirm-dialog"
          role="alertdialog"
          aria-labelledby="sv-confirm-title"
          aria-describedby="sv-confirm-desc"
        >
          <div
            className="sv-confirm-dialog__backdrop"
            onClick={() => setDeleteConfirmNodeId(null)}
            aria-hidden="true"
          />
          <div className="sv-confirm-dialog__box">
            <h4 id="sv-confirm-title" className="sv-confirm-dialog__title">
              {t('pipeline.deleteNodeTitle')}
            </h4>
            <p id="sv-confirm-desc" className="sv-confirm-dialog__desc">
              {t('pipeline.deleteNodeDesc')}
            </p>
            <div className="sv-confirm-dialog__actions">
              <button
                type="button"
                className="sv-btn sv-btn--ghost"
                onClick={() => setDeleteConfirmNodeId(null)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="sv-btn sv-btn--danger"
                onClick={handleDeleteNodeConfirm}
              >
                {t('common.delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Suggestion popup */}
      {showSuggestion && (
        <SuggestionPopup
          fromCategory={showSuggestion.fromCategory}
          fromNodeType={showSuggestion.fromNodeType}
          position={showSuggestion.position}
          onSelect={handleAddNode}
          onClose={() => setShowSuggestion(null)}
        />
      )}

      {/* Edge condition + trigger selector */}
      {selectedEdgeId && (
        <div
          className="sv-edge-condition-selector"
          role="dialog"
          aria-label={t('pipeline.config.edgeCondition')}
        >
          <div
            className="sv-edge-condition-selector__backdrop"
            onClick={() => setSelectedEdgeId(null)}
            aria-hidden="true"
          />
          <div className="sv-edge-condition-selector__popup">
            <p className="sv-edge-condition-selector__title">
              {t('pipeline.config.edgeCondition')}
            </p>
            {(['always', 'on-success', 'on-failure'] as const).map((cond) => (
              <button
                key={cond}
                type="button"
                className={`sv-btn sv-btn--ghost sv-edge-condition-selector__option sv-edge-condition-selector__option--${cond}`}
                onClick={() => handleEdgeConditionChange(selectedEdgeId, cond)}
              >
                {cond === 'always' && t('pipeline.config.edgeConditionAlways')}
                {cond === 'on-success' && `✓ ${t('pipeline.config.edgeConditionOnSuccess')}`}
                {cond === 'on-failure' && `✗ ${t('pipeline.config.edgeConditionOnFailure')}`}
              </button>
            ))}

            {/* Edge trigger section */}
            <hr
              style={{
                border: 'none',
                borderTop: '1px solid var(--sv-border-subtle)',
                margin: '8px 0',
              }}
            />
            <p className="sv-edge-condition-selector__title">{t('trigger.title')}</p>
            {(() => {
              const selectedEdge = edges.find((e) => e.id === selectedEdgeId);
              const currentTrigger = selectedEdge?.data?.['trigger'] as EdgeTrigger | undefined;
              return (
                <>
                  {[
                    { type: '', label: t('trigger.noTriggerOnEdge', 'Kein Trigger') },
                    { type: 'manual', label: t('trigger.manual') },
                    { type: 'schedule', label: t('trigger.schedule') },
                    { type: 'file-watcher', label: t('trigger.file-watcher') },
                  ].map((opt) => (
                    <button
                      key={opt.type}
                      type="button"
                      className={`sv-btn sv-btn--ghost sv-edge-condition-selector__option${currentTrigger?.type === opt.type || (!currentTrigger && opt.type === '') ? ' sv-edge-condition-selector__option--active' : ''}`}
                      onClick={() => {
                        setEdges((eds) =>
                          eds.map((e) => {
                            if (e.id !== selectedEdgeId) return e;
                            const data = { ...((e.data as Record<string, unknown>) ?? {}) };
                            if (opt.type === '') {
                              delete data['trigger'];
                            } else {
                              data['trigger'] = {
                                type: opt.type,
                                cron: opt.type === 'schedule' ? DEFAULT_SCHEDULE_CRON : undefined,
                              };
                            }
                            return { ...e, data };
                          }),
                        );
                        setIsDirty(true);
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </>
              );
            })()}
          </div>
        </div>
      )}
    </div>
  );
}

export function PipelineEditorPage(): React.JSX.Element {
  const { params } = useNavigation();
  // APP-11: one editor instance per edited entity. `navigate()` to another
  // id while the editor is mounted would otherwise keep the previous graph,
  // metadata, undo history and dirty flag — and Save would write them to
  // the NEW id. The key forces a clean remount on every id change.
  const entityKey = params['jobId']
    ? `job:${params['jobId']}`
    : params['workflowId']
      ? `workflow:${params['workflowId']}`
      : 'new';
  return (
    <ReactFlowProvider key={entityKey}>
      <PipelineEditorInner />
    </ReactFlowProvider>
  );
}
