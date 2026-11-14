// ---------------------------------------------------------------------------
// SyncVault — Pipeline Toolbar
// ---------------------------------------------------------------------------
// Top bar with: job name input, save/run/cancel buttons, zoom controls.
// ---------------------------------------------------------------------------

import React from 'react';
import { useTranslation } from 'react-i18next';

export interface PipelineToolbarProps {
  name: string;
  onNameChange: (name: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onRun?: () => void;
  isSaving?: boolean;
  /** True while a "run now" request is in flight — the button is disabled so a double click can't start two runs. */
  isStartingRun?: boolean;
  isEditing?: boolean;
  hasErrors?: boolean;
  /** Whether there are unsaved changes: shows "Cancel" instead of "Close" and reveals the Save button. */
  isDirty?: boolean;
  /** Inline error message shown near the save button (i18n key). */
  saveError?: string | null;
  /** Whether the name input should be highlighted as invalid. */
  nameError?: boolean;
  /** Auto-layout callback. */
  onAutoLayout?: () => void;
  /** Undo callback. */
  onUndo?: () => void;
  /** Redo callback. */
  onRedo?: () => void;
  /** Whether undo is available. */
  canUndo?: boolean;
  /** Whether redo is available. */
  canRedo?: boolean;
}

export function PipelineToolbar({
  name,
  onNameChange,
  onSave,
  onCancel,
  onRun,
  isSaving = false,
  isStartingRun = false,
  isEditing = false,
  hasErrors = false,
  isDirty = false,
  saveError,
  nameError = false,
  onAutoLayout,
  onUndo,
  onRedo,
  canUndo = false,
  canRedo = false,
}: PipelineToolbarProps): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="sv-pipeline-toolbar" role="toolbar" aria-label={t('pipeline.toolbar')}>
      {/* Job name */}
      <div className="sv-pipeline-toolbar__name">
        <input
          type="text"
          className={`sv-pipeline-toolbar__name-input${nameError ? ' sv-pipeline-toolbar__name-input--error' : ''}`}
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t('pipeline.jobNamePlaceholder')}
          aria-label={t('pipeline.jobName')}
          aria-invalid={nameError}
          aria-describedby={nameError ? 'sv-toolbar-name-error' : undefined}
          data-testid="pipeline-name-input"
        />
        {nameError && (
          <span
            id="sv-toolbar-name-error"
            className="sv-pipeline-toolbar__field-error"
            role="alert"
          >
            {t('pipeline.errorNoName')}
          </span>
        )}
      </div>

      {/* Spacer */}
      <div className="sv-pipeline-toolbar__spacer" />

      {/* Layout & History */}
      {onAutoLayout && (
        <button
          type="button"
          className="sv-btn sv-btn--ghost"
          onClick={onAutoLayout}
          title={t('pipeline.autoLayout')}
        >
          &#8862; {t('pipeline.autoLayout')}
        </button>
      )}
      {onUndo && (
        <button
          type="button"
          className="sv-btn sv-btn--ghost"
          onClick={onUndo}
          disabled={!canUndo}
          title={t('pipeline.undo')}
          aria-label={t('pipeline.undo')}
        >
          &#8630;
        </button>
      )}
      {onRedo && (
        <button
          type="button"
          className="sv-btn sv-btn--ghost"
          onClick={onRedo}
          disabled={!canRedo}
          title={t('pipeline.redo')}
          aria-label={t('pipeline.redo')}
        >
          &#8631;
        </button>
      )}

      {/* Actions */}
      <div className="sv-pipeline-toolbar__actions">
        {/* Close when no changes; Cancel when dirty */}
        <button type="button" className="sv-btn sv-btn--ghost" onClick={onCancel}>
          {isDirty ? t('pipeline.cancel') : t('pipeline.close')}
        </button>

        {/* Review 2026-11-12 #40: Run starts the STORED version, so it waits
            for a save. The reason is visible text, not only a tooltip: a
            disabled button's tooltip is not reachable by keyboard. */}
        {isEditing && onRun && isDirty && (
          <span
            id="pipeline-run-hint"
            className="sv-pipeline-toolbar__hint"
            data-testid="pipeline-run-hint"
          >
            {t('pipeline.runNeedsSave')}
          </span>
        )}
        {isEditing && onRun && (
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={onRun}
            disabled={hasErrors || isStartingRun || isDirty}
            aria-busy={isStartingRun}
            aria-describedby={isDirty ? 'pipeline-run-hint' : undefined}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              fill="none"
              aria-hidden="true"
              style={{ marginRight: 6 }}
            >
              <path d="M3 2l9 5-9 5V2z" fill="currentColor" />
            </svg>
            {t('pipeline.run')}
          </button>
        )}

        {/* Save only visible when there are unsaved changes */}
        {isDirty && (
          <div className="sv-pipeline-toolbar__save-wrap">
            {saveError && (
              <span className="sv-pipeline-toolbar__save-error" role="alert">
                {t(saveError)}
              </span>
            )}
            <button
              type="button"
              className="sv-btn sv-btn--primary"
              data-testid="pipeline-save"
              onClick={onSave}
              disabled={isSaving}
            >
              {isSaving ? <span className="sv-spinner" aria-hidden="true" /> : null}
              {t('pipeline.save')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
