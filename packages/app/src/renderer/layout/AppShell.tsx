import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Titlebar } from './Titlebar.js';
import { Sidebar } from './Sidebar.js';
import type { Page } from '../context/NavigationContext.js';
import { useUpdateNotifications } from '../hooks/useUpdateNotifications.js';
import { Toast } from '../components/ui/Toast.js';
import { ServicePairingNotice } from '../components/ServicePairingNotice.js';
import { ServiceHardeningPanel } from '../components/ServiceHardeningPanel.js';
import { EmbeddedModeNotice } from '../components/EmbeddedModeNotice.js';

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
  const updates = useUpdateNotifications();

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
          updateAvailableVersion={updates.availableVersion}
        />
        <main
          id="sv-main-content"
          className="sv-app-content"
          role="main"
          aria-label={t('common.pageContent')}
        >
          <ServicePairingNotice />
          <ServiceHardeningPanel />
          {/* WP8: without the Windows service, schedules need this app open. */}
          <EmbeddedModeNotice
            onSetUpService={() => onNavigate?.('settings', { section: 'service' })}
          />
          {updates.backupFailed !== null && (
            <div className="sv-app-content__notice" data-testid="update-backup-failed">
              <Toast
                type="warning"
                message={t('update.backupFailedNotice', {
                  message: updates.backupFailed.message ?? t('update.unknownError'),
                })}
                onClose={updates.dismissBackupFailed}
                closeLabel={t('common.close')}
              />
            </div>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
