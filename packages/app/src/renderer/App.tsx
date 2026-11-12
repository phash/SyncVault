import React, { lazy, Suspense, useEffect, useRef } from 'react';
import { AppShell } from './layout/AppShell.js';
import { useNavigation } from './context/NavigationContext.js';
import type { Page } from './context/NavigationContext.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { JobsPage } from './pages/JobsPage.js';
import { LogsPage } from './pages/LogsPage.js';
import { SettingsPage } from './pages/SettingsPage.js';
import { CompareViewPage } from './pages/CompareViewPage.js';
import { UndoPage } from './pages/UndoPage.js';
import { PhotoSyncPage } from './pages/PhotoSyncPage.js';
import { UpdatePage } from './pages/UpdatePage.js';
import { HelpPage } from './pages/HelpPage.js';
import { SimpleJobBuilderPage } from './pages/SimpleJobBuilderPage.js';
import { PageSkeleton } from './components/PageSkeleton.js';
import { AppErrorBoundary } from './components/AppErrorBoundary.js';

// Lazy-loaded pages — heavy dependencies only fetched when the user navigates there.
// PipelineEditorPage pulls in @xyflow/react + @dagrejs/dagre (~250 KB each).
const PipelineEditorPage = lazy(() =>
  import('./pages/PipelineEditorPage.js').then((m) => ({ default: m.PipelineEditorPage })),
);

// FUNC-S-57: map a deep-link action (`syncvault://<host>/<path>`, parsed in
// the main process to `action = host + pathname`) to an in-app page +
// optional params. Unknown actions fall back to the dashboard.
function resolveDeepLink(
  action: string,
  params: Record<string, string>,
): { page: Page; params?: Record<string, string> } | null {
  const known: Record<string, Page> = {
    dashboard: 'dashboard',
    jobs: 'jobs',
    logs: 'logs',
    settings: 'settings',
    undo: 'undo',
    'photo-sync': 'photo-sync',
    update: 'update',
    help: 'help',
  };

  // `open/job` (with `?id=`) opens the job editor for that id.
  if (action === 'open/job' || action === 'job') {
    const id = params['id'];
    return id ? { page: 'job-editor', params: { jobId: id } } : { page: 'jobs' };
  }
  if (action === 'open/workflow' || action === 'workflow') {
    const id = params['id'];
    return id ? { page: 'job-editor', params: { workflowId: id } } : { page: 'jobs' };
  }

  const page = known[action];
  return page ? { page } : null;
}

export function App(): React.JSX.Element {
  const { currentPage, navigate, params } = useNavigation();

  // The simple "sentence" builder is the default for creating/editing jobs —
  // including workflow-backed Sicherung jobs: SimpleJobBuilderPage loads a
  // `workflowId` itself (via `workflowToSimpleForm`) and hands off to the
  // advanced editor on its own when a workflow's shape can't be represented
  // in the simple form. The node-based pipeline editor is reached either
  // through that hand-off or via the explicit `advanced` opt-in param —
  // never automatically just because the id happens to be a workflow's.
  const useAdvancedEditor = params['advanced'] === '1';

  // FUNC-S-57: deep-link navigation. The main process keeps the link until it
  // is fetched here: a push alone was lost on a cold start, when it arrived
  // before this effect had attached a listener. The push is only the signal
  // "something is waiting"; the link itself always comes from
  // `consumePending`, which hands each one over exactly once.
  //
  // The consumed link is tied to the COMPONENT, not to one effect instance:
  // `consumePending` hands a link out exactly once, and under StrictMode (dev)
  // the effect is torn down and run again while the first fetch is in flight
  // — its answer must still be opened. A ref holds the latest `navigate`.
  const mountedRef = useRef(false);
  const navigateRef = useRef(navigate);
  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    const bridge = window.syncvault?.deepLink;
    if (!bridge) return undefined;
    const open = (payload: unknown): void => {
      if (!payload || typeof payload !== 'object') return;
      const { action, params } = payload as {
        action?: unknown;
        params?: unknown;
      };
      if (typeof action !== 'string') return;
      const safeParams =
        params && typeof params === 'object' ? (params as Record<string, string>) : {};
      const target = resolveDeepLink(action, safeParams);
      if (target) navigateRef.current(target.page, target.params);
    };
    const fetchPending = (): void => {
      void bridge
        .consumePending()
        .then((payload) => {
          if (mountedRef.current) open(payload);
        })
        .catch(() => undefined);
    };

    const unsubscribe = bridge.onNavigate(fetchPending);
    fetchPending();
    return (): void => {
      unsubscribe();
    };
  }, []);

  return (
    <AppShell activePage={currentPage} onNavigate={navigate}>
      {/* A page that throws while rendering (or a lazy chunk that does not
          load) must not take the shell with it: the window is frameless, and
          without the titlebar there is nothing left to move or close it. */}
      <AppErrorBoundary variant="page" resetKey={currentPage}>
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
        {/* STABILITY (fix round 4): `navigate()` replaces `params` wholesale
          rather than merging, and this element has no key tied to the id
          it edits — without one, a deep link or any other navigate() call
          arriving for a DIFFERENT id while this same page is already
          mounted re-renders the SAME component instance instead of
          remounting it. `jobId`/`workflowId` would read the new id
          immediately, but `loadedOk`/`legacy`/`isLoading`/`form` are React
          state that survives a re-render — stale confirmed-loaded state
          from the PREVIOUS entity could pair with the NEW entity's id for
          one paintable frame. Keying on the id forces a clean remount on
          every id change, so no state can ever cross that boundary. */}
        {currentPage === 'job-editor' && !useAdvancedEditor && (
          <SimpleJobBuilderPage key={params['jobId'] ?? params['workflowId'] ?? 'new'} />
        )}
        <Suspense fallback={<PageSkeleton />}>
          {/* APP-11: keyed by entity id like the simple builder, so a new id
            always mounts a fresh editor (the editor also keys itself). */}
          {currentPage === 'job-editor' && useAdvancedEditor && (
            <PipelineEditorPage key={params['jobId'] ?? params['workflowId'] ?? 'new'} />
          )}
        </Suspense>
      </AppErrorBoundary>
    </AppShell>
  );
}
