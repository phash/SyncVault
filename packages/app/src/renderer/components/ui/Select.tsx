import React, { useId } from 'react';

export interface SelectOption {
  value: string;
  label: string;
}

export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'children'> {
  label: string;
  options: SelectOption[];
  error?: string;
  hint?: string;
}

const fieldStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--sv-space-1)',
  fontFamily: 'var(--sv-font-family)',
};

const labelStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-sm)',
  fontWeight: 600,
  color: 'var(--sv-text-primary)',
};

const selectBaseStyle: React.CSSProperties = {
  fontFamily: 'var(--sv-font-family)',
  fontSize: 'var(--sv-font-size-md)',
  lineHeight: 'var(--sv-line-height-normal)',
  padding: '5px var(--sv-space-3)',
  borderRadius: 'var(--sv-radius-sm)',
  border: '1px solid var(--sv-border-default)',
  background: 'var(--sv-surface-card)',
  color: 'var(--sv-text-primary)',
  boxShadow: 'var(--sv-shadow-inset)',
  minHeight: '32px',
  cursor: 'pointer',
  transition: `border-color var(--sv-duration-fast)`,
};

const selectErrorStyle: React.CSSProperties = {
  borderColor: 'var(--sv-status-error)',
};

const hintTextStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-xs)',
  color: 'var(--sv-text-muted)',
};

const errorTextStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-xs)',
  color: 'var(--sv-status-error)',
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-1)',
};

export function Select({
  label,
  options,
  error,
  hint,
  id: externalId,
  style,
  ...props
}: SelectProps): React.JSX.Element {
  const generatedId = useId();
  const id = externalId ?? generatedId;
  const errorId = error ? `${id}-error` : undefined;
  const hintId = hint ? `${id}-hint` : undefined;

  const describedBy = [errorId, hintId].filter(Boolean).join(' ') || undefined;

  return (
    <div style={fieldStyle}>
      <label htmlFor={id} style={labelStyle}>
        {label}
      </label>

      {hint && (
        <p id={hintId} style={hintTextStyle}>
          {hint}
        </p>
      )}

      <select
        {...props}
        id={id}
        aria-describedby={describedBy}
        aria-invalid={error ? 'true' : undefined}
        style={{
          ...selectBaseStyle,
          ...(error ? selectErrorStyle : undefined),
          ...style,
        }}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>

      {error && (
        <p id={errorId} style={errorTextStyle} role="alert">
          <span aria-hidden="true">{'\u2717'}</span>
          {error}
        </p>
      )}
    </div>
  );
}
