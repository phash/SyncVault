// ---------------------------------------------------------------------------
// SyncVault — Node Config Panel
// ---------------------------------------------------------------------------
// Slide-in side panel for configuring a selected pipeline node.
// Dynamic form fields are delegated to NodeConfigFields.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PipelineNodeData } from '../types.js';
import { getNodeDefinition } from '../node-registry.js';
import { NodeConfigFields } from './NodeConfigFields.js';

export interface NodeConfigPanelProps {
  nodeId: string;
  data: PipelineNodeData;
  onUpdate: (nodeId: string, config: Record<string, unknown>) => void;
  onClose: () => void;
  /** Called when the user explicitly cancels without saving (e.g. to discard a pending new node). */
  onCancel?: () => void;
}

export function NodeConfigPanel({
  nodeId,
  data,
  onUpdate,
  onClose,
  onCancel,
}: NodeConfigPanelProps): React.JSX.Element {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement>(null);
  const [localConfig, setLocalConfig] = useState<Record<string, unknown>>({ ...data.config });
  const definition = getNodeDefinition(data.nodeType);

  const handleCancel = useCallback(() => {
    if (onCancel) {
      onCancel();
    } else {
      onClose();
    }
  }, [onCancel, onClose]);

  // Focus trap — focus first input on mount
  useEffect(() => {
    const firstInput = panelRef.current?.querySelector<HTMLElement>('input, select');
    firstInput?.focus();
  }, [nodeId]);

  // Close on Escape → treat as cancel
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') handleCancel();
    };
    document.addEventListener('keydown', handleKeyDown);
    return (): void => document.removeEventListener('keydown', handleKeyDown);
  }, [handleCancel]);

  const handleChange = useCallback((key: string, value: unknown) => {
    setLocalConfig((prev) => ({ ...prev, [key]: value }));
  }, []);

  const handleSave = useCallback(
    (config: Record<string, unknown>) => {
      onUpdate(nodeId, config);
      onClose();
    },
    [nodeId, onUpdate, onClose],
  );

  return (
    <div className="sv-node-config-panel" ref={panelRef} role="dialog" aria-label={t(data.label)}>
      <div className="sv-node-config-panel__content">
        {/* Header */}
        <div className="sv-node-config-panel__header">
          <h3 className="sv-node-config-panel__title">{t(data.label)}</h3>
          <button
            type="button"
            className="sv-node-config-panel__close"
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        {/* Description */}
        {definition?.descriptionKey && (
          <p className="sv-node-config-panel__desc">{t(definition.descriptionKey)}</p>
        )}

        {/* Fields + Actions — delegated to NodeConfigFields */}
        <NodeConfigFields
          nodeId={nodeId}
          nodeType={data.nodeType}
          config={localConfig}
          onChange={handleChange}
          onSave={handleSave}
          onCancel={handleCancel}
        />
      </div>
    </div>
  );
}
