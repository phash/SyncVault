import React, { lazy, Suspense } from 'react';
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
import { HelpPage } from './pages/HelpPage.js';
import { PageSkeleton } from './components/PageSkeleton.js';

// Lazy-loaded pages — heavy dependencies only fetched when the user navigates there.
// PipelineEditorPage pulls in @xyflow/react + @dagrejs/dagre (~250 KB each).
const PipelineEditorPage = lazy(() =>
  import('./pages/PipelineEditorPage.js').then((m) => ({ default: m.PipelineEditorPage })),
);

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
      {/* K1 (audit v0.4.2): HelpPage was orphaned — NavigationContext's
          Page union did not include 'help', there was no App-level render
          case, and neither sidebar nor titlebar exposed a link. Fixed here
          along with the Page-union + sidebar entry. */}
      {currentPage === 'help' && <HelpPage />}
      <Suspense fallback={<PageSkeleton />}>
        {currentPage === 'job-editor' && <PipelineEditorPage />}
      </Suspense>
    </AppShell>
  );
}
