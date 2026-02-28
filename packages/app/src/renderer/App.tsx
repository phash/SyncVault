import React, { useState, useCallback } from 'react';
import { AppShell } from './layout/AppShell.js';
import type { PageId } from './layout/Sidebar.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { JobsPage } from './pages/JobsPage.js';
import { LogsPage } from './pages/LogsPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { CompareViewPage } from './pages/CompareViewPage.js';
import { UndoPage } from './pages/UndoPage.js';
import { PhotoSyncPage } from './pages/PhotoSyncPage.js';
import { UpdatePage } from './pages/UpdatePage.js';
import { PipelineEditorPage } from './pages/PipelineEditorPage.js';

export function App(): React.JSX.Element {
  const [currentPage, setCurrentPage] = useState<PageId>('dashboard');

  const handleNavigate = useCallback((page: PageId) => {
    setCurrentPage(page);
  }, []);

  return (
    <AppShell activePage={currentPage} onNavigate={handleNavigate}>
      {currentPage === 'dashboard' && <DashboardPage />}
      {currentPage === 'jobs' && <JobsPage />}
      {currentPage === 'logs' && <LogsPage />}
      {currentPage === 'settings' && <SettingsPage />}
      {currentPage === 'compare-view' && <CompareViewPage />}
      {currentPage === 'undo' && <UndoPage />}
      {currentPage === 'photo-sync' && <PhotoSyncPage />}
      {currentPage === 'update' && <UpdatePage />}
      {currentPage === 'job-editor' && <PipelineEditorPage />}
    </AppShell>
  );
}
