// ---------------------------------------------------------------------------
// SyncVault — ConfirmDialog (styled replacement for window.confirm/alert)
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useRef } from 'react';
import { useDialogFocus } from './ui/useDialogFocus.js';

export interface ConfirmDialogProps {
  /** Dialog title */
  title: string;
  /** Dialog message / description */
  message: string;
  /** Label for the confirm button */
  confirmLabel: string;
  /** Label for the cancel button (omit for alert-style single-button dialog) */
  cancelLabel?: string;
  /** Visual variant — "danger" makes confirm button red */
  variant?: 'default' | 'danger';
  /** Called when user confirms */
  onConfirm: () => void;
  /** Called when user cancels or presses Escape */
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  variant = 'default',
  onConfirm,
  onCancel,
}: ConfirmDialogProps): React.JSX.Element {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // APP-23: focus trap, Escape, and focus return — shared with `Modal`.
  // Must register BEFORE the initial-focus effect below so the element that
  // had focus before the dialog opened is the one remembered.
  useDialogFocus(dialogRef, { active: true, onEscape: onCancel });

  // K4 (audit v0.4.2): for destructive prompts (variant='danger') focus the
  // Cancel button on mount instead of Confirm. This follows WCAG 3.3.4
  // (Error Prevention for Legal/Financial/Data): an Enter-press without
  // reading must not delete data. Non-danger prompts keep the old
  // "Confirm focused" default so Enter still acts as "OK" for info
  // dialogs (single-button alerts also work unchanged).
  useEffect(() => {
    if (variant === 'danger' && cancelRef.current) {
      cancelRef.current.focus();
    } else {
      confirmRef.current?.focus();
    }
  }, [variant]);

  const handleBackdropClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target === e.currentTarget) onCancel();
    },
    [onCancel],
  );

  const confirmBtnClass = variant === 'danger' ? 'sv-btn sv-btn--danger' : 'sv-btn sv-btn--primary';

  return (
    <div className="sv-modal-backdrop" role="presentation" onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="sv-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="sv-confirm-title"
        aria-describedby="sv-confirm-message"
      >
        <div className="sv-confirm-dialog__icon" aria-hidden="true">
          {variant === 'danger' ? (
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 3L21 20H3L12 3z"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
              <line
                x1="12"
                y1="10"
                x2="12"
                y2="14"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <circle cx="12" cy="17" r="0.75" fill="currentColor" />
            </svg>
          ) : (
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.5" />
              <line
                x1="12"
                y1="8"
                x2="12"
                y2="13"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <circle cx="12" cy="16" r="0.75" fill="currentColor" />
            </svg>
          )}
        </div>
        <h3 id="sv-confirm-title" className="sv-confirm-dialog__title">
          {title}
        </h3>
        <p id="sv-confirm-message" className="sv-confirm-dialog__message">
          {message}
        </p>
        <div className="sv-confirm-dialog__actions">
          {cancelLabel && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost"
              onClick={onCancel}
              ref={cancelRef}
            >
              {cancelLabel}
            </button>
          )}
          <button type="button" className={confirmBtnClass} onClick={onConfirm} ref={confirmRef}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
