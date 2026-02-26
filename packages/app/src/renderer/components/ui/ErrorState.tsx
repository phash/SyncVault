// ---------------------------------------------------------------------------
// SyncVault — ErrorState component
// ---------------------------------------------------------------------------
// Reusable error-state display with error icon, message text, and retry
// button. Used when data fetching fails or the service is unavailable.
// ---------------------------------------------------------------------------

import React from 'react';
import { Button } from './Button.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ErrorStateProps {
  /** The error message to display. */
  message: string;
  /** Callback when the retry button is clicked. */
  onRetry?: () => void;
  /** Label for the retry button. Defaults to "Retry". */
  retryLabel?: string;
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const containerStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 'var(--sv-space-12) var(--sv-space-6)',
  textAlign: 'center',
  gap: 'var(--sv-space-3)',
  fontFamily: 'var(--sv-font-family)',
};

const iconStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-3xl)',
  lineHeight: 1,
  color: 'var(--sv-status-error)',
};

const messageStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-md)',
  color: 'var(--sv-text-primary)',
  margin: 0,
  maxWidth: '400px',
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ErrorState({
  message,
  onRetry,
  retryLabel,
}: ErrorStateProps): React.JSX.Element {
  return (
    <div style={containerStyle} role="alert" data-testid="error-state">
      <span style={iconStyle} aria-hidden="true">
        {'\u26A0'}
      </span>
      <p style={messageStyle}>{message}</p>
      {onRetry && (
        <Button variant="primary" onClick={onRetry} style={{ marginTop: 'var(--sv-space-2)' }}>
          {retryLabel ?? 'Retry'}
        </Button>
      )}
    </div>
  );
}
