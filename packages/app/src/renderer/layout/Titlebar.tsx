import React from 'react';

const titlebarStyle = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  height: '32px',
  background: 'var(--sv-gradient-header)',
  borderBottom: '1px solid var(--sv-border-subtle)',
  WebkitAppRegion: 'drag',
  userSelect: 'none',
  padding: '0 var(--sv-space-2)',
  fontFamily: 'var(--sv-font-family)',
  fontSize: 'var(--sv-font-size-sm)',
  color: 'var(--sv-text-secondary)',
  flexShrink: 0,
} as React.CSSProperties;

const titleStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 'var(--sv-space-2)',
  fontWeight: 600,
  color: 'var(--sv-text-primary)',
  fontSize: 'var(--sv-font-size-sm)',
};

const controlsStyle = {
  display: 'flex',
  alignItems: 'center',
  WebkitAppRegion: 'no-drag',
} as React.CSSProperties;

const windowButtonStyle: React.CSSProperties = {
  background: 'transparent',
  border: 'none',
  cursor: 'pointer',
  width: '46px',
  height: '32px',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  color: 'var(--sv-text-secondary)',
  fontSize: 'var(--sv-font-size-xs)',
  fontFamily: 'var(--sv-font-family)',
  transition: `background var(--sv-duration-fast)`,
};

export function Titlebar(): React.JSX.Element {
  return (
    <header style={titlebarStyle} role="banner" data-testid="titlebar">
      <div style={titleStyle}>
        <span aria-hidden="true">{'\u26A1'}</span>
        <span>SyncVault</span>
      </div>
      <div style={controlsStyle}>
        <button
          style={windowButtonStyle}
          aria-label="Minimize window"
          type="button"
          data-testid="window-minimize"
        >
          {'\u2500'}
        </button>
        <button
          style={windowButtonStyle}
          aria-label="Maximize window"
          type="button"
          data-testid="window-maximize"
        >
          {'\u25A1'}
        </button>
        <button
          style={{ ...windowButtonStyle }}
          aria-label="Close window"
          type="button"
          data-testid="window-close"
        >
          {'\u2715'}
        </button>
      </div>
    </header>
  );
}
