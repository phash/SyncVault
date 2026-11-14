// ---------------------------------------------------------------------------
// SyncVault — NodeConfigFields (reusable field renderer)
// ---------------------------------------------------------------------------
// Renders dynamic config fields for a pipeline node based on the node
// registry definition. Extracted from NodeConfigPanel so it can be reused
// in inline / compact contexts (e.g. SuggestionPopup quick-config).
// ---------------------------------------------------------------------------

import React, { useCallback, useContext, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ConfigField } from '../types.js';
import { getNodeDefinition } from '../node-registry.js';
import { FolderAccessNotice } from '../../components/FolderAccessNotice.js';
import { PickedFoldersContext } from '../picked-folders.js';

/** Safely convert an unknown config value to string for form fields. */
function configToStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : typeof val === 'number' ? String(val) : fallback;
}

/** id of the persistent hint element for a field, if it declares one. */
function hintId(nodeId: string, field: ConfigField): string | undefined {
  return field.hintKey ? `cfg-${nodeId}-${field.key}-hint` : undefined;
}

/**
 * A folder field with its access notice (review 2026-11-12 #76). Before, a
 * folder outside the allowlist was saved without a word and every run failed
 * on it. The notice asks the service (never decides itself) and offers the
 * grant; a folder picked in the dialog is granted on the spot — the pick is
 * the consent — while a typed one keeps the button.
 */
function PathField({
  field,
  nodeId,
  value,
  onChange,
  t,
  errorCls,
  describedBy,
  purpose,
}: {
  field: ConfigField;
  nodeId: string;
  value: string;
  onChange: (key: string, value: unknown) => void;
  t: (key: string) => string;
  errorCls: string;
  describedBy: string | undefined;
  purpose: 'source' | 'destination';
}): React.JSX.Element {
  // Review 2026-11-12 (3) #13: in the editor the pick outlives the field.
  const editorPicks = useContext(PickedFoldersContext);
  const [picked, setPicked] = useState<string | null>(null);
  const isPicked = editorPicks !== null ? editorPicks.picked.has(value) : picked === value;
  return (
    <>
      <div className="sv-node-config-panel__path-row">
        <input
          id={`cfg-${nodeId}-${field.key}`}
          className={`sv-node-config-panel__input${errorCls}`}
          type="text"
          value={value}
          placeholder={field.placeholder}
          onChange={(e) => onChange(field.key, e.target.value)}
          aria-describedby={describedBy}
        />
        <button
          type="button"
          className="sv-btn sv-btn--ghost sv-node-config-panel__browse"
          aria-label={t('pipeline.config.browse')}
          onClick={() => {
            window.syncvault?.dialog
              ?.openDirectory?.()
              ?.then((dir) => {
                if (dir === null) return;
                setPicked(dir);
                editorPicks?.onPicked(dir);
                onChange(field.key, dir);
              })
              ?.catch((err: unknown) => {
                console.error('[NodeConfigFields] openDirectory failed:', err);
              });
          }}
        >
          …
        </button>
      </div>
      <FolderAccessNotice
        path={value}
        autoGrant={value !== '' && isPicked}
        purpose={purpose}
        // A source folder is only read; every other folder field is written.
        needsWrite={purpose !== 'source'}
      />
    </>
  );
}

/** Renders the input control for a single config field. */
function renderFieldInput(
  field: ConfigField,
  nodeId: string,
  config: Record<string, unknown>,
  onChange: (key: string, value: unknown) => void,
  t: (key: string) => string,
  hasError: boolean,
  purpose: 'source' | 'destination',
): React.ReactNode {
  const errorCls = hasError ? ' sv-node-config-panel__input--error' : '';
  const describedBy = hintId(nodeId, field);
  if (field.type === 'checkbox') {
    return (
      <label className="sv-node-config-panel__checkbox">
        <input
          id={`cfg-${nodeId}-${field.key}`}
          type="checkbox"
          checked={Boolean(config[field.key] ?? field.defaultValue ?? false)}
          onChange={(e) => onChange(field.key, e.target.checked)}
          aria-describedby={describedBy}
        />
        <span>{t(field.labelKey)}</span>
      </label>
    );
  }
  if (field.type === 'select') {
    const currentValue = configToStr(config[field.key] ?? field.defaultValue);
    const isKnownOption = field.options?.some((opt) => opt.value === currentValue) ?? false;
    // A stored value that fell out of `options` (a removed choice, e.g.
    // pack-action's '7z') would otherwise leave the <select> showing
    // nothing selected — inviting a "fix" that silently overwrites it. If
    // the field declares a matching `legacyOptions` entry, render the
    // actual stored value as a disabled option instead.
    const legacyOption =
      !isKnownOption && currentValue !== ''
        ? field.legacyOptions?.find((opt) => opt.value === currentValue)
        : undefined;
    return (
      <select
        id={`cfg-${nodeId}-${field.key}`}
        className={`sv-node-config-panel__input${errorCls}`}
        value={currentValue}
        onChange={(e) => onChange(field.key, e.target.value)}
        aria-describedby={describedBy}
      >
        {legacyOption && (
          <option value={legacyOption.value} disabled>
            {t(legacyOption.labelKey)} {t('pipeline.config.legacyOptionSuffix')}
          </option>
        )}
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
      <PathField
        field={field}
        nodeId={nodeId}
        value={configToStr(config[field.key] ?? field.defaultValue)}
        onChange={onChange}
        t={t}
        errorCls={errorCls}
        describedBy={describedBy}
        purpose={purpose}
      />
    );
  }
  return (
    <input
      id={`cfg-${nodeId}-${field.key}`}
      className={`sv-node-config-panel__input${errorCls}`}
      type={field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text'}
      value={configToStr(config[field.key] ?? field.defaultValue)}
      min={field.type === 'number' ? field.min : undefined}
      max={field.type === 'number' ? field.max : undefined}
      step={field.type === 'number' && field.integer === true ? 1 : undefined}
      placeholder={field.placeholder}
      aria-describedby={describedBy}
      onChange={(e) =>
        onChange(
          field.key,
          // A cleared number stays '' while the user types (undefined would
          // snap the field back to its default); the compiler treats '' as
          // "not set" (review 2026-11-12 #34).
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

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface NodeConfigFieldsProps {
  nodeId: string;
  nodeType: string;
  config: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
  onSave: (config: Record<string, unknown>) => void;
  onCancel: () => void;
  /** When true, action buttons (Cancel / Apply) are hidden. */
  hideButtons?: boolean;
  /** When true, use the compact CSS class variant. */
  compact?: boolean;
  /**
   * Field keys not to offer for this graph, e.g. the per-step retry fields
   * while the editor would save the graph through the Job API, which has no
   * retry and would silently drop the values.
   */
  hiddenFieldKeys?: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function NodeConfigFields({
  nodeId,
  nodeType,
  config,
  onChange,
  onSave,
  onCancel,
  hideButtons,
  compact,
  hiddenFieldKeys,
}: NodeConfigFieldsProps): React.JSX.Element {
  const { t } = useTranslation();
  const definition = getNodeDefinition(nodeType);
  const fields = useMemo<ConfigField[]>(
    () => (definition?.configFields ?? []).filter((f) => !hiddenFieldKeys?.has(f.key)),
    [definition, hiddenFieldKeys],
  );

  const purpose = definition?.category === 'source' ? 'source' : 'destination';

  /** Set of field keys that failed validation on last save attempt. */
  const [validationErrors, setValidationErrors] = useState<Set<string>>(new Set());

  const requiredFields = useMemo(() => fields.filter((f) => f.required), [fields]);

  const handleChange = useCallback(
    (key: string, value: unknown) => {
      onChange(key, value);
      setValidationErrors((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    },
    [onChange],
  );

  const handleSave = useCallback(() => {
    // Inline validation — check required fields
    const errors = new Set<string>();
    for (const f of requiredFields) {
      const val = config[f.key];
      if (val === undefined || val === null || val === '') {
        errors.add(f.key);
      }
    }
    if (errors.size > 0) {
      setValidationErrors(errors);
      return;
    }
    setValidationErrors(new Set());
    onSave(config);
  }, [config, requiredFields, onSave]);

  const rootCls = compact ? 'sv-node-config-fields--compact' : 'sv-node-config-fields';

  /** Renders a single field row (label + input + error). */
  const renderField = (field: ConfigField): React.ReactNode => {
    const hasError = validationErrors.has(field.key);
    return (
      <div key={field.key} className="sv-node-config-panel__field">
        {field.type !== 'checkbox' && (
          <label className="sv-node-config-panel__label" htmlFor={`cfg-${nodeId}-${field.key}`}>
            {t(field.labelKey)}
            {field.required && <span className="sv-node-config-panel__required"> *</span>}
          </label>
        )}
        {renderFieldInput(field, nodeId, config, handleChange, t, hasError, purpose)}
        {field.hintKey && (
          <span id={hintId(nodeId, field)} className="sv-help-text">
            {t(field.hintKey)}
          </span>
        )}
        {hasError && (
          <span className="sv-node-config-panel__error" role="alert">
            {t('pipeline.config.required')}
          </span>
        )}
      </div>
    );
  };

  /** Check if a dependsOn condition is met. */
  const isDependencyMet = (field: ConfigField): boolean => {
    if (!field.dependsOn) return true;
    const { key, value } = field.dependsOn;
    // An untouched field counts with the default it shows.
    const current = config[key] ?? fields.find((f) => f.key === key)?.defaultValue;
    return current === value;
  };

  const primaryFields = fields.filter((f) => f.section !== 'advanced').filter(isDependencyMet);

  const advancedFields = fields.filter((f) => f.section === 'advanced').filter(isDependencyMet);

  return (
    <div className={rootCls}>
      {/* Fields */}
      <div className="sv-node-config-panel__fields">
        {fields.length === 0 && (
          <p className="sv-node-config-panel__empty">{t('pipeline.noConfig')}</p>
        )}

        {/* Primary fields */}
        {primaryFields.map(renderField)}

        {/* Advanced (collapsible) section */}
        {advancedFields.length > 0 && (
          <details className="sv-node-config-panel__advanced">
            <summary className="sv-node-config-panel__advanced-summary">
              {t('pipeline.advanced')}
            </summary>
            <div className="sv-node-config-panel__advanced-body">
              {advancedFields.map(renderField)}
            </div>
          </details>
        )}
      </div>

      {/* Actions */}
      {!hideButtons && (
        <div className="sv-node-config-panel__actions">
          <button type="button" className="sv-btn sv-btn--ghost" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button type="button" className="sv-btn sv-btn--primary" onClick={handleSave}>
            {t('pipeline.apply')}
          </button>
        </div>
      )}
    </div>
  );
}
