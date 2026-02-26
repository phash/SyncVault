import React, { useState } from 'react';
import { Titlebar } from './Titlebar.js';
import { Sidebar } from './Sidebar.js';
import type { PageId } from './Sidebar.js';

export interface AppShellProps {
  children: React.ReactNode;
  activePage?: PageId;
  onNavigate?: (page: PageId) => void;
}

const appShellStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100vh',
  width: '100vw',
  overflow: 'hidden',
  background: 'var(--sv-surface-window)',
};

const appBodyStyle: React.CSSProperties = {
  display: 'flex',
  flex: 1,
  overflow: 'hidden',
};

const contentAreaStyle: React.CSSProperties = {
  flex: 1,
  overflow: 'auto',
  padding: 'var(--sv-space-6)',
  background: 'var(--sv-surface-base)',
};

export function AppShell({
  children,
  activePage = 'dashboard',
  onNavigate,
}: AppShellProps): React.JSX.Element {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  return (
    <div style={appShellStyle} data-testid="app-shell">
      {/* Skip-to-content link for keyboard users */}
      <a href="#sv-main-content" className="sv-skip-link">
        Skip to content
      </a>
      <Titlebar />
      <div style={appBodyStyle}>
        <Sidebar
          collapsed={sidebarCollapsed}
          onToggle={() => setSidebarCollapsed(!sidebarCollapsed)}
          activePage={activePage}
          onNavigate={onNavigate}
        />
        <main id="sv-main-content" style={contentAreaStyle} role="main" aria-label="Page content">
          {children}
        </main>
      </div>
    </div>
  );
}
