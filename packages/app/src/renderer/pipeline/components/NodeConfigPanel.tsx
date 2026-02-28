// ---------------------------------------------------------------------------
// SyncVault — Node Config Panel
// ---------------------------------------------------------------------------
// Slide-in side panel for configuring a selected pipeline node.
// Dynamic form fields are driven by the node registry.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PipelineNodeData, ConfigField } from '../types.js';
import { getNodeDefinition } from '../node-registry.js';

/** Safely convert an unknown config value to string for form fields. */
function configToStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : typeof val === 'number' ? String(val) : fallback;
}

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
  const fields: ConfigField[] = definition?.configFields ?? [];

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
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [handleCancel]);

  const handleChange = useCallback((key: string, value: unknown) => {
    setLocalConfig((prev) => ({ ...prev, [key]: value }));
  }, []);

  const handleSave = useCallback(() => {
    onUpdate(nodeId, localConfig);
    onClose();
  }, [nodeId, localConfig, onUpdate, onClose]);

  return (
    <div className="sv-node-config-panel" ref={panelRef} role="dialog" aria-label={t(data.label)}>
      {/* Backdrop */}
      <div className="sv-node-config-panel__backdrop" onClick={handleCancel} aria-hidden="true" />

      {/* Panel */}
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

        {/* Fields */}
        <div className="sv-node-config-panel__fields">
          {fields
            .filter((field) => {
              if (!field.dependsOn) return true;
              return localConfig[field.dependsOn.key] === field.dependsOn.value;
            })
            .map((field) => (
              <div key={field.key} className="sv-node-config-panel__field">
                <label
                  className="sv-node-config-panel__label"
                  htmlFor={`cfg-${nodeId}-${field.key}`}
                >
                  {t(field.labelKey)}
                  {field.required && <span className="sv-node-config-panel__required"> *</span>}
                </label>

                {field.type === 'checkbox' ? (
                  <label className="sv-node-config-panel__checkbox">
                    <input
                      id={`cfg-${nodeId}-${field.key}`}
                      type="checkbox"
                      checked={Boolean(localConfig[field.key] ?? field.defaultValue ?? false)}
                      onChange={(e) => handleChange(field.key, e.target.checked)}
                    />
                    <span>{t(field.labelKey)}</span>
                  </label>
                ) : field.type === 'select' ? (
                  <select
                    id={`cfg-${nodeId}-${field.key}`}
                    className="sv-node-config-panel__input"
                    value={configToStr(localConfig[field.key] ?? field.defaultValue)}
                    onChange={(e) => handleChange(field.key, e.target.value)}
                  >
                    {field.options?.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {t(opt.labelKey)}
                      </option>
                    ))}
                  </select>
                ) : field.type === 'path' ? (
                  <div className="sv-node-config-panel__path-row">
                    <input
                      id={`cfg-${nodeId}-${field.key}`}
                      className="sv-node-config-panel__input"
                      type="text"
                      value={configToStr(localConfig[field.key] ?? field.defaultValue)}
                      placeholder={field.placeholder}
                      onChange={(e) => handleChange(field.key, e.target.value)}
                    />
                    <button
                      type="button"
                      className="sv-btn sv-btn--ghost sv-node-config-panel__browse"
                      aria-label={t('pipeline.config.browse')}
                      onClick={() => {
                        window.syncvault.dialog
                          .openDirectory()
                          .then((dir) => {
                            if (dir !== null) handleChange(field.key, dir);
                          })
                          .catch((err: unknown) => {
                            console.error('[NodeConfigPanel] openDirectory failed:', err);
                          });
                      }}
                    >
                      …
                    </button>
                  </div>
                ) : (
                  <input
                    id={`cfg-${nodeId}-${field.key}`}
                    className="sv-node-config-panel__input"
                    type={
                      field.type === 'number'
                        ? 'number'
                        : field.type === 'password'
                          ? 'password'
                          : 'text'
                    }
                    value={configToStr(localConfig[field.key] ?? field.defaultValue)}
                    placeholder={field.placeholder}
                    onChange={(e) =>
                      handleChange(
                        field.key,
                        field.type === 'number'
                          ? e.target.value === ''
                            ? ''
                            : Number(e.target.value)
                          : e.target.value,
                      )
                    }
                  />
                )}
              </div>
            ))}

          {fields.length === 0 && (
            <p className="sv-node-config-panel__empty">{t('pipeline.noConfig')}</p>
          )}
        </div>

        {/* Actions */}
        <div className="sv-node-config-panel__actions">
          <button type="button" className="sv-btn sv-btn--ghost" onClick={handleCancel}>
            {t('common.cancel')}
          </button>
          <button type="button" className="sv-btn sv-btn--primary" onClick={handleSave}>
            {t('pipeline.apply')}
          </button>
        </div>
      </div>
    </div>
  );
}
