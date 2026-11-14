// ---------------------------------------------------------------------------
// SyncVault — Pipeline Node Component
// ---------------------------------------------------------------------------
// Custom React Flow node with category-colored header, icon, label,
// connection handles, and configuration status badge.
// ---------------------------------------------------------------------------

import React, {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import type { PipelineNodeData } from '../types.js';
import { NodeConfigFields } from './NodeConfigFields.js';

/** Context providing pipeline-editor actions to custom node components. */
export interface PipelineEditorContextValue {
  onDeleteNode: (nodeId: string) => void;
  /** Node IDs whose handles have no connected edges (shown with warning color). */
  unconnectedNodeIds: Set<string>;
  /** ID of the currently expanded (inline-config) node, or null. */
  expandedNodeId: string | null;
  /** Expand or collapse a node's inline config. Pass null to collapse. */
  onExpandNode: (nodeId: string | null) => void;
  /** Save updated config for a node from inline editing. */
  onNodeConfigUpdate: (nodeId: string, config: Record<string, unknown>) => void;
  /** Cancel inline config editing for a node. */
  onNodeConfigCancel: (nodeId: string) => void;
  /**
   * Config field keys the inline editor must not offer for the current graph
   * (the per-step retry fields while the graph would be saved as a Job).
   */
  hiddenConfigKeys: ReadonlySet<string>;
}

export const PipelineEditorContext = createContext<PipelineEditorContextValue>({
  onDeleteNode: () => undefined,
  unconnectedNodeIds: new Set(),
  expandedNodeId: null,
  onExpandNode: () => undefined,
  onNodeConfigUpdate: () => undefined,
  onNodeConfigCancel: () => undefined,
  hiddenConfigKeys: new Set(),
});

/** SVG icons for pipeline nodes. */
export function NodeIcon({ name }: { name: string }): React.JSX.Element {
  switch (name) {
    case 'folder':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M2 6V15a1 1 0 001 1h14a1 1 0 001-1V8a1 1 0 00-1-1h-7l-2-2H3a1 1 0 00-1 1z"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      );
    case 'server':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="3" y="3" width="14" height="5" rx="1" stroke="currentColor" strokeWidth="1.5" />
          <rect x="3" y="12" width="14" height="5" rx="1" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="6" cy="5.5" r="1" fill="currentColor" />
          <circle cx="6" cy="14.5" r="1" fill="currentColor" />
        </svg>
      );
    case 'lock':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect
            x="4"
            y="9"
            width="12"
            height="8"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path d="M7 9V6.5a3 3 0 016 0V9" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    case 'filter':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M3 4h14l-5 6v5l-4 2V10L3 4z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'shield':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M10 2l6 3v5c0 3.5-2.5 6.5-6 8-3.5-1.5-6-4.5-6-8V5l6-3z"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M8 10l2 2 3-4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'layers':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M10 3l7 4-7 4-7-4 7-4z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path
            d="M3 11l7 4 7-4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M3 15l7 4 7-4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'compare':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M4 4h5v12H4z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M11 4h5v12h-5z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M9 10h2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case 'archive':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="3" y="4" width="14" height="3" rx="1" stroke="currentColor" strokeWidth="1.5" />
          <path d="M4 7v8a1 1 0 001 1h10a1 1 0 001-1V7" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 11h4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case 'copy':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect x="7" y="3" width="10" height="12" rx="1" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M4 6H3a1 1 0 00-1 1v10a1 1 0 001 1h10a1 1 0 001-1v-1"
            stroke="currentColor"
            strokeWidth="1.5"
          />
        </svg>
      );
    case 'move':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M4 10h12M12 6l4 4-4 4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'trash':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M3 6h14M8 6V4h4v2M5 6l1 11h8l1-11"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'clock':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M10 6v4l3 2"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'email':
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <rect
            x="2"
            y="4"
            width="16"
            height="12"
            rx="1.5"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M2 6l8 5 8-5"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    default:
      return (
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
  }
}

/** Returns the most relevant human-readable config summary for a node (path, host, etc.). */
function getPrimaryConfigValue(data: PipelineNodeData): string {
  const { config } = data;
  if (!config) return '';
  if (typeof config['path'] === 'string' && config['path']) return config['path'];
  if (typeof config['destPath'] === 'string' && config['destPath']) return config['destPath'];
  if (typeof config['host'] === 'string' && config['host']) {
    const port = typeof config['port'] === 'number' ? `:${config['port']}` : '';
    return `${config['host']}${port}`;
  }
  return '';
}

/** Category → accent color class suffix. */
function categoryClass(category: string): string {
  switch (category) {
    case 'source':
      return 'sv-pipeline-node--source';
    case 'action':
      return 'sv-pipeline-node--action';
    case 'destination':
      return 'sv-pipeline-node--destination';
    default:
      return '';
  }
}

// Terminal node type sets (only always-terminal actions — no more destPath terminal)
const ALWAYS_TERMINAL = new Set(['delete-action', 'delete-condition-action']);

/**
 * Renders the inline NodeConfigFields for an expanded pipeline node and owns
 * the local, unsaved edit state. The local state is scoped to this component
 * so React's conditional rendering naturally discards it on collapse and
 * reinitializes it from `nodeData.config` on reopen — same discipline as
 * NodeConfigPanel.
 *
 * Regression guard: before v0.2.4 the inline variant passed `onChange={() => {}}`
 * and `config={nodeData.config}` directly, which made the entire inline edit
 * flow (typing + folder picker) a no-op. See PipelineNode.spec.tsx
 * "inline config editing" describe block.
 */
function InlineNodeConfig({
  nodeId,
  nodeData,
  onUpdate,
  onCancel,
  hiddenFieldKeys,
}: {
  nodeId: string;
  nodeData: PipelineNodeData;
  onUpdate: (nodeId: string, config: Record<string, unknown>) => void;
  onCancel: (nodeId: string) => void;
  hiddenFieldKeys: ReadonlySet<string>;
}): React.JSX.Element {
  const [localConfig, setLocalConfig] = useState<Record<string, unknown>>({
    ...(nodeData.config ?? {}),
  });

  const handleChange = useCallback((key: string, value: unknown) => {
    setLocalConfig((prev) => ({ ...prev, [key]: value }));
  }, []);

  const handleSave = useCallback(
    (cfg: Record<string, unknown>) => {
      onUpdate(nodeId, cfg);
    },
    [nodeId, onUpdate],
  );

  const handleCancel = useCallback(() => {
    onCancel(nodeId);
  }, [nodeId, onCancel]);

  // Review 2026-11-12 (2) #69: opened from the keyboard, the form is where
  // the focus goes; Escape closes it and gives the focus back to the node.
  const formRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    formRef.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
  }, []);
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      const wrapper = formRef.current?.closest<HTMLElement>('.react-flow__node');
      handleCancel();
      wrapper?.focus();
    },
    [handleCancel],
  );

  return (
    // Keys only bubble here from the fields inside; the div is no control.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div className="sv-pipeline-node__inline-config" ref={formRef} onKeyDown={handleKeyDown}>
      <NodeConfigFields
        nodeId={nodeId}
        nodeType={nodeData.nodeType}
        config={localConfig}
        compact
        onChange={handleChange}
        onSave={handleSave}
        onCancel={handleCancel}
        hiddenFieldKeys={hiddenFieldKeys}
      />
    </div>
  );
}

function PipelineNodeComponent({ id, data, selected }: NodeProps): React.JSX.Element {
  const { t } = useTranslation();
  const {
    onDeleteNode,
    unconnectedNodeIds,
    expandedNodeId,
    onNodeConfigUpdate,
    onNodeConfigCancel,
    hiddenConfigKeys,
  } = useContext(PipelineEditorContext);
  const nodeRef = useRef<HTMLDivElement>(null);
  const nodeData = data as unknown as PipelineNodeData;
  const { category, label, icon, isConfigured, runStatus } = nodeData;
  const isUnconnected = unconnectedNodeIds.has(id);
  const isExpanded = expandedNodeId === id;

  const isTerminal = category === 'action' && ALWAYS_TERMINAL.has(nodeData.nodeType);

  // Focus the node when selected so the focus-visible outline appears — on
  // React Flow's wrapper, the one focusable element of a node (#69).
  useEffect(() => {
    if (!selected) return;
    const wrapper = nodeRef.current?.closest<HTMLElement>('.react-flow__node');
    // Not away from a field of this node's own form.
    if (wrapper && !wrapper.contains(document.activeElement)) wrapper.focus();
  }, [selected]);

  return (
    <div
      ref={nodeRef}
      className={`sv-pipeline-node ${categoryClass(category)}${selected ? ' sv-pipeline-node--selected' : ''}${isUnconnected ? ' sv-pipeline-node--unconnected' : ''}${isExpanded ? ' sv-pipeline-node--expanded' : ''}${runStatus ? ` sv-pipeline-node--${runStatus}` : ''}`}
      // Review 2026-11-12 (2) #69: a named group, not a button — it holds
      // the delete button and the config form. The wrapper React Flow puts
      // around it is the focusable element; Enter on it opens the form.
      role="group"
      aria-label={`${t(label)} — ${t(`pipeline.category.${category}`)}`}
    >
      {/* Input handle (not on source nodes) */}
      {category !== 'source' && (
        <Handle
          type="target"
          position={Position.Left}
          className={`sv-pipeline-node__handle${isUnconnected ? ' sv-pipeline-node__handle--warn' : ''}`}
        />
      )}

      {/* Node header */}
      <div className="sv-pipeline-node__header">
        <span className="sv-pipeline-node__icon">
          <NodeIcon name={icon} />
        </span>
        <span className="sv-pipeline-node__label">{t(label)}</span>
        {!isConfigured && (
          <span
            className="sv-pipeline-node__badge sv-pipeline-node__badge--warning"
            title={t('pipeline.unconfigured')}
            aria-label={t('pipeline.unconfigured')}
          >
            !
          </span>
        )}
        {isConfigured && (
          <span
            className="sv-pipeline-node__badge sv-pipeline-node__badge--ok"
            aria-label={t('pipeline.configured')}
          >
            &#10003;
          </span>
        )}
        {isTerminal && (
          <span
            className="sv-pipeline-node__badge sv-pipeline-node__badge--terminal"
            aria-label={t('pipeline.node.endBadge')}
            title={t('pipeline.node.endBadge')}
          >
            ■
          </span>
        )}
        {/* Delete button — visible on hover/selection */}
        <button
          type="button"
          className="sv-pipeline-node__delete"
          aria-label={t('pipeline.deleteNode')}
          title={t('pipeline.deleteNode')}
          onClick={(e) => {
            e.stopPropagation();
            onDeleteNode(id);
          }}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M2 2l8 8M10 2l-8 8"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>

      {/* Category label */}
      <div className="sv-pipeline-node__category">{t(`pipeline.category.${category}`)}</div>

      {/* Config value preview */}
      {isConfigured && getPrimaryConfigValue(nodeData) && (
        <div className="sv-pipeline-node__config-preview" title={getPrimaryConfigValue(nodeData)}>
          {getPrimaryConfigValue(nodeData)}
        </div>
      )}

      {/* Inline config fields (expanded mode).
          InlineNodeConfig is a separate component so its local state is
          discarded when the node is collapsed and freshly initialized from
          nodeData.config when it is reopened — mirroring NodeConfigPanel. */}
      {isExpanded && (
        <InlineNodeConfig
          nodeId={id}
          nodeData={nodeData}
          onUpdate={onNodeConfigUpdate}
          onCancel={onNodeConfigCancel}
          hiddenFieldKeys={hiddenConfigKeys}
        />
      )}

      {/* Output handle (not on destination nodes, not on always-terminal actions) */}
      {category !== 'destination' && !isTerminal && (
        <Handle
          type="source"
          position={Position.Right}
          className={`sv-pipeline-node__handle${isUnconnected ? ' sv-pipeline-node__handle--warn' : ''}`}
        />
      )}
    </div>
  );
}

export const PipelineNode = memo(PipelineNodeComponent);
