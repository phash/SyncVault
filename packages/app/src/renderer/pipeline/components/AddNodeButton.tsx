// ---------------------------------------------------------------------------
// SyncVault — Add Node Button
// ---------------------------------------------------------------------------
// Rendered as a React Flow node at the end of the pipeline chain.
// Shows a dashed-border "+" circle that opens the suggestion popup.
// ---------------------------------------------------------------------------

import React, { memo } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { NodeProps } from '@xyflow/react';
import { useTranslation } from 'react-i18next';

function AddNodeButtonComponent(_props: NodeProps): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="sv-add-node-btn" role="button" tabIndex={0} aria-label={t('pipeline.addNode')}>
      <Handle type="target" position={Position.Left} className="sv-pipeline-node__handle" />
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <line
          x1="12"
          y1="6"
          x2="12"
          y2="18"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <line
          x1="6"
          y1="12"
          x2="18"
          y2="12"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
}

export const AddNodeButton = memo(AddNodeButtonComponent);
