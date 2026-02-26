import React from 'react';

export interface BadgeProps {
  variant: 'success' | 'error' | 'warning' | 'info' | 'neutral';
  children: React.ReactNode;
}

const VARIANT_CONFIG: Record<
  BadgeProps['variant'],
  { icon: string; label: string; color: string; bg: string }
> = {
  success: {
    icon: '\u2713',
    label: 'Success',
    color: 'var(--sv-status-success)',
    bg: 'var(--sv-status-success-bg)',
  },
  error: {
    icon: '\u2717',
    label: 'Error',
    color: 'var(--sv-status-error)',
    bg: 'var(--sv-status-error-bg)',
  },
  warning: {
    icon: '\u26A0',
    label: 'Warning',
    color: 'var(--sv-status-warning)',
    bg: 'var(--sv-status-warning-bg)',
  },
  info: {
    icon: '\u2139',
    label: 'Info',
    color: 'var(--sv-status-info)',
    bg: 'var(--sv-status-info-bg)',
  },
  neutral: {
    icon: '\u2014',
    label: 'Neutral',
    color: 'var(--sv-text-secondary)',
    bg: 'var(--sv-surface-base)',
  },
};

const badgeStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 'var(--sv-space-1)',
  padding: '2px var(--sv-space-2)',
  borderRadius: 'var(--sv-radius-pill)',
  fontSize: 'var(--sv-font-size-sm)',
  fontFamily: 'var(--sv-font-family)',
  lineHeight: 'var(--sv-line-height-normal)',
};

export function Badge({ variant, children }: BadgeProps): React.JSX.Element {
  const config = VARIANT_CONFIG[variant];

  return (
    <span
      style={{
        ...badgeStyle,
        color: config.color,
        background: config.bg,
      }}
      role="status"
      aria-label={config.label}
    >
      <span aria-hidden="true">{config.icon}</span>
      <span>{children}</span>
    </span>
  );
}
