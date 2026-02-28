// ---------------------------------------------------------------------------
// SyncVault — Pipeline Edge Component
// ---------------------------------------------------------------------------
// Custom React Flow edge with animated gradient stroke.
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
}: EdgeProps): React.JSX.Element {
  const [edgePath] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 16,
  });

  return (
    <>
      <defs>
        <linearGradient id={`edge-gradient-${id}`} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="var(--sv-accent)" stopOpacity="0.6" />
          <stop offset="100%" stopColor="var(--sv-edge-color, #4f46e5)" stopOpacity="1" />
        </linearGradient>
      </defs>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: `url(#edge-gradient-${id})`,
          strokeWidth: selected ? 3 : 2,
          filter: selected ? 'drop-shadow(0 0 4px var(--sv-accent))' : undefined,
        }}
      />
      {/* Animated flow dot */}
      <circle r="3" fill="var(--sv-accent)">
        <animateMotion dur="2s" repeatCount="indefinite" path={edgePath} />
      </circle>
    </>
  );
}
