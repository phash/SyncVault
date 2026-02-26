import React, { useId } from 'react';

export interface CheckboxProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  label: string;
  error?: string;
}

const wrapperStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--sv-space-1)',
  fontFamily: 'var(--sv-font-family)',
};

const rowStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-2)',
};

const checkboxStyle: React.CSSProperties = {
  width: '16px',
  height: '16px',
  accentColor: 'var(--sv-accent)',
  cursor: 'pointer',
  margin: 0,
};

const labelStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-md)',
  color: 'var(--sv-text-primary)',
  cursor: 'pointer',
};

const errorTextStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-xs)',
  color: 'var(--sv-status-error)',
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-1)',
};

export function Checkbox({
  label,
  error,
  id: externalId,
  ...props
}: CheckboxProps): React.JSX.Element {
  const generatedId = useId();
  const id = externalId ?? generatedId;
  const errorId = error ? `${id}-error` : undefined;

  return (
    <div style={wrapperStyle}>
      <div style={rowStyle}>
        <input
          {...props}
          type="checkbox"
          id={id}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={errorId}
          style={checkboxStyle}
        />
        <label htmlFor={id} style={labelStyle}>
          {label}
        </label>
      </div>

      {error && (
        <p id={errorId} style={errorTextStyle} role="alert">
          <span aria-hidden="true">{'\u2717'}</span>
          {error}
        </p>
      )}
    </div>
  );
}
