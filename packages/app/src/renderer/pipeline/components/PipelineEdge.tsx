// ---------------------------------------------------------------------------
// SyncVault — Pipeline Edge Component
// ---------------------------------------------------------------------------
// Custom React Flow edge with animated gradient stroke and condition labels.
// Includes a hover delete button via EdgeLabelRenderer.
// ---------------------------------------------------------------------------

import React, { useState } from 'react';
import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, useReactFlow } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import type { EdgeProps } from '@xyflow/react';

export function PipelineEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  selected,
  data,
}: EdgeProps): React.JSX.Element {
  const { t } = useTranslation();
  const { deleteElements } = useReactFlow();
  const [hovered, setHovered] = useState(false);

  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 16,
  });

  const condition = data?.['condition'] as string | undefined;

  // Color-code edges by condition
  const strokeColor =
    condition === 'on-success' ? '#22c55e' : condition === 'on-failure' ? '#ef4444' : '#6d28d9';

  const handleDelete = (e: React.MouseEvent): void => {
    e.stopPropagation();
    void deleteElements({ edges: [{ id }] });
  };

  return (
    <>
      {/* Wider invisible hit area for hover detection */}
      <path
        d={edgePath}
        fill="none"
        stroke="transparent"
        strokeWidth={20}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        data-testid={`edge-hit-${id}`}
      />
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: strokeColor,
          strokeWidth: selected ? 3 : 2,
          opacity: selected ? 1 : 0.75,
          filter: selected ? `drop-shadow(0 0 4px ${strokeColor})` : undefined,
        }}
      />
      {/* Animated flow dot */}
      <circle r="3" fill="var(--sv-accent)">
        <animateMotion dur="2s" repeatCount="indefinite" path={edgePath} />
      </circle>
      {/* Condition label */}
      {condition && condition !== 'always' && (
        <foreignObject
          x={labelX - 32}
          y={labelY - 10}
          width={64}
          height={20}
          style={{ overflow: 'visible' }}
        >
          <span
            className={`sv-pipeline-edge__label sv-pipeline-edge__label--${condition}`}
            aria-label={
              condition === 'on-success'
                ? t('pipeline.edge.onSuccess')
                : t('pipeline.edge.onFailure')
            }
          >
            {condition === 'on-success' ? '✓' : '✗'}
          </span>
        </foreignObject>
      )}
      {/* Delete button — shown on hover */}
      <EdgeLabelRenderer>
        <button
          type="button"
          className={`sv-pipeline-edge__delete-btn${hovered || selected ? ' sv-pipeline-edge__delete-btn--visible' : ''}`}
          style={{
            position: 'absolute',
            transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
            pointerEvents: 'all',
          }}
          aria-label={t('pipeline.edge.delete')}
          data-testid={`edge-delete-${id}`}
          onClick={handleDelete}
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
        >
          ×
        </button>
      </EdgeLabelRenderer>
    </>
  );
}
