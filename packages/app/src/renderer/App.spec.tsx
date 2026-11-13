// ---------------------------------------------------------------------------
// SyncVault — App tests (routing + lazy loading)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { StrictMode, useEffect } from 'react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n/index.js';
import { NavigationProvider, useNavigation } from './context/NavigationContext.js';
import { App } from './App.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// `vi.hoisted` so `mockFetchWorkflow`/`mockDeleteWorkflow`/`mockDeleteJob` can
// be referenced both inside the hoisted `vi.mock` factory below AND from
// individual tests (to vary `fetchWorkflow`'s resolved value per id, and to
// assert nothing got deleted) — a plain module-scope `const` wouldn't survive
// vi.mock's hoisting to the top of the file.
const { mockFetchWorkflow, mockDeleteWorkflow, mockDeleteJob } = vi.hoisted(() => ({
  mockFetchWorkflow: vi.fn(),
  mockDeleteWorkflow: vi.fn(),
  mockDeleteJob: vi.fn(),
}));

vi.mock('./hooks/useWebSocket.js', () => ({
  useWebSocket: () => ({
    isConnected: false,
    jobProgress: new Map(),
    workflowRuns: new Map(),
    subscribe: () => () => undefined,
  }),
  useWebSocketStatus: () => ({
    isConnected: false,
    subscribe: () => () => undefined,
    anyRunActive: false,
  }),
  useServiceEvents: () => undefined,
  // The pipeline editor reads its live runs through this since 3f832752.
  useWorkflowRuns: () => new Map(),
  jobErrorText: (p: { error?: string; message?: string }) => p.error ?? p.message ?? '',
}));

vi.mock('./hooks/useServiceApi.js', () => ({
  useServiceApi: () => ({
    fetchJobs: vi.fn().mockResolvedValue([]),
    fetchWorkflows: vi.fn().mockResolvedValue([]),
    fetchRuns: vi.fn().mockResolvedValue([]),
    fetchJob: vi.fn().mockResolvedValue(null),
    fetchWorkflow: mockFetchWorkflow,
    createJob: vi.fn(),
    updateJob: vi.fn(),
    createWorkflow: vi.fn(),
    updateWorkflow: vi.fn(),
    runJob: vi.fn(),
    pauseJob: vi.fn(),
    resumeJob: vi.fn(),
    deleteJob: mockDeleteJob,
    // Round 3 note: SimpleJobBuilderPage's save path can now call
    // deleteWorkflow (the Job<->Workflow cross-kind cleanup). No App-level
    // test exercises save today, but leaving this out would turn a future
    // one into a TypeError instead of a clean assertion failure.
    deleteWorkflow: mockDeleteWorkflow,
    // Task 11: SimpleJobBuilderPage renders <BackupHistoryList> for a
    // Sicherung being edited, which calls this on mount. Same rationale as
    // deleteWorkflow above — BackupHistoryList itself degrades a missing/
    // throwing api method to its empty state (defense-in-depth), but the
    // mock should still describe the real hook surface.
    fetchWorkflowBackups: vi.fn().mockResolvedValue([]),
    // The builder asks whether 7-Zip is available for a Sicherung.
    fetchBackupCapabilities: vi.fn().mockResolvedValue({ sevenZip: true }),
    fetchSettings: vi.fn().mockResolvedValue({}),
    // SimpleJobBuilderPage renders <FolderAccessNotice> under every folder
    // field, which checks the chosen path on mount. Same rationale as the
    // entries above: the mock should describe the real hook surface, so a
    // missing method fails as an assertion rather than as a TypeError that
    // unmounts the whole tree.
    checkPath: vi.fn().mockResolvedValue({ status: 'unknown', access: 'unknown' }),
    checkPathAllowed: vi.fn().mockResolvedValue('unknown'),
    fetchAllowedRoots: vi.fn().mockResolvedValue([]),
    saveAllowedRoots: vi.fn().mockResolvedValue(undefined),
    fetchAllowedRootsUsage: vi.fn().mockResolvedValue([]),
    saveSettings: vi.fn(),
    fetchUpdateStatus: vi.fn().mockResolvedValue(null),
    fetchRunDetails: vi.fn().mockResolvedValue(null),
  }),
}));

/** The empty/unrepresentable workflow shape every pre-existing test in this
 * file relies on `fetchWorkflow` resolving to — restored before each test so
 * one test overriding `mockFetchWorkflow`'s implementation can't leak into
 * the next. */
function emptyWorkflowFixture(id: string): Record<string, unknown> {
  return { id, name: '', description: '', steps: [], edges: [], triggers: [], enabled: true };
}

/** A representable `backup`+`retention` Sicherung workflow, distinguishable
 * by id — used to prove entity A's data never carries across to entity B.
 * The builder's own stored shape: anything else is handed to the advanced
 * editor (review 2026-11-12 #30). */
function backupWorkflowFixture(id: string, label: string): Record<string, unknown> {
  return {
    id,
    name: `Sicherung ${label}`,
    description: '',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    triggers: [{ type: 'manual' }],
    steps: [
      {
        id: 'source-1',
        type: 'source',
        config: { path: `C:\\${label}` },
        retryCount: 0,
        retryDelayMs: 5000,
      },
      {
        id: 'backup-1',
        type: 'backup',
        config: {
          destDir: `D:\\${label}`,
          nameTemplate: `sicherung_${label}_%YYYY%MM%DD`,
          packed: true,
          format: '7z',
        },
        retryCount: 3,
        retryDelayMs: 5000,
      },
      {
        id: 'retention-1',
        type: 'retention',
        config: { destDir: `D:\\${label}`, keepCount: 3 },
        retryCount: 0,
        retryDelayMs: 5000,
      },
    ],
    edges: [
      { id: 'e1', from: 'source-1', to: 'backup-1', condition: 'always' },
      { id: 'e2', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
    ],
  };
}

/** Exposes `navigate` to the test so it can change route params on an
 * already-mounted `<App />` WITHOUT unmounting it — reproducing a deep link
 * (or any other in-app navigation) landing while the user is already on
 * job-editor for a different entity. */
function NavTrigger({
  onReady,
}: {
  onReady: (navigate: ReturnType<typeof useNavigation>['navigate']) => void;
}): null {
  const { navigate } = useNavigation();
  // In an effect, not the render body: exposing `navigate` to the test is a
  // side effect. `navigate` is stable, so this runs exactly once.
  useEffect(() => {
    onReady(navigate);
  }, [navigate, onReady]);
  return null;
}

vi.mock('./hooks/useWorkflowProgress.js', () => ({
  useWorkflowProgress: () => ({ handleEvent: vi.fn(), runs: new Map() }),
}));

// Mock matchMedia for AppShell responsive behaviour
function mockMatchMedia(matches = false) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

// Mock ResizeObserver needed by React Flow inside PipelineEditorPage
beforeEach(() => {
  mockMatchMedia(false);
  globalThis.ResizeObserver = class ResizeObserver {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  };
  // Restore the shared fetchWorkflow/delete mocks to their default
  // behaviour before every test, so one test overriding
  // `mockFetchWorkflow`'s implementation (or calling the delete mocks)
  // can't leak into the next.
  mockFetchWorkflow
    .mockReset()
    .mockImplementation((id: string) => Promise.resolve(emptyWorkflowFixture(id)));
  mockDeleteWorkflow.mockReset();
  mockDeleteJob.mockReset();
});

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('App', () => {
  it('renders the dashboard page by default', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="dashboard">
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    // DashboardPage renders a loading state first; just confirm no crash
    expect(screen.getByTestId('app-shell')).toBeInTheDocument();
  });

  it('renders the jobs page when navigated there', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="jobs">
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    expect(screen.getByTestId('app-shell')).toBeInTheDocument();
  });

  it('renders the SimpleJobBuilder for a new job (job-editor, no params)', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="job-editor">
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    expect(await screen.findByTestId('simple-job-builder')).toBeInTheDocument();
  });

  // Review 2026-11-12 #124: only the landing pages (Dashboard, Jobs) belong in
  // the entry chunk. Every other page is a lazy chunk, so a cold start does
  // not parse Settings, Logs, Undo … before the Dashboard can paint.
  it('loads every page but Dashboard and Jobs lazily', () => {
    const src = readFileSync(path.join(__dirname, 'App.tsx'), 'utf8');
    for (const page of [
      'LogsPage',
      'SettingsPage',
      'CompareViewPage',
      'UndoPage',
      'PhotoSyncPage',
      'UpdatePage',
      'HelpPage',
      'SimpleJobBuilderPage',
    ]) {
      expect(src, page).not.toMatch(new RegExp(`^import \\{[^}]*\\b${page}\\b`, 'm'));
      expect(src, page).toContain(`import('./pages/${page}.js')`);
    }
    expect(src).toMatch(/^import \{ DashboardPage \}/m);
    expect(src).toMatch(/^import \{ JobsPage \}/m);
  });

  it('renders the Pipeline editor lazily when advanced=1', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="job-editor" initialParams={{ advanced: '1' }}>
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
    });
  });

  // A Sicherung is stored as a workflow, and this builder is meant to be
  // able to reopen its own jobs — so a bare `workflowId` must no longer
  // force the advanced editor. SimpleJobBuilderPage loads the workflow
  // itself and hands off to the advanced editor only if the shape can't be
  // represented (see its own `legacy` tests for the representable case).
  it('renders the SimpleJobBuilder for a workflowId, not the advanced editor directly', async () => {
    render(
      <Wrapper>
        <NavigationProvider initialPage="job-editor" initialParams={{ workflowId: 'w1' }}>
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('simple-job-builder')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('pipeline-editor')).not.toBeInTheDocument();
  });

  it('still reaches the Pipeline editor for a workflowId when advanced=1 is explicit', async () => {
    render(
      <Wrapper>
        <NavigationProvider
          initialPage="job-editor"
          initialParams={{ workflowId: 'w1', advanced: '1' }}
        >
          <App />
        </NavigationProvider>
      </Wrapper>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
    });
  });

  // STABILITY fix round 4: without a `key` tied to the edited id,
  // `<SimpleJobBuilderPage />` was the SAME component instance across a
  // navigate() to a different id, so its state (a previous entity's loaded
  // form, its confirmed-load flag) survived into the new id instead of
  // being reset. A deep link — or any other in-app navigation — arriving
  // for a different job/workflow while job-editor was already open for one
  // reproduces exactly this. See SimpleJobBuilderPage.spec.tsx's
  // "refuses to save when the edited id changes without a remount" test
  // for the same race reproduced directly at that component's own level.
  it('remounts the builder (not the same stale instance) when the edited id changes without unmounting App', async () => {
    mockFetchWorkflow.mockImplementation((id: string) =>
      Promise.resolve(backupWorkflowFixture(id, id === 'wf-a' ? 'A' : 'B')),
    );
    let navigateFn: ReturnType<typeof useNavigation>['navigate'] = () => {
      throw new Error('navigate captured before NavTrigger mounted');
    };

    render(
      <Wrapper>
        <NavigationProvider initialPage="job-editor" initialParams={{ workflowId: 'wf-a' }}>
          <App />
          <NavTrigger onReady={(nav) => (navigateFn = nav)} />
        </NavigationProvider>
      </Wrapper>,
    );

    expect(await screen.findByTestId('simple-destination')).toHaveValue('D:\\A');

    // A navigate() to a DIFFERENT id lands while job-editor is still the
    // current page — the user never left this page first.
    act(() => {
      navigateFn('job-editor', { workflowId: 'wf-b' });
    });

    // Immediately after the id changes — before wf-b's own fetch has any
    // chance to resolve — entity A's data must not still be on screen
    // under wf-b's id. Without the `key`, this used to still show A's
    // already-loaded, already-confirmed form (aria-busy absent, the
    // destination field present and still reading "D:\A") instead of
    // going back through its own loading state for the new id.
    expect(screen.getByTestId('simple-job-builder')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('simple-destination')).not.toBeInTheDocument();

    // It resolves to B's own data once B's own fetch completes, and never
    // deleted anything as a side effect of the id swap itself.
    expect(await screen.findByTestId('simple-destination')).toHaveValue('D:\\B');
    expect(mockDeleteWorkflow).not.toHaveBeenCalled();
    expect(mockDeleteJob).not.toHaveBeenCalled();
  });
});

// Review 2026-11-12 #92: a deep link that STARTED the app was pushed once,
// before React had attached its listener, and was dropped — the app opened on
// the dashboard. The link is now fetched from the main process.
// Review 2026-11-12 #14: after the background prefetch, the first visit to
// a lazy page renders it at once — no "Lade …" skeleton, which React keeps on
// screen for at least 300 ms once it was committed.
describe('App — prefetched pages open without the skeleton (#14)', () => {
  it('opens Hilfe at once after the prefetch', async () => {
    await import('./pages/HelpPage.js'); // the chunk itself is warm already
    let navigateFn: ReturnType<typeof useNavigation>['navigate'] = () => {
      throw new Error('navigate captured before NavTrigger mounted');
    };
    render(
      <Wrapper>
        <NavigationProvider initialPage="dashboard">
          <App />
          <NavTrigger onReady={(nav) => (navigateFn = nav)} />
        </NavigationProvider>
      </Wrapper>,
    );
    // The prefetch runs 1.5 s after the first paint.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1_800));
    });
    act(() => {
      navigateFn('help');
    });
    expect(screen.getByTestId('page-help')).toBeInTheDocument();
    expect(document.querySelector('.sv-page-skeleton')).toBeNull();
  });
});

describe('App deep links', () => {
  function PageProbe() {
    const { currentPage, params } = useNavigation();
    return <div data-testid="page-probe">{`${currentPage}:${JSON.stringify(params)}`}</div>;
  }

  function renderApp() {
    return render(
      <Wrapper>
        <NavigationProvider initialPage="dashboard">
          <App />
          <PageProbe />
        </NavigationProvider>
      </Wrapper>,
    );
  }

  function stubDeepLink(pending: unknown[]) {
    const listeners = new Set<() => void>();
    const unsubscribe = vi.fn();
    const bridge = {
      consumePending: vi.fn(async () => pending.shift() ?? null),
      onNavigate: vi.fn((cb: () => void) => {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
          unsubscribe();
        };
      }),
    };
    const removeAllListeners = vi.fn();
    vi.stubGlobal('syncvault', { deepLink: bridge, removeAllListeners, on: vi.fn() });
    return { bridge, listeners, unsubscribe, removeAllListeners };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('opens the link that started the app, without any pushed event', async () => {
    stubDeepLink([{ action: 'jobs', params: {} }]);
    renderApp();
    await waitFor(() => expect(screen.getByTestId('page-probe')).toHaveTextContent('jobs:'));
  });

  // Dev builds run effects twice under StrictMode (effect, cleanup, effect).
  // The first fetch consumed the link in the main process and its answer was
  // dropped by the torn-down effect; the second got nothing.
  it('opens the start link under StrictMode as well', async () => {
    stubDeepLink([{ action: 'jobs', params: {} }]);
    render(
      <StrictMode>
        <Wrapper>
          <NavigationProvider initialPage="dashboard">
            <App />
            <PageProbe />
          </NavigationProvider>
        </Wrapper>
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByTestId('page-probe')).toHaveTextContent('jobs:'));
  });

  it('stays on the dashboard when nothing is pending', async () => {
    const { bridge } = stubDeepLink([]);
    renderApp();
    await waitFor(() => expect(bridge.consumePending).toHaveBeenCalled());
    expect(screen.getByTestId('page-probe')).toHaveTextContent('dashboard:');
  });

  it('a link pushed while the app runs is fetched and opened', async () => {
    const pending: unknown[] = [];
    const { listeners, bridge } = stubDeepLink(pending);
    renderApp();
    await waitFor(() => expect(bridge.consumePending).toHaveBeenCalledTimes(1));
    pending.push({ action: 'open/workflow', params: { id: 'wf-1' } });
    await act(async () => {
      for (const cb of listeners) cb();
    });
    await waitFor(() =>
      expect(screen.getByTestId('page-probe')).toHaveTextContent(
        'job-editor:{"workflowId":"wf-1"}',
      ),
    );
  });

  // Review 2026-11-12 #128: the red tray opens the Verlauf with the problem filter.
  it('opens the Verlauf with a whitelisted status filter', async () => {
    stubDeepLink([{ action: 'logs', params: { status: 'problems' } }]);
    renderApp();
    await waitFor(() =>
      expect(screen.getByTestId('page-probe')).toHaveTextContent('logs:{"status":"problems"}'),
    );
  });

  it('drops an unknown status value for the Verlauf', async () => {
    stubDeepLink([{ action: 'logs', params: { status: '<script>', other: 'x' } }]);
    renderApp();
    await waitFor(() => expect(screen.getByTestId('page-probe')).toHaveTextContent(/^logs:/));
    expect(screen.getByTestId('page-probe')).not.toHaveTextContent('script');
  });

  it('ignores a payload that is not a link', async () => {
    const { bridge } = stubDeepLink([{ action: 42 }]);
    renderApp();
    await waitFor(() => expect(bridge.consumePending).toHaveBeenCalled());
    expect(screen.getByTestId('page-probe')).toHaveTextContent('dashboard:');
  });

  it('unmounting removes only its own listener', async () => {
    const { unsubscribe, removeAllListeners, bridge } = stubDeepLink([]);
    const view = renderApp();
    await waitFor(() => expect(bridge.consumePending).toHaveBeenCalled());
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(removeAllListeners).not.toHaveBeenCalled();
  });
});
