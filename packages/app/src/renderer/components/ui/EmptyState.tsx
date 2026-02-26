// ---------------------------------------------------------------------------
// SyncVault — EmptyState component
// ---------------------------------------------------------------------------
// Reusable empty-state placeholder with icon, title, description, and
// optional action button. Used when a list/page has no data to display.
// ---------------------------------------------------------------------------

import React from 'react';
import { Button } from './Button.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EmptyStateProps {
  /** Unicode icon or emoji displayed above the title. */
  icon?: string;
  /** Primary heading text (i18n key or literal). */
  title: string;
  /** Secondary descriptive text. */
  description?: string;
  /** Optional action button label. */
  actionLabel?: string;
  /** Callback when the action button is clicked. */
  onAction?: () => void;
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
  color: 'var(--sv-text-muted)',
};

const titleStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-lg)',
  fontWeight: 600,
  color: 'var(--sv-text-primary)',
  margin: 0,
};

const descriptionStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-md)',
  color: 'var(--sv-text-secondary)',
  margin: 0,
  maxWidth: '400px',
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function EmptyState({
  icon = '\uD83D\uDCC2',
  title,
  description,
  actionLabel,
  onAction,
}: EmptyStateProps): React.JSX.Element {
  return (
    <div style={containerStyle} role="status" data-testid="empty-state">
      <span style={iconStyle} aria-hidden="true">
        {icon}
      </span>
      <h3 style={titleStyle}>{title}</h3>
      {description && <p style={descriptionStyle}>{description}</p>}
      {actionLabel && onAction && (
        <Button variant="primary" onClick={onAction} style={{ marginTop: 'var(--sv-space-2)' }}>
          {actionLabel}
        </Button>
      )}
    </div>
  );
}
