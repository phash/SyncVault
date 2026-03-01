// ---------------------------------------------------------------------------
// SyncVault — Validation Error Panel
// ---------------------------------------------------------------------------
// Lists pipeline validation errors below the toolbar.
// Clicking an error with a nodeId focuses that node in the canvas.
// ---------------------------------------------------------------------------

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { PipelineError } from '../types.js';

export interface ValidationErrorPanelProps {
  errors: PipelineError[];
  onNodeFocus: (nodeId: string) => void;
}

export function ValidationErrorPanel({
  errors,
  onNodeFocus,
}: ValidationErrorPanelProps): React.JSX.Element | null {
  const { t } = useTranslation();

  if (errors.length === 0) return null;

  return (
    <div
      className="sv-validation-error-panel"
      role="alert"
      aria-live="polite"
      data-testid="validation-error-panel"
    >
      <span className="sv-validation-error-panel__icon" aria-hidden="true">
        ⚠
      </span>
      <ul
        className="sv-validation-error-panel__list"
        aria-label={t('pipeline.validation.panelLabel', 'Pipeline errors')}
      >
        {errors.map((err, idx) => (
          <li key={`${err.type}-${err.nodeId ?? idx}`} className="sv-validation-error-panel__item">
            {err.nodeId ? (
              <button
                type="button"
                className="sv-validation-error-panel__link"
                onClick={() => onNodeFocus(err.nodeId!)}
                aria-label={`${t(err.messageKey)} — ${t('pipeline.validation.focusNode', 'Focus node')}`}
              >
                {t(err.messageKey)}
              </button>
            ) : (
              <span>{t(err.messageKey)}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
