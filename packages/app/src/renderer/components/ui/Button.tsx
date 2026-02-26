import React from 'react';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?: React.ReactNode;
}

const variantStyles: Record<string, React.CSSProperties> = {
  primary: {
    background: 'var(--sv-accent)',
    borderColor: 'transparent',
    color: 'var(--sv-text-on-accent)',
    boxShadow: 'var(--sv-shadow-sm)',
  },
  secondary: {
    background: 'var(--sv-gradient-button)',
    borderColor: 'var(--sv-border-default)',
    color: 'var(--sv-text-primary)',
    boxShadow: 'var(--sv-shadow-xs)',
  },
  ghost: {
    background: 'transparent',
    borderColor: 'transparent',
    color: 'var(--sv-text-primary)',
    boxShadow: 'none',
  },
  danger: {
    background: 'var(--sv-status-error)',
    borderColor: 'transparent',
    color: 'var(--sv-text-on-accent)',
    boxShadow: 'var(--sv-shadow-sm)',
  },
};

const sizeStyles: Record<string, React.CSSProperties> = {
  sm: {
    fontSize: 'var(--sv-font-size-sm)',
    padding: '3px 8px',
    minHeight: '28px',
  },
  md: {
    fontSize: 'var(--sv-font-size-md)',
    padding: '5px 12px',
    minHeight: '32px',
  },
  lg: {
    fontSize: 'var(--sv-font-size-lg)',
    padding: '8px 16px',
    minHeight: '40px',
  },
};

const baseStyle: React.CSSProperties = {
  fontFamily: 'var(--sv-font-family)',
  borderRadius: 'var(--sv-radius-sm)',
  borderWidth: '1px',
  borderStyle: 'solid',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 'var(--sv-space-2)',
  transition: `background var(--sv-duration-fast), box-shadow var(--sv-duration-fast)`,
};

const disabledStyle: React.CSSProperties = {
  opacity: 0.5,
  cursor: 'not-allowed',
};

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  children,
  disabled,
  style,
  ...props
}: ButtonProps): React.JSX.Element {
  const isDisabled = disabled || loading;

  const mergedStyle: React.CSSProperties = {
    ...baseStyle,
    ...variantStyles[variant],
    ...sizeStyles[size],
    ...(isDisabled ? disabledStyle : undefined),
    ...style,
  };

  return (
    <button
      {...props}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      aria-disabled={isDisabled || undefined}
      style={mergedStyle}
    >
      {loading && (
        <span aria-hidden="true" data-testid="button-spinner">
          ...
        </span>
      )}
      {icon && !loading && <span aria-hidden="true">{icon}</span>}
      {children}
    </button>
  );
}
