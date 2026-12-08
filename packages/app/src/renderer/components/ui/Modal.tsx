import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { FOCUSABLE_SELECTOR, useDialogFocus } from './useDialogFocus.js';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  /**
   * Whether a click on the backdrop closes the dialog (default true). A form
   * holding typed text passes false: a stray click must not discard it.
   * Escape and the close button still close.
   */
  dismissOnOverlay?: boolean;
}

const overlayStyle: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'rgba(0, 0, 0, 0.4)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  zIndex: 1000,
};

const dialogStyle: React.CSSProperties = {
  background: 'var(--sv-surface-card)',
  border: '1px solid var(--sv-border-default)',
  borderRadius: 'var(--sv-radius-lg)',
  boxShadow: 'var(--sv-shadow-xl)',
  padding: 'var(--sv-space-6)',
  minWidth: '320px',
  maxWidth: '560px',
  maxHeight: '80vh',
  overflow: 'auto',
  fontFamily: 'var(--sv-font-family)',
  color: 'var(--sv-text-primary)',
};

const headerStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  marginBottom: 'var(--sv-space-4)',
};

const titleStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-lg)',
  fontWeight: 600,
  margin: 0,
};

const closeButtonStyle: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  cursor: 'pointer',
  fontSize: 'var(--sv-font-size-lg)',
  color: 'var(--sv-text-secondary)',
  padding: 'var(--sv-space-1)',
  borderRadius: 'var(--sv-radius-sm)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: '28px',
  minHeight: '28px',
};

export function Modal({
  open,
  onClose,
  title,
  children,
  dismissOnOverlay = true,
}: ModalProps): React.JSX.Element | null {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = `modal-title-${title.replace(/\s+/g, '-').toLowerCase()}`;

  // Focus trap, Escape and focus return — shared with `ConfirmDialog` (APP-23).
  useDialogFocus(dialogRef, { active: open, onEscape: onClose });

  useEffect(() => {
    if (!open) return undefined;
    // Focus the dialog after render — unless a child already moved focus
    // into it (review C6: the share form focuses its user-name field on
    // mount; taking that away sent the user's typing nowhere).
    const frame = requestAnimationFrame(() => {
      const dialog = dialogRef.current;
      const active = document.activeElement;
      if (dialog && active !== dialog && active !== null && dialog.contains(active)) return;
      if (dialog) {
        const firstFocusable = dialog.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
        if (firstFocusable) {
          firstFocusable.focus();
        } else {
          dialog.focus();
        }
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  if (!open) return null;

  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- overlay backdrop dismiss is supplementary to Escape key
    <div
      style={overlayStyle}
      onClick={dismissOnOverlay ? onClose : undefined}
      data-testid="modal-overlay"
    >
      {/* eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- stopPropagation prevents overlay dismiss */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        style={dialogStyle}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={headerStyle}>
          <h2 id={titleId} style={titleStyle}>
            {title}
          </h2>
          <button
            onClick={onClose}
            style={closeButtonStyle}
            aria-label={t('common.close')}
            type="button"
          >
            {'\u2715'}
          </button>
        </div>
        <div>{children}</div>
      </div>
    </div>
  );
}
