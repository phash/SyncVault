import React, { Suspense, useEffect, useRef } from 'react';
import { RunStatus } from '@syncvault/core';
import { AppShell } from './layout/AppShell.js';
import { useNavigation } from './context/NavigationContext.js';
import type { Page } from './context/NavigationContext.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { JobsPage } from './pages/JobsPage.js';
import { PageSkeleton } from './components/PageSkeleton.js';
import { AppErrorBoundary } from './components/AppErrorBoundary.js';
import { retryableLazy } from './lazy-retry.js';

// Lazy-loaded pages — heavy dependencies only fetched when the user navigates there.
// PipelineEditorPage pulls in @xyflow/react + @dagrejs/dagre (~250 KB each).
const PipelineEditorPage = retryableLazy(() =>
  import('./pages/PipelineEditorPage.js').then((m) => m.PipelineEditorPage),
);

// Review 2026-11-12 #124: only the landing pages (Dashboard, Jobs) are in the
// entry chunk. The others are parsed when first opened — and fetched in the
// background once the app is idle (prefetchPages), so a warm navigation
// stays instant. The start/recovery paths (error boundary, slow-start notice,
// start-failure screen) stay in the entry: main.tsx needs them before mount.
const loadLogs = (): Promise<typeof import('./pages/LogsPage.js')> => import('./pages/LogsPage.js');
const loadSettings = (): Promise<typeof import('./pages/SettingsPage.js')> =>
  import('./pages/SettingsPage.js');
const loadCompareView = (): Promise<typeof import('./pages/CompareViewPage.js')> =>
  import('./pages/CompareViewPage.js');
const loadUndo = (): Promise<typeof import('./pages/UndoPage.js')> => import('./pages/UndoPage.js');
const loadPhotoSync = (): Promise<typeof import('./pages/PhotoSyncPage.js')> =>
  import('./pages/PhotoSyncPage.js');
const loadUpdate = (): Promise<typeof import('./pages/UpdatePage.js')> =>
  import('./pages/UpdatePage.js');
const loadHelp = (): Promise<typeof import('./pages/HelpPage.js')> => import('./pages/HelpPage.js');
const loadSimpleJobBuilder = (): Promise<typeof import('./pages/SimpleJobBuilderPage.js')> =>
  import('./pages/SimpleJobBuilderPage.js');

const LogsPage = retryableLazy(() => loadLogs().then((m) => m.LogsPage));
const SettingsPage = retryableLazy(() => loadSettings().then((m) => m.SettingsPage));
const CompareViewPage = retryableLazy(() => loadCompareView().then((m) => m.CompareViewPage));
const UndoPage = retryableLazy(() => loadUndo().then((m) => m.UndoPage));
const PhotoSyncPage = retryableLazy(() => loadPhotoSync().then((m) => m.PhotoSyncPage));
const UpdatePage = retryableLazy(() => loadUpdate().then((m) => m.UpdatePage));
const HelpPage = retryableLazy(() => loadHelp().then((m) => m.HelpPage));
const SimpleJobBuilderPage = retryableLazy(() =>
  loadSimpleJobBuilder().then((m) => m.SimpleJobBuilderPage),
);

const PREFETCH_DELAY_MS = 1500;

/**
 * Fetches the lazy page chunks once the first paint is done, so the first
 * visit to each page does not wait for a chunk. A failed prefetch shows up
 * as the page's error when it is opened (the browser may keep a failed
 * import); its Retry asks for the chunk again (`retryableLazy`).
 */
function prefetchPages(): () => void {
  const run = (): void => {
    for (const load of [
      loadSimpleJobBuilder,
      loadLogs,
      loadSettings,
      loadHelp,
      loadUndo,
      loadPhotoSync,
      loadUpdate,
      loadCompareView,
    ]) {
      load().catch(() => undefined);
    }
  };
  const timer = setTimeout(() => {
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run);
    else run();
  }, PREFETCH_DELAY_MS);
  return (): void => clearTimeout(timer);
}

// FUNC-S-57: map a deep-link action (`syncvault://<host>/<path>`, parsed in
// the main process to `action = host + pathname`) to an in-app page +
// optional params. Unknown actions fall back to the dashboard.
/** The Verlauf status filters a link may preselect: every RunStatus and 'problems'. */
const LOGS_STATUS_FILTERS: ReadonlySet<string> = new Set([
  'problems',
  ...(Object.values(RunStatus) as string[]),
]);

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

  // Review 2026-11-12 #128: the red tray opens the Verlauf filtered to the
  // problems. Only a known status filter passes; LogsPage validates it again.
  if (action === 'logs') {
    const status = params['status'];
    return status !== undefined && LOGS_STATUS_FILTERS.has(status)
      ? { page: 'logs', params: { status } }
      : { page: 'logs' };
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
  useEffect(() => prefetchPages(), []);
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
        <Suspense fallback={<PageSkeleton />}>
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
