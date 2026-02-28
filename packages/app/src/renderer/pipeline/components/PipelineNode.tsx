// ---------------------------------------------------------------------------
// SyncVault — Pipeline Node Component
// ---------------------------------------------------------------------------
// Custom React Flow node with category-colored header, icon, label,
// connection handles, and configuration status badge.
// ---------------------------------------------------------------------------

import React, { memo } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import type { PipelineNodeData } from '../types.js';

/** SVG icons for pipeline nodes. */
function NodeIcon({ name }: { name: string }): React.JSX.Element {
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

function PipelineNodeComponent({ data, selected }: NodeProps): React.JSX.Element {
  const { t } = useTranslation();
  const nodeData = data as unknown as PipelineNodeData;
  const { category, label, icon, isConfigured } = nodeData;

  return (
    <div
      className={`sv-pipeline-node ${categoryClass(category)}${selected ? ' sv-pipeline-node--selected' : ''}`}
      role="button"
      tabIndex={0}
      aria-label={`${t(label)} — ${category}`}
    >
      {/* Input handle (not on source nodes) */}
      {category !== 'source' && (
        <Handle type="target" position={Position.Left} className="sv-pipeline-node__handle" />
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
      </div>

      {/* Category label */}
      <div className="sv-pipeline-node__category">{t(`pipeline.category.${category}`)}</div>

      {/* Config value preview */}
      {isConfigured && getPrimaryConfigValue(nodeData) && (
        <div className="sv-pipeline-node__config-preview" title={getPrimaryConfigValue(nodeData)}>
          {getPrimaryConfigValue(nodeData)}
        </div>
      )}

      {/* Output handle (not on destination nodes) */}
      {category !== 'destination' && (
        <Handle type="source" position={Position.Right} className="sv-pipeline-node__handle" />
      )}
    </div>
  );
}

export const PipelineNode = memo(PipelineNodeComponent);
