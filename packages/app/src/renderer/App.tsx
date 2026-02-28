import React from 'react';
import { AppShell } from './layout/AppShell.js';
import { useNavigation } from './context/NavigationContext.js';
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
  const { currentPage, navigate } = useNavigation();

  return (
    <AppShell activePage={currentPage} onNavigate={navigate}>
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
