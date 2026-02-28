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
  isEditing?: boolean;
  hasErrors?: boolean;
}

export interface PipelineToolbarProps {
  name: string;
  onNameChange: (name: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onRun?: () => void;
  isSaving?: boolean;
  isEditing?: boolean;
  hasErrors?: boolean;
  /** Whether there are unsaved changes: shows "Cancel" instead of "Close" and reveals the Save button. */
  isDirty?: boolean;
}

export function PipelineToolbar({
  name,
  onNameChange,
  onSave,
  onCancel,
  onRun,
  isSaving = false,
  isEditing = false,
  hasErrors = false,
  isDirty = false,
}: PipelineToolbarProps): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="sv-pipeline-toolbar" role="toolbar" aria-label={t('pipeline.toolbar')}>
      {/* Job name */}
      <div className="sv-pipeline-toolbar__name">
        <input
          type="text"
          className="sv-pipeline-toolbar__name-input"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t('pipeline.jobNamePlaceholder')}
          aria-label={t('pipeline.jobName')}
        />
      </div>

      {/* Spacer */}
      <div className="sv-pipeline-toolbar__spacer" />

      {/* Actions */}
      <div className="sv-pipeline-toolbar__actions">
        {/* Close when no changes; Cancel when dirty */}
        <button type="button" className="sv-btn sv-btn--ghost" onClick={onCancel}>
          {isDirty ? t('pipeline.cancel') : t('pipeline.close')}
        </button>

        {isEditing && onRun && (
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={onRun}
            disabled={hasErrors}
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
          <button
            type="button"
            className="sv-btn sv-btn--primary"
            onClick={onSave}
            disabled={isSaving || hasErrors}
          >
            {isSaving ? <span className="sv-spinner" aria-hidden="true" /> : null}
            {t('pipeline.save')}
          </button>
        )}
      </div>
    </div>
  );
}
