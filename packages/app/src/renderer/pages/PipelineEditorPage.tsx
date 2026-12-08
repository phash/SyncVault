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
import type { Node, Edge, Connection, NodeTypes, EdgeTypes, OnBeforeDelete } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useTranslation } from 'react-i18next';
import type { Job, Workflow } from '@syncvault/core';
import { JobType } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useWorkflowRuns } from '../hooks/useWebSocket.js';
import { Toast } from '../components/ui/Toast.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { EdgeOptionsPopup } from '../pipeline/components/EdgeOptionsPopup.js';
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
  initialNodeConfig,
  JobConflictUnsupportedError,
  validatePipeline,
} from '../pipeline/compiler.js';
import { getNodeDefinition } from '../pipeline/node-registry.js';
import { buildFlowAriaLabels, createEdgeLabeller } from '../pipeline/flow-a11y.js';
import { computeLayout } from '../pipeline/auto-layout.js';
import { useUndoRedo } from '../hooks/useUndoRedo.js';
import { runStartErrorKey } from '../utils/run-start-error.js';
import { saveErrorKey } from '../utils/save-error-key.js';
import { checkFolderForSave, folderCheckErrorKey } from '../utils/check-folders.js';
import { PickedFoldersContext } from '../pipeline/picked-folders.js';
import type { PickedFolders } from '../pipeline/picked-folders.js';
import { motionDuration } from '../utils/reduced-motion.js';
import {
  DEFAULT_KEEP_COUNT,
  unboundedBackupStepIds,
  withDefaultRetention,
  type RetentionGraphStep,
} from '../utils/backup-retention.js';
import type {
  PipelineNodeData,
  NodeDefinition,
  NodeCategory,
  PipelineMetadata,
  PipelineEdgeData,
} from '../pipeline/types.js';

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

// Review 2026-11-12 (3) #98: one object each, so a re-render of the editor
// does not make React Flow write them into its store again.
const SNAP_GRID: [number, number] = [20, 20];
const FIT_VIEW_OPTIONS = { padding: 0.3, maxZoom: 1 };
const PRO_OPTIONS = { hideAttribution: true };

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

/**
 * The first folder of the graph the save must stop on (review 2026-11-12 (3)
 * #13), with the node it belongs to, or `null`. Every non-empty `path` field
 * of every step is asked once; a folder picked in the dialog is granted
 * first. The service decides — the renderer never judges the allowlist.
 */
async function firstRefusedFolder(
  api: Parameters<typeof checkFolderForSave>[0],
  nodes: Node<PipelineNodeData>[],
  picked: ReadonlySet<string>,
): Promise<{ nodeId: string; key: string } | null> {
  const seen = new Set<string>();
  for (const node of nodes) {
    const fields = getNodeDefinition(node.data.nodeType)?.configFields ?? [];
    for (const field of fields) {
      if (field.type !== 'path') continue;
      const raw = node.data.config[field.key];
      const folder = typeof raw === 'string' ? raw.trim() : '';
      if (folder === '' || seen.has(folder)) continue;
      seen.add(folder);
      const check = await checkFolderForSave(api, folder, picked);
      const key = folderCheckErrorKey(check);
      if (key === null) continue;
      // A source that does not exist has no grant button under it.
      const missingSource = node.data.category === 'source' && check.access === 'missing';
      return {
        nodeId: node.id,
        key:
          key === 'simpleJob.error.folderNotGranted'
            ? missingSource
              ? 'simpleJob.access.sourceMissing'
              : 'pipeline.errorFolderNotGranted'
            : key,
      };
    }
  }
  return null;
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
  // Review 2026-11-12 #35: the job → workflow conversion asks in the shared
  // dialog (it used the native window.confirm); a save waits for the answer.
  const [convertQuestion, setConvertQuestion] = useState(false);
  const convertAnswerRef = useRef<((ok: boolean) => void) | null>(null);
  const askConvert = useCallback(
    (): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        convertAnswerRef.current = resolve;
        setConvertQuestion(true);
      }),
    [],
  );
  const answerConvert = useCallback((ok: boolean): void => {
    const resolve = convertAnswerRef.current;
    convertAnswerRef.current = null;
    setConvertQuestion(false);
    resolve?.(ok);
  }, []);
  // Leaving the page with the question open is a "no".
  useEffect(() => (): void => convertAnswerRef.current?.(false), []);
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
  // Review 2026-11-12 (3) #13: folders picked in the folder dialog — the
  // pick is the consent to grant them, also after the step was confirmed.
  const [pickedFolders, setPickedFolders] = useState<ReadonlySet<string>>(() => new Set());
  const pickedFoldersValue = useMemo<PickedFolders>(
    () => ({
      picked: pickedFolders,
      onPicked: (folder) =>
        setPickedFolders((prev) => (prev.has(folder) ? prev : new Set(prev).add(folder))),
    }),
    [pickedFolders],
  );
  /** Whether the name field should be shown as invalid (set after a failed save attempt). */
  const [nameErrorVisible, setNameErrorVisible] = useState(false);

  // ── Undo / Redo ────────────────────────────────────────────────────────────
  const history = useUndoRedo<{ nodes: Node[]; edges: Edge[] }>();

  // ── Live run status via WebSocket ──────────────────────────────────────────
  const { recordEdge } = useNodeFrequency();
  // APP-12/APP-18: the step tracker lives in the shared WebSocket provider,
  // so events are never lost to React batching and a run that started before
  // this page opened is still shown. (3) #98: only the runs — a plain job's
  // progress frames must not re-render the editor.
  const runs = useWorkflowRuns();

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

  // Field feedback 2026-12 (WP6): a `backup` block no `retention` block
  // limits grows its destination with every run until it is full.
  const retentionGraph = useMemo((): RetentionGraphStep[] => {
    const stepType: Record<string, string> = {
      'backup-action': 'backup',
      'retention-action': 'retention',
    };
    return nodes
      .filter((n) => n.type !== 'addNode')
      .map((n) => {
        const data = n.data as PipelineNodeData;
        return { id: n.id, type: stepType[data.nodeType] ?? data.nodeType, config: data.config };
      });
  }, [nodes]);
  const hasUnboundedBackup = useMemo(
    () => unboundedBackupStepIds(retentionGraph).length > 0,
    [retentionGraph],
  );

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

  /** The "add a step" popup after the last real node, at a screen position. */
  const openAddSuggestion = useCallback(
    (position: { x: number; y: number }) => {
      // Determine the category of the last real node
      const realNodes = nodes.filter((n) => n.type !== 'addNode');
      const lastReal = realNodes[realNodes.length - 1];
      const fromCategory: NodeCategory | null = lastReal
        ? (lastReal.data as PipelineNodeData).category
        : null;
      setShowSuggestion({
        fromCategory,
        fromNodeType: lastReal ? (lastReal.data as PipelineNodeData).nodeType : undefined,
        position,
        afterNodeId: lastReal?.id,
      });
    },
    [nodes],
  );

  const onNodeClick = useCallback(
    (event: React.MouseEvent, node: Node) => {
      if (node.type === 'addNode') {
        // Use screen coordinates so the popup appears at the cursor, not at canvas coords
        openAddSuggestion({ x: event.clientX, y: event.clientY });
      } else if (
        event.target instanceof Element &&
        event.target.closest('.sv-pipeline-node__inline-config') !== null
      ) {
        // Review 2026-11-12 (3) #13: a click IN the open settings (the folder
        // button, a field) is not a click on the node — it closed the form,
        // and a folder picked a moment later was lost with it.
      } else {
        setExpandedNodeId((prev) => (prev === node.id ? null : node.id));
      }
    },
    [openAddSuggestion],
  );

  // Review 2026-11-12 (2) #69: Enter (or F2) on a focused node does what a
  // click does — opens its settings, or the "add a step" popup. Only keys on
  // the node wrapper itself: a key typed in a field of the form is the field's.
  const handleCanvasKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' && event.key !== 'F2') return;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.classList.contains('react-flow__node')) {
        return;
      }
      const node = nodes.find((n) => n.id === target.getAttribute('data-id'));
      if (!node) return;
      event.preventDefault();
      if (node.type === 'addNode') {
        const rect = target.getBoundingClientRect();
        openAddSuggestion({ x: rect.right, y: rect.top });
      } else {
        setExpandedNodeId((prev) => (prev === node.id ? null : node.id));
      }
    },
    [nodes, openAddSuggestion],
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
          config: initialNodeConfig(definition.type, metadata),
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
    [nodes, edges, showSuggestion, setNodes, setEdges, recordEdge, history, metadata],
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

  // The graph as it is now, and the newest handleSave — an edit made while
  // the folder check waits (seconds for a sleeping NAS) restarts the save
  // with it instead of being dropped.
  const latestGraph = useRef({ nodes, edges, metadata });
  const handleSaveRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    latestGraph.current = { nodes, edges, metadata };
  });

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

    // Review 2026-11-12 (3) #13: every folder of the graph is checked by the
    // service before anything is stored; a picked one is granted here. A
    // folder that may not be used stops the save and its step opens, with
    // the notice and its grant button.
    setIsSaving(true);
    let changedMeanwhile: boolean;
    try {
      const refused = await firstRefusedFolder(api, realNodes, pickedFolders);
      if (refused !== null) {
        setSaveError(refused.key);
        setExpandedNodeId(refused.nodeId);
        return;
      }
      const now = latestGraph.current;
      changedMeanwhile = now.nodes !== nodes || now.edges !== edges || now.metadata !== metadata;
    } finally {
      setIsSaving(false);
    }
    // Edited during the check: save what is there now (checked again).
    if (changedMeanwhile) {
      await handleSaveRef.current?.();
      return;
    }

    // Determine if we should use the Workflow API (new action types or
    // multi-source/dest). The decision lives in compiler.ts next to the
    // `compilePipeline` guard that refuses the same node types — the second
    // hand-maintained copy that used to sit here is what let `backup-action`
    // and `retention-action` fall through to the Job API, which cannot carry
    // `nameTemplate`, `packed`, `format` or `keepCount` and dropped all four
    // while reporting a successful save.
    const useWorkflowApi = requiresWorkflowApi(realNodes);

    setIsSaving(true);
    // Review 2026-11-12 #120: the id the jobs page shows as saved.
    let savedId: string;
    try {
      if (jobId && (useWorkflowApi || convertedWorkflowIdRef.current !== null)) {
        // APP-19: a JOB that now contains workflow-only nodes (Sicherung,
        // Aufbewahrung) can only be stored as a workflow. `updateWorkflow`
        // with the job's id is a 404 — convert instead: create the workflow
        // FIRST (a failed create never loses the job), then delete the job.
        let convertedId = convertedWorkflowIdRef.current;
        if (convertedId === null) {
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
          // Review 2026-11-12 (3) #175: a workflow cannot check file content.
          // Converting would quietly drop the job's integrity check.
          if (base?.options.verifyIntegrity === true) {
            setSaveError('pipeline.errorConvertIntegrity');
            return;
          }
          // The conversion deletes the job and its restore copies (Undo):
          // asked like a delete, before anything is created.
          if (!(await askConvert())) return;
          const created = await api.createWorkflow(compileWorkflow(realNodes, edges, metadata));
          convertedWorkflowIdRef.current = created.id;
          convertedId = created.id;
        }
        savedId = convertedId;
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
          savedId = editId;
        } else {
          savedId = (await api.createWorkflow(wfPayload)).id;
        }
      } else {
        const payload = compilePipeline(realNodes, edges, metadata);
        if (isEditing && editId) {
          await api.updateJob(editId, payload);
          savedId = editId;
        } else {
          savedId = (await api.createJob(payload)).id;
        }
      }
      setIsDirty(false);
      // Saved: nothing left to ask about before leaving.
      setUnsavedWork(null);
      navigate('jobs', { saved: savedId, savedName: metadata.name.trim() });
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
    pickedFolders,
    askConvert,
  ]);
  useEffect(() => {
    handleSaveRef.current = handleSave;
  }, [handleSave]);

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

  /**
   * A block from the palette, as a free-standing node at `position` with its
   * settings open (dropped, or — review 2026-11-12 (3) #146 — clicked or
   * pressed with Enter / Space).
   */
  const addPaletteNode = useCallback(
    (nodeType: string, position: { x: number; y: number }) => {
      const definition = getNodeDefinition(nodeType);
      if (!definition) return;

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
          config: initialNodeConfig(definition.type, metadata),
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
    [setNodes, scheduleRefit, nodes, edges, history, metadata],
  );

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      const nodeType = event.dataTransfer.getData('application/syncvault-node-type');
      if (!nodeType) return;
      addPaletteNode(nodeType, screenToFlowPosition({ x: event.clientX, y: event.clientY }));
    },
    [screenToFlowPosition, addPaletteNode],
  );

  // A clicked block goes to the right of the right-most node on the canvas —
  // the '+' placeholders included, or it would cover one.
  const handlePaletteAdd = useCallback(
    (nodeType: string) => {
      const x =
        nodes.length === 0
          ? NODE_START_X
          : Math.max(...nodes.map((n) => n.position.x)) + NODE_SPACING_X;
      addPaletteNode(nodeType, { x, y: NODE_Y });
    },
    [nodes, addPaletteNode],
  );

  // Request deletion of a node (shows confirmation)
  const handleDeleteNodeRequest = useCallback((nodeId: string) => {
    setDeleteConfirmNodeId(nodeId);
  }, []);

  // Review 2026-11-12 (2) #68: the Delete key goes the same way as the ×
  // button — a node is asked about (and then undoable and dirty); an edge
  // goes at once, with an undo entry and the dirty flag. React Flow's own
  // removal never runs for a node, so nothing vanishes unrecorded.
  const handleBeforeDelete = useCallback<OnBeforeDelete<Node, Edge>>(
    ({ nodes: doomedNodes, edges: doomedEdges }) => {
      const realNode = doomedNodes.find((n) => n.type !== 'addNode');
      if (realNode) {
        handleDeleteNodeRequest(realNode.id);
        return Promise.resolve(false);
      }
      if (doomedNodes.length > 0) return Promise.resolve(false);
      const realEdges = doomedEdges.filter(
        (e) => !e.source.startsWith('add-node') && !e.target.startsWith('add-node'),
      );
      if (realEdges.length === 0) return Promise.resolve(false);
      history.push({ nodes: [...nodes], edges: [...edges] });
      setIsDirty(true);
      setSelectedEdgeId((prev) => (prev && realEdges.some((e) => e.id === prev) ? null : prev));
      return Promise.resolve({ nodes: [], edges: realEdges });
    },
    [handleDeleteNodeRequest, history, nodes, edges],
  );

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

  // Field feedback 2026-12 (WP6): the banner's fix — an ordinary, undoable,
  // unsaved edit: sets the keep count of an unlimited retention block or adds
  // one behind each unbounded backup block (on-success).
  const handleLimitBackups = useCallback(() => {
    const realEdges = edges.filter(
      (e) => !e.source.startsWith('add-node') && !e.target.startsWith('add-node'),
    );
    const out = withDefaultRetention(
      retentionGraph,
      realEdges.map((e) => ({ id: e.id, from: e.source, to: e.target })),
    );
    const definition = getNodeDefinition('retention-action');
    if (!definition) return;
    history.push({ nodes: [...nodes], edges: [...edges] });
    const changed = new Set(out.changedStepIds);
    const configOf = (id: string): Record<string, unknown> =>
      out.steps.find((x) => x.id === id)?.config ?? {};
    const added: Node[] = [];
    const addedEdges: Edge[] = [];
    for (const id of out.addedStepIds) {
      const edge = out.edges.find((e) => e.to === id);
      const from = nodes.find((n) => n.id === edge?.from);
      added.push({
        id,
        type: 'pipelineNode',
        position: {
          x: (from?.position.x ?? NODE_START_X) + NODE_SPACING_X,
          y: from?.position.y ?? NODE_Y,
        },
        data: {
          category: definition.category,
          nodeType: definition.type,
          label: definition.labelKey,
          icon: definition.icon,
          config: { ...initialNodeConfig(definition.type, metadata), ...configOf(id) },
          isConfigured: true,
        } satisfies PipelineNodeData,
      });
      if (edge) {
        addedEdges.push({
          id: edge.id,
          source: edge.from,
          target: id,
          type: 'pipelineEdge',
          data: { condition: 'on-success' },
        });
      }
    }
    setNodes((nds) => [
      ...nds.map((n) =>
        changed.has(n.id)
          ? {
              ...n,
              data: { ...(n.data as PipelineNodeData), config: configOf(n.id) },
            }
          : n,
      ),
      ...added,
    ]);
    setEdges((eds) => [...eds, ...addedEdges]);
    setIsDirty(true);
    scheduleRefit();
  }, [edges, nodes, retentionGraph, history, metadata, setNodes, setEdges, scheduleRefit]);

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

  // Review 2026-11-12 (2) #176: React Flow's screen-reader texts in the UI
  // language, and edges named by the steps they connect.
  const flowAriaLabels = useMemo(() => buildFlowAriaLabels(t), [t]);
  // One labeller per editor: unchanged edges keep their objects, and the
  // array stays the same while a node is dragged (nodes change every frame).
  const [edgeLabeller] = useState(createEdgeLabeller);
  const flowEdges = useMemo(() => edgeLabeller(edges, nodes, t), [edgeLabeller, edges, nodes, t]);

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

  const selectedEdgeData: Partial<PipelineEdgeData> | undefined = selectedEdgeId
    ? edges.find((e) => e.id === selectedEdgeId)?.data
    : undefined;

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
      {hasUnboundedBackup && (
        <div
          className="sv-status-message sv-status-message--warning"
          style={{ margin: 'var(--sv-space-3)' }}
          data-testid="pipeline-unbounded-backup"
        >
          <span aria-hidden="true">⚠</span> {t('retention.unboundedWarning')}{' '}
          <button
            type="button"
            className="sv-btn sv-btn--ghost sv-btn--sm"
            onClick={handleLimitBackups}
            data-testid="pipeline-limit-backups"
          >
            {t('retention.fixButton', { count: DEFAULT_KEEP_COUNT })}
          </button>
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
        <NodeSidebar onAddNode={handlePaletteAdd} />
        {/* Keys bubble here from the focusable node wrappers inside. */}
        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
        <div
          className="sv-canvas"
          data-testid="pipeline-canvas"
          onDragOver={onDragOver}
          onDrop={onDrop}
          onKeyDown={handleCanvasKeyDown}
        >
          <PickedFoldersContext.Provider value={pickedFoldersValue}>
            <PipelineEditorContext.Provider value={editorContextValue}>
              <ReactFlow
                nodes={nodes}
                edges={flowEdges}
                ariaLabelConfig={flowAriaLabels}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                onNodeClick={onNodeClick}
                onEdgeClick={onEdgeClick}
                nodeTypes={nodeTypes}
                edgeTypes={edgeTypes}
                snapToGrid
                snapGrid={SNAP_GRID}
                fitView
                fitViewOptions={FIT_VIEW_OPTIONS}
                minZoom={0.2}
                maxZoom={1.5}
                proOptions={PRO_OPTIONS}
                deleteKeyCode="Delete"
                onBeforeDelete={handleBeforeDelete}
              >
                <Background
                  variant={BackgroundVariant.Dots}
                  gap={20}
                  size={1}
                  color="var(--sv-canvas-dot, rgba(255,255,255,0.06))"
                />
              </ReactFlow>
            </PipelineEditorContext.Provider>
          </PickedFoldersContext.Provider>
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

      {/* Delete confirmation — (2) #171: the shared dialog, modal, with
          the focus inside, a focus trap and Escape. */}
      {deleteConfirmNodeId && (
        <ConfirmDialog
          variant="danger"
          title={t('pipeline.deleteNodeTitle')}
          message={t('pipeline.deleteNodeDesc')}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          onConfirm={handleDeleteNodeConfirm}
          onCancel={() => setDeleteConfirmNodeId(null)}
        />
      )}

      {convertQuestion && (
        <ConfirmDialog
          variant="danger"
          title={t('jobs.convertTitle')}
          message={t('jobs.convertConfirm')}
          confirmLabel={t('jobs.convertOk')}
          cancelLabel={t('common.cancel')}
          onConfirm={() => answerConvert(true)}
          onCancel={() => answerConvert(false)}
        />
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

      {/* Edge condition selector — (2) #171: a modal dialog */}
      {selectedEdgeId && (
        <EdgeOptionsPopup
          condition={selectedEdgeData?.condition ?? 'always'}
          onConditionChange={(cond) => handleEdgeConditionChange(selectedEdgeId, cond)}
          onClose={() => setSelectedEdgeId(null)}
        />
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
