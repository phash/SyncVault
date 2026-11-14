// ---------------------------------------------------------------------------
// SyncVault — AppErrorBoundary
// ---------------------------------------------------------------------------
// Without a boundary React unmounts the whole root when any component throws
// while rendering (an unexpected response shape, a lazy chunk that does not
// load on a half-updated install). The window is frameless, so the titlebar,
// the window buttons and the drag region go with the tree: a dark rectangle
// without a word that can only be closed from the tray
// (Review 2026-11-12 #27).
//
// Two places, two variants:
//   - "page": around the pages inside the AppShell. Sidebar and titlebar stay,
//     the user can go to another page, try again or reload the window.
//   - "app":  around the whole app (bootstrap.tsx). The shell itself failed,
//     so the fallback brings the titlebar and offers the reload.
// ---------------------------------------------------------------------------

import React from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Titlebar } from '../layout/Titlebar.js';
import { Button } from './ui/Button.js';
import { retryFailedChunks } from '../lazy-retry.js';

export interface AppErrorBoundaryProps {
  variant: 'app' | 'page';
  children: ReactNode;
  /** When it changes (e.g. the current page), a shown error is cleared. */
  resetKey?: string;
  /** Reloads the window; injectable for specs. */
  reload?: () => void;
}

interface State {
  error: Error | null;
  /** The `resetKey` the error belongs to. */
  errorKey: string | undefined;
}

const panelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  flex: 1,
  padding: 'var(--sv-space-12) var(--sv-space-6)',
  textAlign: 'center',
  gap: 'var(--sv-space-3)',
  fontFamily: 'var(--sv-font-family)',
  color: 'var(--sv-text-primary)',
};

const appStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100vh',
  background: 'var(--sv-surface-base)',
};

const iconStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-3xl)',
  lineHeight: 1,
  color: 'var(--sv-status-error)',
};

const titleStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-lg)',
  margin: 0,
};

const textStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-md)',
  margin: 0,
  maxWidth: '520px',
};

const detailStyle: React.CSSProperties = {
  fontSize: 'var(--sv-font-size-sm)',
  color: 'var(--sv-text-secondary)',
  margin: 0,
  maxWidth: '520px',
  overflowWrap: 'anywhere',
};

const buttonRowStyle: React.CSSProperties = {
  display: 'flex',
  gap: 'var(--sv-space-3)',
  marginTop: 'var(--sv-space-2)',
};

function Fallback({
  variant,
  error,
  onRetry,
  onReload,
}: {
  variant: 'app' | 'page';
  error: Error;
  onRetry: () => void;
  onReload: () => void;
}): React.JSX.Element {
  const { t } = useTranslation();
  const isApp = variant === 'app';

  const panel = (
    <div style={panelStyle} role="alert" data-testid={`error-boundary-${variant}`}>
      <span style={iconStyle} aria-hidden="true">
        {'⚠'}
      </span>
      <h2 style={titleStyle}>{t(isApp ? 'errorBoundary.appTitle' : 'errorBoundary.pageTitle')}</h2>
      <p style={textStyle}>{t(isApp ? 'errorBoundary.appText' : 'errorBoundary.pageText')}</p>
      {error.message && (
        <p style={detailStyle}>{t('errorBoundary.detail', { message: error.message })}</p>
      )}
      <div style={buttonRowStyle}>
        {!isApp && (
          <Button variant="primary" onClick={onRetry}>
            {t('common.retry')}
          </Button>
        )}
        <Button variant={isApp ? 'primary' : 'secondary'} onClick={onReload}>
          {t('errorBoundary.reload')}
        </Button>
      </div>
    </div>
  );

  if (!isApp) return panel;
  return (
    <div style={appStyle}>
      <Titlebar />
      <main style={{ display: 'flex', flex: 1 }}>{panel}</main>
    </div>
  );
}

export class AppErrorBoundary extends React.Component<AppErrorBoundaryProps, State> {
  override state: State = { error: null, errorKey: undefined };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: AppErrorBoundaryProps, state: State): State | null {
    // The state follows the key: an error shown for another key is dropped.
    return state.errorKey === props.resetKey ? null : { error: null, errorKey: props.resetKey };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Not swallowed: the console is the renderer's log.
    console.error(`[AppErrorBoundary] ${this.props.variant} render failed:`, error, info);
  }

  override componentDidUpdate(prev: AppErrorBoundaryProps): void {
    // The page changed: a page whose chunk failed may load it when it is
    // opened again.
    if (prev.resetKey !== this.props.resetKey) retryFailedChunks();
  }

  private readonly retry = (): void => {
    // A chunk that failed to load is asked for again, not re-thrown.
    retryFailedChunks();
    this.setState({ error: null });
  };

  private readonly reload = (): void => {
    (this.props.reload ?? ((): void => window.location.reload()))();
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    return (
      <Fallback
        variant={this.props.variant}
        error={error}
        onRetry={this.retry}
        onReload={this.reload}
      />
    );
  }
}
