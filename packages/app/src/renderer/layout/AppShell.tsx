import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Titlebar } from './Titlebar.js';
import { Sidebar } from './Sidebar.js';
import type { Page } from '../context/NavigationContext.js';

export interface AppShellProps {
  children: React.ReactNode;
  activePage?: Page;
  onNavigate?: (page: Page, params?: Record<string, string>) => void;
}

export function AppShell({
  children,
  activePage = 'dashboard',
  onNavigate,
}: AppShellProps): React.JSX.Element {
  const { t } = useTranslation();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  return (
    <div className="sv-app-shell" data-testid="app-shell">
      {/* Skip-to-content link for keyboard users */}
      <a href="#sv-main-content" className="sv-skip-link">
        {t('common.skipToContent')}
      </a>

      <Titlebar />

      <div className="sv-app-body">
        <Sidebar
          collapsed={sidebarCollapsed}
          onToggle={() => setSidebarCollapsed(!sidebarCollapsed)}
          activePage={activePage}
          onNavigate={onNavigate}
        />
        <main
          id="sv-main-content"
          className="sv-app-content"
          role="main"
          aria-label={t('common.pageContent')}
        >
          {children}
        </main>
      </div>
    </div>
  );
}
