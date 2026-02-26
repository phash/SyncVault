// ---------------------------------------------------------------------------
// SyncVault Showcase — Main App
// ---------------------------------------------------------------------------
// Renders the full AppShell with the appropriate page based on URL hash.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { NavigationProvider, useNavigation } from '../../packages/app/src/renderer/context/NavigationContext';
import { AppShell } from '../../packages/app/src/renderer/layout/AppShell';
import type { PageId } from '../../packages/app/src/renderer/layout/Sidebar';
import { DashboardPage } from '../../packages/app/src/renderer/pages/DashboardPage';
import { JobsPage } from '../../packages/app/src/renderer/pages/JobsPage';
import { JobEditorPage } from '../../packages/app/src/renderer/pages/JobEditorPage';
import { LogsPage } from '../../packages/app/src/renderer/pages/LogsPage';
import { SettingsPage } from '../../packages/app/src/renderer/pages/SettingsPage';
import { CompareViewPage } from '../../packages/app/src/renderer/pages/CompareViewPage';
import { UndoPage } from '../../packages/app/src/renderer/pages/UndoPage';
import type { Page } from '../../packages/app/src/renderer/context/NavigationContext';

function hashToPage(hash: string): Page {
  const clean = hash.replace('#', '').trim();
  const pageMap: Record<string, Page> = {
    dashboard: 'dashboard',
    jobs: 'jobs',
    'job-editor': 'job-editor',
    logs: 'logs',
    settings: 'settings',
    compare: 'compare-view',
    'compare-view': 'compare-view',
    undo: 'undo',
  };
  return pageMap[clean] ?? 'dashboard';
}

function pageToSidebarId(page: Page): PageId {
  const map: Record<Page, PageId> = {
    dashboard: 'dashboard',
    jobs: 'jobs',
    'job-editor': 'jobs',
    logs: 'logs',
    settings: 'settings',
    'compare-view': 'compare-view',
    undo: 'undo',
  };
  return map[page];
}

function sidebarIdToPage(id: PageId): Page {
  const map: Record<PageId, Page> = {
    dashboard: 'dashboard',
    jobs: 'jobs',
    logs: 'logs',
    settings: 'settings',
    'compare-view': 'compare-view',
    undo: 'undo',
  };
  return map[id];
}

function PageRouter(): React.JSX.Element {
  const { currentPage, navigate } = useNavigation();

  // Keep hash in sync
  useEffect(() => {
    const onHash = () => {
      const page = hashToPage(window.location.hash);
      navigate(page, page === 'compare-view' ? { jobId: 'job-foto' } : {});
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [navigate]);

  const handleNavigate = useCallback(
    (id: PageId) => {
      const page = sidebarIdToPage(id);
      window.location.hash = page === 'compare-view' ? 'compare' : page;
      navigate(page, page === 'compare-view' ? { jobId: 'job-foto' } : {});
    },
    [navigate],
  );

  return (
    <AppShell activePage={pageToSidebarId(currentPage)} onNavigate={handleNavigate}>
      {currentPage === 'dashboard' && <DashboardPage />}
      {currentPage === 'jobs' && <JobsPage />}
      {currentPage === 'job-editor' && <JobEditorPage />}
      {currentPage === 'logs' && <LogsPage />}
      {currentPage === 'settings' && <SettingsPage />}
      {currentPage === 'compare-view' && <CompareViewPage />}
      {currentPage === 'undo' && <UndoPage />}
    </AppShell>
  );
}

export function ShowcaseApp(): React.JSX.Element {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // Wait a tick for mocks to settle
    const timer = setTimeout(() => setReady(true), 10);
    return () => clearTimeout(timer);
  }, []);

  if (!ready) return <div>Loading...</div>;

  const initialPage = hashToPage(window.location.hash);
  const initialParams = initialPage === 'compare-view' ? { jobId: 'job-foto' } : {};

  return (
    <NavigationProvider initialPage={initialPage} initialParams={initialParams}>
      <PageRouter />
    </NavigationProvider>
  );
}
