// ---------------------------------------------------------------------------
// SyncVault — Node Config Panel
// ---------------------------------------------------------------------------
// Slide-in side panel for configuring a selected pipeline node.
// Dynamic form fields are driven by the node registry.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PipelineNodeData, ConfigField } from '../types.js';
import { getNodeDefinition } from '../node-registry.js';

/** Safely convert an unknown config value to string for form fields. */
function configToStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : typeof val === 'number' ? String(val) : fallback;
}

/** Renders the input control for a single config field. */
function renderFieldInput(
  field: ConfigField,
  nodeId: string,
  localConfig: Record<string, unknown>,
  onChange: (key: string, value: unknown) => void,
  t: (key: string) => string,
  hasError = false,
): React.ReactNode {
  const errorCls = hasError ? ' sv-node-config-panel__input--error' : '';
  if (field.type === 'checkbox') {
    return (
      <label className="sv-node-config-panel__checkbox">
        <input
          id={`cfg-${nodeId}-${field.key}`}
          type="checkbox"
          checked={Boolean(localConfig[field.key] ?? field.defaultValue ?? false)}
          onChange={(e) => onChange(field.key, e.target.checked)}
        />
        <span>{t(field.labelKey)}</span>
      </label>
    );
  }
  if (field.type === 'select') {
    return (
      <select
        id={`cfg-${nodeId}-${field.key}`}
        className={`sv-node-config-panel__input${errorCls}`}
        value={configToStr(localConfig[field.key] ?? field.defaultValue)}
        onChange={(e) => onChange(field.key, e.target.value)}
      >
        {field.options?.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {t(opt.labelKey)}
          </option>
        ))}
      </select>
    );
  }
  if (field.type === 'path') {
    return (
      <div className="sv-node-config-panel__path-row">
        <input
          id={`cfg-${nodeId}-${field.key}`}
          className={`sv-node-config-panel__input${errorCls}`}
          type="text"
          value={configToStr(localConfig[field.key] ?? field.defaultValue)}
          placeholder={field.placeholder}
          onChange={(e) => onChange(field.key, e.target.value)}
        />
        <button
          type="button"
          className="sv-btn sv-btn--ghost sv-node-config-panel__browse"
          aria-label={t('pipeline.config.browse')}
          onClick={() => {
            window.syncvault.dialog
              .openDirectory()
              .then((dir) => {
                if (dir !== null) onChange(field.key, dir);
              })
              .catch((err: unknown) => {
                console.error('[NodeConfigPanel] openDirectory failed:', err);
              });
          }}
        >
          …
        </button>
      </div>
    );
  }
  return (
    <input
      id={`cfg-${nodeId}-${field.key}`}
      className={`sv-node-config-panel__input${errorCls}`}
      type={field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text'}
      value={configToStr(localConfig[field.key] ?? field.defaultValue)}
      placeholder={field.placeholder}
      onChange={(e) =>
        onChange(
          field.key,
          field.type === 'number'
            ? e.target.value === ''
              ? ''
              : Number(e.target.value)
            : e.target.value,
        )
      }
    />
  );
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
  const fields = useMemo<ConfigField[]>(() => definition?.configFields ?? [], [definition]);

  /** Set of field keys that failed validation on last save attempt. */
  const [validationErrors, setValidationErrors] = useState<Set<string>>(new Set());

  const requiredFields = useMemo(() => fields.filter((f) => f.required), [fields]);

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
    setValidationErrors((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const handleSave = useCallback(() => {
    // Inline validation — check required fields
    const errors = new Set<string>();
    for (const f of requiredFields) {
      const val = localConfig[f.key];
      if (val === undefined || val === null || val === '') {
        errors.add(f.key);
      }
    }
    if (errors.size > 0) {
      setValidationErrors(errors);
      return;
    }
    setValidationErrors(new Set());
    onUpdate(nodeId, localConfig);
    onClose();
  }, [nodeId, localConfig, requiredFields, onUpdate, onClose]);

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

        {/* Fields */}
        <div className="sv-node-config-panel__fields">
          {fields.length === 0 && (
            <p className="sv-node-config-panel__empty">{t('pipeline.noConfig')}</p>
          )}

          {/* Primary fields */}
          {fields
            .filter((f) => f.section !== 'advanced')
            .filter((field) => {
              if (!field.dependsOn) return true;
              return localConfig[field.dependsOn.key] === field.dependsOn.value;
            })
            .map((field) => {
              const hasError = validationErrors.has(field.key);
              return (
                <div key={field.key} className="sv-node-config-panel__field">
                  {field.type !== 'checkbox' && (
                    <label
                      className="sv-node-config-panel__label"
                      htmlFor={`cfg-${nodeId}-${field.key}`}
                    >
                      {t(field.labelKey)}
                      {field.required && <span className="sv-node-config-panel__required"> *</span>}
                    </label>
                  )}
                  {renderFieldInput(field, nodeId, localConfig, handleChange, t, hasError)}
                  {hasError && (
                    <span className="sv-node-config-panel__error" role="alert">
                      {t('pipeline.config.required')}
                    </span>
                  )}
                </div>
              );
            })}

          {/* Advanced (collapsible) section */}
          {fields.some((f) => f.section === 'advanced') && (
            <details className="sv-node-config-panel__advanced">
              <summary className="sv-node-config-panel__advanced-summary">
                {t('pipeline.advanced')}
              </summary>
              <div className="sv-node-config-panel__advanced-body">
                {fields
                  .filter((f) => f.section === 'advanced')
                  .filter((field) => {
                    if (!field.dependsOn) return true;
                    return localConfig[field.dependsOn.key] === field.dependsOn.value;
                  })
                  .map((field) => {
                    const hasError = validationErrors.has(field.key);
                    return (
                      <div key={field.key} className="sv-node-config-panel__field">
                        {field.type !== 'checkbox' && (
                          <label
                            className="sv-node-config-panel__label"
                            htmlFor={`cfg-${nodeId}-${field.key}`}
                          >
                            {t(field.labelKey)}
                            {field.required && (
                              <span className="sv-node-config-panel__required"> *</span>
                            )}
                          </label>
                        )}
                        {renderFieldInput(field, nodeId, localConfig, handleChange, t, hasError)}
                        {hasError && (
                          <span className="sv-node-config-panel__error" role="alert">
                            {t('pipeline.config.required')}
                          </span>
                        )}
                      </div>
                    );
                  })}
              </div>
            </details>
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
