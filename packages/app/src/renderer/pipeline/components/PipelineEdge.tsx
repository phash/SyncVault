// ---------------------------------------------------------------------------
// SyncVault — Pipeline Edge Component
// ---------------------------------------------------------------------------
// Custom React Flow edge with animated gradient stroke and condition labels.
// ---------------------------------------------------------------------------

import React from 'react';
import { BaseEdge, getSmoothStepPath } from '@xyflow/react';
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
    condition === 'on-success'
      ? '#22c55e'
      : condition === 'on-failure'
        ? '#ef4444'
        : 'var(--sv-edge-color, #4f46e5)';

  const gradientId = `edge-gradient-${id}`;

  return (
    <>
      <defs>
        <linearGradient id={gradientId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="var(--sv-accent)" stopOpacity="0.6" />
          <stop offset="100%" stopColor={strokeColor} stopOpacity="1" />
        </linearGradient>
      </defs>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: `url(#${gradientId})`,
          strokeWidth: selected ? 3 : 2,
          filter: selected ? 'drop-shadow(0 0 4px var(--sv-accent))' : undefined,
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
            aria-label={condition === 'on-success' ? 'On success' : 'On failure'}
          >
            {condition === 'on-success' ? '✓' : '✗'}
          </span>
        </foreignObject>
      )}
    </>
  );
}
