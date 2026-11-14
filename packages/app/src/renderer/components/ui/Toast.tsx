import React from 'react';

export interface ToastProps {
  message: string;
  type: 'success' | 'error' | 'warning' | 'info';
  onClose: () => void;
  /**
   * Accessible name for the dismiss button.
   *
   * The label used to be the hard-coded English string below, in an app that
   * ships five locales — so a German screen-reader user heard "Close
   * notification" read out in the middle of a German page. Optional so the
   * existing signature keeps working; every caller in the app passes
   * `t('common.close')`.
   */
  closeLabel?: string;
  /**
   * Review 2026-11-12 #120: a confirmation ("saved") is announced politely
   * as a status; a problem interrupts as an alert (the default).
   */
  politeness?: 'assertive' | 'polite';
}

const TYPE_CONFIG: Record<ToastProps['type'], { icon: string; color: string; bg: string }> = {
  success: {
    icon: '\u2713',
    color: 'var(--sv-status-success)',
    bg: 'var(--sv-status-success-bg)',
  },
  error: {
    icon: '\u2717',
    color: 'var(--sv-status-error)',
    bg: 'var(--sv-status-error-bg)',
  },
  warning: {
    icon: '\u26A0',
    color: 'var(--sv-status-warning)',
    bg: 'var(--sv-status-warning-bg)',
  },
  info: {
    icon: '\u2139',
    color: 'var(--sv-status-info)',
    bg: 'var(--sv-status-info-bg)',
  },
};

const toastStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-3)',
  padding: 'var(--sv-space-3) var(--sv-space-4)',
  borderRadius: 'var(--sv-radius-md)',
  boxShadow: 'var(--sv-shadow-lg)',
  fontFamily: 'var(--sv-font-family)',
  fontSize: 'var(--sv-font-size-md)',
  border: '1px solid var(--sv-border-subtle)',
  minWidth: '280px',
  maxWidth: '480px',
};

const closeButtonStyle: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  cursor: 'pointer',
  fontSize: 'var(--sv-font-size-md)',
  color: 'var(--sv-text-secondary)',
  padding: 'var(--sv-space-1)',
  borderRadius: 'var(--sv-radius-sm)',
  marginLeft: 'auto',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: '24px',
  minHeight: '24px',
};

export function Toast({
  message,
  type,
  onClose,
  closeLabel = 'Close notification',
  politeness = 'assertive',
}: ToastProps): React.JSX.Element {
  const config = TYPE_CONFIG[type];

  return (
    <div
      role={politeness === 'polite' ? 'status' : 'alert'}
      aria-live={politeness}
      style={{
        ...toastStyle,
        // Review 2026-11-12 #43: the tint is 8–10 % opaque. On its own it let
        // the page show through a sticky toast; an opaque base under it keeps
        // the message readable wherever the toast floats. The card surface,
        // because forced colours map it to ButtonFace (paired with ButtonText).
        backgroundColor: 'var(--sv-surface-card)',
        backgroundImage: `linear-gradient(${config.bg}, ${config.bg})`,
        color: 'var(--sv-text-primary)',
      }}
    >
      <span aria-hidden="true" style={{ color: config.color, fontSize: 'var(--sv-font-size-lg)' }}>
        {config.icon}
      </span>
      <span>{message}</span>
      <button onClick={onClose} style={closeButtonStyle} aria-label={closeLabel} type="button">
        {'\u2715'}
      </button>
    </div>
  );
}
