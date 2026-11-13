// ---------------------------------------------------------------------------
// SyncVault — DashboardPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { SyncProgress } from '@syncvault/core';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider, useNavigation } from '../context/NavigationContext.js';
import { DashboardPage } from './DashboardPage.js';
import { reduceWorkflowEvent } from '../hooks/useWorkflowProgress.js';
import { formatDate } from '../utils/format.js';
import {
  createFakeWebSocket,
  FakeWebSocketProvider,
  type FakeWebSocket,
} from '../test-utils/fake-web-socket.js';

// ---------------------------------------------------------------------------
// Fake WebSocket — events go through the real useWebSocket/useServiceEvents
// ---------------------------------------------------------------------------

let socket: FakeWebSocket = createFakeWebSocket({ isConnected: false });

// ---------------------------------------------------------------------------
// Test wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <FakeWebSocketProvider socket={socket}>
        <NavigationProvider>{children}</NavigationProvider>
      </FakeWebSocketProvider>
    </I18nextProvider>
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DashboardPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket({ isConnected: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should render loading state initially', () => {
    // Mock fetch that never resolves (so component stays loading)
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

    render(<DashboardPage />, { wrapper: Wrapper });

    expect(screen.getByText(/Lade Dashboard/i)).toBeInTheDocument();
  });

  it('should render stats cards after loading', async () => {
    const jobs = [
      {
        id: '1',
        name: 'Test Backup',
        description: 'A test job',
        type: 'backup',
        source: { type: 'local', path: '/src' },
        destination: { type: 'local', path: '/dst' },
        triggers: [{ type: 'manual' }],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins',
          deleteOrphans: false,
        },
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    const runs = [
      {
        id: 'run-1',
        jobId: '1',
        status: 'success',
        startedAt: Date.now() - 60000,
        finishedAt: Date.now(),
        filesScanned: 100,
        filesCopied: 50,
        filesDeleted: 0,
        filesSkipped: 50,
        bytesTotal: 1024000,
        errorMessage: null,
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/workflows')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve([]),
          });
        }
        if (url.includes('/api/jobs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(jobs),
          });
        }
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(runs),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<DashboardPage />, { wrapper: Wrapper });

    // Wait for loading to finish
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();

    // Stats cards should show
    expect(screen.getByText('Aktivierte Jobs')).toBeInTheDocument();
    expect(screen.getByText('Probleme heute')).toBeInTheDocument();
    expect(screen.getByText('Heute kopiert')).toBeInTheDocument();

    // Activity feed should have a run (name appears in feed and quick-run)
    const backupEntries = screen.getAllByText('Test Backup');
    expect(backupEntries.length).toBeGreaterThan(0);
  });

  it('should render error state when service is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    render(<DashboardPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/SyncVault startet noch/i)).toBeInTheDocument();
  });

  // Review 2026-11-12 #99: embedded mode has no Windows service to start;
  // linked to the service, the text names it.
  it('names the Windows service only when the app is linked to it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    vi.stubGlobal('syncvault', { service: { getLink: vi.fn().mockResolvedValue('paired') } });

    render(<DashboardPage />, { wrapper: Wrapper });

    expect(await screen.findByText(/SyncVault-Dienst ist nicht erreichbar/)).toBeInTheDocument();
    expect(screen.queryByText(/SyncVault startet noch/)).not.toBeInTheDocument();
  });

  it('should render empty activity state', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      }),
    );

    render(<DashboardPage />, { wrapper: Wrapper });

    expect(await screen.findByText(/Keine aktuelle Aktivit/i)).toBeInTheDocument();
  });

  it('should have aria-live region for activity feed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      }),
    );

    render(<DashboardPage />, { wrapper: Wrapper });

    // Wait for content
    await screen.findByText('Dashboard');

    const liveFeed = document.querySelector('[aria-live="polite"]');
    expect(liveFeed).toBeInTheDocument();
  });

  it('should render next scheduled jobs widget when scheduled jobs exist', async () => {
    const scheduledJobs = [
      {
        id: 'j1',
        name: 'Scheduled Backup',
        description: 'Backs up docs daily',
        type: 'backup',
        source: { type: 'local', path: '/src' },
        destination: { type: 'local', path: '/dst' },
        triggers: [{ type: 'schedule', cron: '0 14 * * *' }],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins',
          deleteOrphans: false,
        },
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    const completedRuns = [
      {
        id: 'r1',
        jobId: 'j1',
        status: 'success',
        startedAt: Date.now() - 120000,
        finishedAt: Date.now() - 60000,
        filesScanned: 50,
        filesCopied: 10,
        filesDeleted: 0,
        filesSkipped: 40,
        bytesTotal: 500000,
        errorMessage: null,
        remainingPlan: null,
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/workflows'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        if (url.includes('/api/jobs'))
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(scheduledJobs),
          });
        if (url.includes('/api/runs'))
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(completedRuns),
          });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    expect(await screen.findByText('Nächste geplante Jobs')).toBeInTheDocument();
    expect(screen.getAllByText('Scheduled Backup').length).toBeGreaterThan(0);
  });

  it('should not render next-jobs widget when no scheduled jobs exist', async () => {
    const manualJobs = [
      {
        id: 'j1',
        name: 'Manual Job',
        description: '',
        type: 'backup',
        source: { type: 'local', path: '/src' },
        destination: { type: 'local', path: '/dst' },
        triggers: [{ type: 'manual' }],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins',
          deleteOrphans: false,
        },
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/workflows'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        if (url.includes('/api/jobs'))
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(manualJobs),
          });
        if (url.includes('/api/runs'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    expect(screen.queryByText('Nächste geplante Jobs')).not.toBeInTheDocument();
  });

  it('should show "Keine Schätzung" when job has no completed runs', async () => {
    const scheduledJobs = [
      {
        id: 'j1',
        name: 'New Job',
        description: 'Never ran before',
        type: 'backup',
        source: { type: 'local', path: '/src' },
        destination: { type: 'local', path: '/dst' },
        triggers: [{ type: 'schedule', cron: '0 14 * * *' }],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins',
          deleteOrphans: false,
        },
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/workflows'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        if (url.includes('/api/jobs'))
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(scheduledJobs),
          });
        if (url.includes('/api/runs'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    expect(await screen.findByText('Nächste geplante Jobs')).toBeInTheDocument();
    expect(screen.getByText('Keine Schätzung')).toBeInTheDocument();
  });

  it('should exclude disabled jobs from next-jobs widget', async () => {
    const scheduledJobs = [
      {
        id: 'j1',
        name: 'Disabled Job',
        description: '',
        type: 'backup',
        source: { type: 'local', path: '/src' },
        destination: { type: 'local', path: '/dst' },
        triggers: [{ type: 'schedule', cron: '0 14 * * *' }],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins',
          deleteOrphans: false,
        },
        enabled: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/workflows'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        if (url.includes('/api/jobs'))
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(scheduledJobs),
          });
        if (url.includes('/api/runs'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    expect(screen.queryByText('Nächste geplante Jobs')).not.toBeInTheDocument();
  });

  it('should show at most 3 jobs in the next-jobs widget', async () => {
    const makeJob = (id: string, name: string, cron: string) => ({
      id,
      name,
      description: '',
      type: 'backup',
      source: { type: 'local', path: '/src' },
      destination: { type: 'local', path: '/dst' },
      triggers: [{ type: 'schedule', cron }],
      filters: {},
      options: {
        conflictStrategy: 'newer-wins',
        deleteOrphans: false,
      },
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const manyJobs = [
      makeJob('j1', 'Job A', '0 10 * * *'),
      makeJob('j2', 'Job B', '0 11 * * *'),
      makeJob('j3', 'Job C', '0 12 * * *'),
      makeJob('j4', 'Job D', '0 13 * * *'),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/workflows'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        if (url.includes('/api/jobs'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(manyJobs) });
        if (url.includes('/api/runs'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Nächste geplante Jobs');
    const cards = document.querySelectorAll('.sv-next-job-card');
    expect(cards.length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// A failed "run now" must be visible
// ---------------------------------------------------------------------------
// `handleQuickRun` used to catch and do nothing behind a `// TODO: toast
// notification`. The user pressed Run on a backup job, the call failed, the
// card looked exactly as before, and they walked away believing a backup was
// running. For a backup tool that is the failure mode the product ranks worst.
describe('DashboardPage — a failed quick run is announced', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows an error when starting a run fails, and lets the user dismiss it', async () => {
    const user = userEvent.setup();
    const jobs = [
      {
        id: 'job-1',
        name: 'Nightly',
        type: 'backup',
        source: { type: 'local', path: '/src' },
        destination: { type: 'local', path: '/dst' },
        triggers: [{ type: 'manual' }],
        filters: {},
        options: {
          conflictStrategy: 'newer-wins',
          deleteOrphans: false,
        },
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    // Loads fine; only the run POST fails — otherwise the page renders its
    // service-unavailable state and there is no Run button to press.
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && /\/run$/.test(String(url))) {
          return Promise.reject(new Error('ECONNREFUSED'));
        }
        const payload =
          String(url).includes('/api/jobs') && !String(url).includes('/api/runs') ? jobs : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );

    render(<DashboardPage />, { wrapper: Wrapper });

    const runButton = await screen.findByRole('button', { name: /Starten: Nightly/i });
    await user.click(runButton);

    const alert = await screen.findByTestId('dashboard-run-error');
    expect(alert).toBeInTheDocument();
    expect(alert.textContent).toMatch(/nicht gestartet/i);

    // Dismissible — an alert that cannot be cleared becomes furniture.
    await user.click(screen.getByRole('button', { name: /Schließen/i }));
    expect(screen.queryByTestId('dashboard-run-error')).not.toBeInTheDocument();
  });
});

// Review 2026-11-12 #37: a double click on "Starten" sends one start.
describe('DashboardPage — a double click starts once (#37)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('two quick clicks call the run endpoint once', async () => {
    let release: () => void = () => undefined;
    const posts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && /\/run$/.test(String(url))) {
          posts.push(String(url));
          return new Promise((resolve) => {
            release = () =>
              resolve({ ok: true, status: 200, json: () => Promise.resolve({ runId: 'r' }) });
          });
        }
        const payload =
          String(url).includes('/api/jobs') && !String(url).includes('/api/runs')
            ? [uxJob({ name: 'Nightly' })]
            : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    const runButton = await screen.findByRole('button', { name: /Starten: Nightly/i });
    fireEvent.click(runButton);
    fireEvent.click(runButton);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(runButton).toBeDisabled();
    act(() => release());
    await new Promise((r) => setTimeout(r, 20));
    expect(posts).toHaveLength(1);
  });

  // Review of fix run 4: on 127.0.0.1 the POST answers in a few ms — much
  // less than the gap of a double click. "Starten" must stay disabled until
  // the run is seen running (or a fallback passes), not just until the reply.
  it('a second click after an immediate reply does not start again', async () => {
    const posts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && /\/run$/.test(String(url))) {
          posts.push(String(url));
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ runId: 'r' }),
          });
        }
        const payload =
          String(url).includes('/api/jobs') && !String(url).includes('/api/runs')
            ? [uxJob({ name: 'Nightly' })]
            : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    const runButton = await screen.findByRole('button', { name: /Starten: Nightly/i });
    fireEvent.click(runButton);
    await waitFor(() => expect(posts).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    fireEvent.click(runButton);
    await new Promise((r) => setTimeout(r, 20));
    expect(posts).toHaveLength(1);
    expect(runButton).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// APP-5 / APP-14 / APP-15 — live refresh behaviour
// ---------------------------------------------------------------------------

describe('DashboardPage — live refresh', () => {
  const job = {
    id: 'job-1',
    name: 'Nightly',
    type: 'backup',
    source: { type: 'local', path: '/src' },
    destination: { type: 'local', path: '/dst' },
    triggers: [{ type: 'manual' }],
    filters: {},
    options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const workflow = {
    id: 'wf-1',
    name: 'Fotos sichern',
    description: '',
    steps: [],
    edges: [],
    triggers: [],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const wfRun = {
    id: 'run-wf',
    jobId: 'wf-1',
    status: 'success',
    startedAt: Date.now() - 1000,
    finishedAt: Date.now(),
    filesScanned: 1,
    filesCopied: 1,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 1,
    errorMessage: null,
  };

  function stubApi(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((url: string) => {
      const u = String(url);
      const payload = u.includes('/api/workflows')
        ? [workflow]
        : u.includes('/api/runs')
          ? [wfRun]
          : u.includes('/api/jobs')
            ? [job]
            : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function runsFetches(fetchMock: ReturnType<typeof vi.fn>): number {
    return fetchMock.mock.calls.filter(([u]) => /\/api\/runs(\?|$)/.test(String(u))).length;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket({ isConnected: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refreshes on job:error, not only on job:finished (APP-5)', async () => {
    const fetchMock = stubApi();
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const before = runsFetches(fetchMock);

    socket.emit({ type: 'job:error', payload: { runId: 'r', jobId: 'job-1', error: 'x' } });

    await vi.waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 1));
  });

  it('a background refresh keeps the page (and the live log) mounted (APP-14)', async () => {
    const fetchMock = stubApi();
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const before = runsFetches(fetchMock);

    socket.emit({ type: 'job:started', payload: { runId: 'r', jobId: 'job-1' } });

    // The full-page spinner replaced everything — the LogConsole unmounted
    // and lost the very line the event had just added.
    expect(screen.queryByText(/Lade Dashboard/i)).not.toBeInTheDocument();
    expect(screen.getAllByTestId('log-line')).toHaveLength(1);
    await vi.waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 1));
    expect(screen.getAllByTestId('log-line')).toHaveLength(1);
  });

  it('the live log listens from the commit that shows the dashboard (APP-14)', async () => {
    const fetchMock = stubApi();
    // Continue in the microtask right after the commit that puts the page on
    // screen. `findByText` resumes only after a trailing timer, which fires
    // either side of React's passive-effect flush depending on host load —
    // so the test above lost its log line in the loaded full gate while the
    // log was on screen but not yet subscribed.
    const onScreen = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (document.querySelector('[data-testid="page-dashboard"]')) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    await onScreen;
    const before = runsFetches(fetchMock);

    socket.emit({ type: 'job:started', payload: { runId: 'r', jobId: 'job-1' } });

    expect(screen.getAllByTestId('log-line')).toHaveLength(1);
    await vi.waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 1));
    expect(screen.getAllByTestId('log-line')).toHaveLength(1);
  });

  // Review 2026-11-12 #58: each event started its own 4-request reload.
  it('merges the events of one moment into one reload', async () => {
    const fetchMock = stubApi();
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const before = runsFetches(fetchMock);

    socket.emit(
      { type: 'job:started', payload: { runId: 'r', jobId: 'job-1' } },
      { type: 'job:finished', payload: { runId: 'r', jobId: 'job-1', status: 'success' } },
      { type: 'job:skipped', payload: { jobId: 'job-1', reason: 'already-running' } },
      { type: 'job:error', payload: { runId: 'r2', jobId: 'job-1', error: 'x' } },
    );

    await vi.waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 1));
    await new Promise((r) => setTimeout(r, 600));
    expect(runsFetches(fetchMock)).toBe(before + 1);
  });

  it('retries a refresh the service refused (429) until the final state lands', async () => {
    let refuse = false;
    let status = 'success';
    const fetchMock = vi.fn((url: string) => {
      const u = String(url);
      if (u.includes('/api/runs') && refuse) {
        refuse = false;
        return Promise.resolve({
          ok: false,
          status: 429,
          text: () => Promise.resolve(JSON.stringify({ error: 'Too Many Requests' })),
        });
      }
      const payload = u.includes('/api/workflows')
        ? [workflow]
        : u.includes('/api/runs')
          ? [{ ...wfRun, status }]
          : u.includes('/api/jobs')
            ? [job]
            : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const feed = screen.getByRole('list', { name: /Aktivität|Letzte/i });
    expect(feed.textContent).not.toMatch(/Fehler/);

    refuse = true;
    status = 'error';
    vi.useFakeTimers();
    try {
      socket.emit({
        type: 'workflow:finished',
        payload: {
          workflowId: 'wf-1',
          runId: 'run-wf',
          status: 'error',
          cancelled: false,
          summary: {
            runId: 'run-wf',
            workflowId: 'wf-1',
            success: false,
            durationMs: 1,
            filesScanned: 0,
            filesCopied: 0,
            bytesTransferred: 0,
            throughputBytes: 0,
            errors: 1,
            skipped: 0,
            stepResults: [],
          },
        },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(feed.textContent).toMatch(/Fehler/));
  });

  // Review 2026-11-12 #43: a run that ended during a connection gap stayed
  // "running" (Start disabled) — nothing reloaded on the reconnect.
  it('reloads on the connect snapshot: a Sicherung that ended meanwhile can start again', async () => {
    let status = 'running';
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows')
          ? [workflow]
          : u.includes('/api/runs')
            ? [{ ...wfRun, status, finishedAt: null }]
            : u.includes('/api/jobs')
              ? [job]
              : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    const start = await screen.findByRole('button', { name: /Starten: Fotos sichern/ });
    expect(start).toBeDisabled();

    status = 'error';
    socket.emit({ type: 'service:status', payload: { running: true, activeJobs: [] } });

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Starten: Fotos sichern/ })).toBeEnabled(),
    );
  });

  it('names Sicherung (workflow) runs in the activity feed (APP-15)', async () => {
    stubApi();
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const feed = screen.getByRole('list', { name: /Aktivität|Letzte/i });
    expect(feed.textContent).toContain('Fotos sichern');
    expect(feed.textContent).not.toContain('Unbekannt');
  });
});

// 0.10.4 §A.4 — the Sicherung rows were hard-wired to "idle" and "—"
// ---------------------------------------------------------------------------

describe('DashboardPage — Sicherung rows use their real last run (0.10.4)', () => {
  const workflow = {
    id: 'wf-1',
    name: 'Fotos sichern',
    description: '',
    steps: [],
    edges: [],
    triggers: [],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const failedRun = {
    id: 'run-wf',
    jobId: 'wf-1',
    kind: 'workflow',
    status: 'error',
    startedAt: Date.now() - 1000,
    finishedAt: Date.now(),
    filesScanned: 2,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 0,
    errorMessage: 'Source folder is not available',
    remainingPlan: null,
  };

  function stub(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((url: string) => {
      const u = String(url);
      const payload = u.includes('/api/workflows')
        ? [workflow]
        : u.includes('/api/runs')
          ? [failedRun]
          : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket({ isConnected: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the status, the date and the log of the last Sicherung run', async () => {
    stub();
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');

    const list = screen.getByRole('list', { name: 'Jobs' });
    const row = within(list).getByText('Fotos sichern').closest('li');
    if (!row) throw new Error('Sicherung row missing');
    expect(row.querySelector('.sv-status-dot--error')).not.toBeNull();
    expect(row.querySelector('.sv-dashboard-job__last-run')?.textContent).not.toBe('—');
    expect(within(row).getByRole('button', { name: /^Ausführungslog/ })).toBeInTheDocument();

    // …and the failed Sicherung counts on the "Probleme heute" card.
    const errorsCard = screen.getByText('Probleme heute').closest('.sv-stats-card');
    expect(errorsCard?.querySelector('.sv-stats-card__value')?.textContent).toBe('1');
  });

  it('keeps a failed Sicherung visible when 200 newer job runs fill /api/runs', async () => {
    const newer = Array.from({ length: 200 }, (_, i) => ({
      ...failedRun,
      id: `job-run-${i}`,
      jobId: 'job-x',
      kind: 'job',
      status: 'success',
      errorMessage: null,
      startedAt: Date.now() - i,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows')
          ? [workflow]
          : u.includes('/api/runs/latest')
            ? [failedRun]
            : u.includes('/api/runs')
              ? newer
              : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const row = within(screen.getByRole('list', { name: 'Jobs' }))
      .getByText('Fotos sichern')
      .closest('li');
    await vi.waitFor(() => expect(row?.querySelector('.sv-status-dot--error')).not.toBeNull());
  });

  // Final review I-5: a trigger that lands during a long run writes a skipped
  // row with a NEWER startedAt. It must never stand in for the run itself.
  function stubRuns(list: unknown[], latest: unknown[]): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows')
          ? [workflow]
          : u.includes('/api/runs/latest')
            ? latest
            : u.includes('/api/runs')
              ? list
              : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
  }
  const skippedRun = {
    ...failedRun,
    id: 'run-skipped',
    status: 'skipped',
    startedAt: Date.now() - 10,
    finishedAt: Date.now() - 10,
    errorMessage: 'Sicherung läuft bereits',
  };

  it('keeps a failed Sicherung red when a later skipped row heads the run list', async () => {
    // Worst case: even /api/runs/latest names the skipped row.
    stubRuns([skippedRun, failedRun], [skippedRun]);
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const row = within(screen.getByRole('list', { name: 'Jobs' }))
      .getByText('Fotos sichern')
      .closest('li');
    await vi.waitFor(() => expect(row?.querySelector('.sv-status-dot--error')).not.toBeNull());
    expect(row?.querySelector('.sv-status-dot--skipped')).toBeNull();
  });

  it('keeps "Starten" disabled for a running Sicherung while triggers are skipped', async () => {
    const running = {
      ...failedRun,
      id: 'run-running',
      status: 'running',
      finishedAt: null,
      errorMessage: null,
    };
    stubRuns([skippedRun, running], [skippedRun]);
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const button = await screen.findByRole('button', { name: 'Starten: Fotos sichern' });
    await vi.waitFor(() => expect(button).toBeDisabled());
  });

  it('refreshes when a Sicherung finishes', async () => {
    const fetchMock = stub();
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const runsFetches = (): number =>
      fetchMock.mock.calls.filter(([u]) => /\/api\/runs(\?|$)/.test(String(u))).length;
    const before = runsFetches();

    socket.emit({
      type: 'workflow:finished',
      payload: {
        workflowId: 'wf-1',
        runId: 'run-wf',
        status: 'error',
        cancelled: false,
        summary: {
          runId: 'run-wf',
          workflowId: 'wf-1',
          success: false,
          durationMs: 5,
          filesScanned: 2,
          filesCopied: 0,
          bytesTransferred: 0,
          errors: 1,
          skipped: 0,
          stepResults: [],
          throughputBytes: 0,
        },
      },
    });

    await vi.waitFor(() => expect(runsFetches()).toBe(before + 1));
  });
});

/** Shows where the dashboard navigated to. */
function NavProbe(): React.JSX.Element {
  const { currentPage, params } = useNavigation();
  return <div data-testid="nav">{`${currentPage}:${params['filter'] ?? ''}`}</div>;
}

describe('Dashboard 0.10.4 — running Sicherungen and clickable stat cards', () => {
  const workflow = {
    id: 'wf-1',
    name: 'Fotos sichern',
    description: '',
    steps: [
      { id: 's1', type: 'source', config: { path: '/src' }, position: { x: 0, y: 0 } },
      { id: 'b1', type: 'backup', config: { format: '7z' }, position: { x: 0, y: 0 } },
    ],
    edges: [{ id: 'e1', source: 's1', target: 'b1' }],
    triggers: [],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };

  beforeEach(() => {
    socket = createFakeWebSocket({ isConnected: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubApi(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows') ? [workflow] : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
  }

  it('calls the enabled-jobs card "Aktivierte Jobs" and opens the Jobs page filtered to them', async () => {
    stubApi();
    render(
      <>
        <DashboardPage />
        <NavProbe />
      </>,
      { wrapper: Wrapper },
    );
    const card = await screen.findByRole('button', { name: /Aktivierte Jobs/ });
    expect(card).toHaveTextContent('1');
    fireEvent.click(card);
    expect(screen.getByTestId('nav')).toHaveTextContent('jobs:active');
  });

  it('counts a running Sicherung under "Läuft gerade" and shows it in the running section', async () => {
    stubApi();
    // The fake socket serves a static workflowRuns map, so the run is built
    // with the real reducer from the real event.
    const workflowRuns = reduceWorkflowEvent(new Map(), {
      type: 'step:started',
      payload: {
        runId: 'run-1',
        workflowId: 'wf-1',
        stepId: 'b1',
        stepType: 'backup',
        stepIndex: 1,
        totalSteps: 2,
      },
    });
    socket = createFakeWebSocket({ isConnected: true, workflowRuns });
    render(<DashboardPage />, { wrapper: Wrapper });

    const runningCard = await screen.findByRole('button', { name: /Läuft gerade/ });
    expect(runningCard).toHaveTextContent('1');
    const section = document.getElementById('sv-running-section');
    expect(section).not.toBeNull();
    expect(within(section as HTMLElement).getByText('Fotos sichern')).toBeInTheDocument();
    expect(within(section as HTMLElement).getByTestId('running-job-row-wf-1')).toBeInTheDocument();
    expect(within(section as HTMLElement).queryByTestId(/^workflow-live-/)).toBeNull();
  });

  it('lists a running sync job and a running Sicherung as two rows in one list', async () => {
    stubApi();
    const workflowRuns = reduceWorkflowEvent(new Map(), {
      type: 'step:started',
      payload: {
        runId: 'run-1',
        workflowId: 'wf-1',
        stepId: 'b1',
        stepType: 'backup',
        stepIndex: 1,
        totalSteps: 2,
      },
    });
    const jobProgress = new Map([
      [
        'run-sync',
        {
          runId: 'run-sync',
          jobId: 'job-1',
          filesCopied: 1,
          filesTotal: 4,
          bytesCopied: 100,
          bytesTotal: 400,
          currentFile: 'a.txt',
          bytesPerSecond: 50,
        },
      ],
    ]);
    socket = createFakeWebSocket({ isConnected: true, workflowRuns, jobProgress });
    render(<DashboardPage />, { wrapper: Wrapper });
    const section = await waitFor(() => {
      const el = document.getElementById('sv-running-section');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(within(section).getAllByTestId(/^running-job-row-/)).toHaveLength(2);
    expect(within(section).getByTestId('running-announce')).toHaveTextContent('Laufende Jobs: 2');
    expect(within(section).getByTestId('running-job-row-wf-1')).toBeInTheDocument();
    expect(within(section).getByTestId('running-job-row-run-sync')).toBeInTheDocument();
    expect(within(section).queryByTestId(/^workflow-live-/)).toBeNull();
    expect(await screen.findByRole('button', { name: /Läuft gerade/ })).toHaveTextContent('2');
  });

  it("times a running Sicherung's Ø from its run row, not from when the renderer first heard it", async () => {
    const runRow = {
      id: 'run-1',
      jobId: 'wf-1',
      kind: 'workflow',
      status: 'running',
      startedAt: Date.now() - 600_000, // the run started 10 min ago
      finishedAt: null,
      filesScanned: 0,
      filesCopied: 0,
      filesDeleted: 0,
      filesSkipped: 0,
      bytesTotal: 0,
      errorMessage: null,
      remainingPlan: null,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows')
          ? [workflow]
          : u.includes('/api/runs')
            ? [runRow]
            : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    // The renderer hears the run only now: its tracker clock starts now.
    const started = reduceWorkflowEvent(new Map(), {
      type: 'step:started',
      payload: {
        runId: 'run-1',
        workflowId: 'wf-1',
        stepId: 'b1',
        stepType: 'backup',
        stepIndex: 1,
        totalSteps: 2,
      },
    });
    const workflowRuns = reduceWorkflowEvent(started, {
      type: 'step:progress',
      payload: {
        runId: 'run-1',
        stepId: 'b1',
        filesCopied: 1,
        filesTotal: 1,
        currentFile: '',
        phase: 'copy',
        bytesDone: 1,
        bytesTotal: 2,
        runBytes: 610 * 1024 * 1024,
      },
    });
    socket = createFakeWebSocket({ isConnected: true, workflowRuns });
    render(<DashboardPage />, { wrapper: Wrapper });

    // 610 MiB over the run's ~10 minutes: 1.0 MB/s. Timed from first-heard it
    // would read hundreds of MB/s — or nothing.
    await waitFor(() =>
      expect(screen.getByTestId('running-job-avg-wf-1')).toHaveTextContent('1,0 MB/s'),
    );
  });

  // Review 2026-11-12 #46: the run row says Cancelled at once; the row in
  // the running section must not keep reading as a normal run.
  it('names a running Sicherung whose run row is already cancelled as "being cancelled"', async () => {
    const runRow = {
      id: 'run-1',
      jobId: 'wf-1',
      kind: 'workflow',
      status: 'cancelled',
      startedAt: Date.now() - 60_000,
      finishedAt: Date.now(),
      filesScanned: 0,
      filesCopied: 0,
      filesDeleted: 0,
      filesSkipped: 0,
      bytesTotal: 0,
      errorMessage: null,
      remainingPlan: null,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows')
          ? [workflow]
          : u.includes('/api/runs')
            ? [runRow]
            : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    const workflowRuns = reduceWorkflowEvent(new Map(), {
      type: 'step:started',
      payload: {
        runId: 'run-1',
        workflowId: 'wf-1',
        stepId: 'b1',
        stepType: 'backup',
        stepIndex: 1,
        totalSteps: 2,
      },
    });
    socket = createFakeWebSocket({ isConnected: true, workflowRuns });
    render(<DashboardPage />, { wrapper: Wrapper });
    const row = await screen.findByTestId('running-job-row-wf-1');
    await waitFor(() => expect(row).toHaveTextContent('Wird abgebrochen'));
  });

  // Review 2026-11-12 #42: the Jobs list below kept the previous run's dot
  // and an enabled "Jetzt starten" for a Sicherung that was running.
  it('the Sicherung row follows the live run: running dot, start disabled', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows')
          ? [workflow]
          : u.includes('/api/runs')
            ? [
                {
                  id: 'run-0',
                  jobId: 'wf-1',
                  kind: 'workflow',
                  status: 'success',
                  startedAt: Date.now() - 86_400_000,
                  finishedAt: Date.now() - 86_000_000,
                  filesScanned: 1,
                  filesCopied: 1,
                  filesDeleted: 0,
                  filesSkipped: 0,
                  bytesTotal: 1,
                  errorMessage: null,
                  remainingPlan: null,
                },
              ]
            : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    const workflowRuns = reduceWorkflowEvent(new Map(), {
      type: 'step:started',
      payload: {
        runId: 'run-2',
        workflowId: 'wf-1',
        stepId: 's1',
        stepType: 'source',
        stepIndex: 0,
        totalSteps: 2,
      },
    });
    socket = createFakeWebSocket({ isConnected: true, workflowRuns });
    render(<DashboardPage />, { wrapper: Wrapper });
    const start = await screen.findByRole('button', { name: /Starten: Fotos sichern/ });
    expect(start).toBeDisabled();
    const row = start.closest('li');
    expect(row?.querySelector('.sv-status-dot--running')).not.toBeNull();
  });

  it('reloads once when a Sicherung run is first heard of, not per step', async () => {
    const fetchMock = vi.fn((url: string) => {
      const u = String(url);
      const payload = u.includes('/api/workflows') ? [workflow] : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    });
    vi.stubGlobal('fetch', fetchMock);
    socket = createFakeWebSocket({ isConnected: true });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Starten: Fotos sichern/ });
    const runsFetches = (): number =>
      fetchMock.mock.calls.filter(([u]) => /\/api\/runs(\?|$)/.test(String(u))).length;
    const before = runsFetches();
    const started = (stepId: string, stepIndex: number) =>
      ({
        type: 'step:started',
        payload: {
          runId: 'run-2',
          workflowId: 'wf-1',
          stepId,
          stepType: 'source',
          stepIndex,
          totalSteps: 2,
        },
      }) as const;

    socket.emit(started('s1', 0));
    await waitFor(() => expect(runsFetches()).toBe(before + 1));
    socket.emit(started('b1', 1));
    await new Promise((r) => setTimeout(r, 600));
    expect(runsFetches()).toBe(before + 1);
  });

  it('a start of a Sicherung that already runs says so, not "service unreachable"', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST' && /\/run$/.test(u)) {
          return Promise.resolve({
            ok: false,
            status: 409,
            text: () =>
              Promise.resolve(
                JSON.stringify({ error: 'Workflow is already running', code: 'ALREADY_RUNNING' }),
              ),
          });
        }
        const payload = u.includes('/api/workflows') ? [workflow] : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByRole('button', { name: /Starten: Fotos sichern/ }));
    const alert = await screen.findByTestId('dashboard-run-error');
    expect(alert.textContent).toMatch(/läuft gerade schon/);
    expect(alert.textContent).not.toMatch(/Dienst erreichbar/);
  });

  it('shows 0 under "Läuft gerade" while nothing runs', async () => {
    stubApi();
    render(<DashboardPage />, { wrapper: Wrapper });
    const runningCard = await screen.findByRole('button', { name: /Läuft gerade/ });
    expect(runningCard).toHaveTextContent('0');
    expect(document.getElementById('sv-running-section')).toBeNull();
  });

  it('opens the Jobs page from "Läuft gerade" when nothing runs', async () => {
    stubApi();
    render(
      <>
        <DashboardPage />
        <NavProbe />
      </>,
      { wrapper: Wrapper },
    );
    fireEvent.click(await screen.findByRole('button', { name: /Läuft gerade/ }));
    expect(screen.getByTestId('nav')).toHaveTextContent('jobs:');
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #41 — a sync job running before its first progress sample
// ---------------------------------------------------------------------------

describe('DashboardPage — running sync job without a progress sample (#41)', () => {
  const job = {
    id: 'j1',
    name: 'Nightly',
    type: 'backup',
    source: { type: 'local', path: '/src' },
    destination: { type: 'local', path: '/dst' },
    triggers: [{ type: 'manual' }],
    filters: {},
    options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const runRow = (status: string): Record<string, unknown> => ({
    id: 'run-1',
    jobId: 'j1',
    kind: 'job',
    status,
    startedAt: Date.now() - 30_000,
    finishedAt: null,
    filesScanned: 0,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 0,
    errorMessage: null,
    remainingPlan: null,
  });

  function stub(state: { status: string }): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/runs')
          ? [runRow(state.status)]
          : u.includes('/api/workflows')
            ? []
            : u.includes('/api/jobs')
              ? [job]
              : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists the run as preparing, counts it and disables its start', async () => {
    stub({ status: 'running' });
    socket = createFakeWebSocket({ isConnected: true });
    render(<DashboardPage />, { wrapper: Wrapper });
    const row = await screen.findByTestId('running-job-row-run-1');
    expect(row).toHaveTextContent('Vorbereiten');
    const bar = within(row).getByRole('progressbar');
    expect(bar).not.toHaveAttribute('aria-valuenow');
    expect(screen.getByRole('button', { name: /Läuft gerade/ })).toHaveTextContent('1');
    expect(screen.getByRole('button', { name: /Starten: Nightly/ })).toBeDisabled();
  });

  it('shows the run once when its progress sample is there', async () => {
    stub({ status: 'running' });
    socket = createFakeWebSocket({
      isConnected: true,
      jobProgress: new Map([
        [
          'run-1',
          {
            runId: 'run-1',
            currentFile: 'a.txt',
            filesTotal: 4,
            filesCopied: 1,
            bytesTotal: 100,
            bytesCopied: 25,
            bytesPerSecond: 0,
          },
        ],
      ]),
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    const section = await waitFor(() => {
      const el = document.getElementById('sv-running-section');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    await waitFor(() =>
      expect(within(section).getAllByTestId(/^running-job-row-/)).toHaveLength(1),
    );
    expect(within(section).getByTestId('running-job-row-run-1')).not.toHaveTextContent(
      'Vorbereiten',
    );
    expect(screen.getByRole('button', { name: /Läuft gerade/ })).toHaveTextContent('1');
  });

  it('drops the row when the run row is no longer running', async () => {
    const state = { status: 'running' };
    stub(state);
    socket = createFakeWebSocket({ isConnected: true });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByTestId('running-job-row-run-1');
    state.status = 'success';
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'j1', status: 'success' },
    });
    await waitFor(() => expect(screen.queryByTestId('running-job-row-run-1')).toBeNull());
    expect(screen.getByRole('button', { name: /Läuft gerade/ })).toHaveTextContent('0');
  });

  // Review of #41: the run list is reloaded only after the event (250 ms, or
  // later on a 429). Until then the row still says "running" — the run must
  // not come back as "preparing" in between.
  it.each([
    ['job:finished', { runId: 'run-1', jobId: 'j1', status: 'success' }],
    ['job:error', { runId: 'run-1', jobId: 'j1', error: 'boom' }],
    ['job:paused', { runId: 'run-1', jobId: 'j1' }],
  ] as const)('drops the row on %s before the run list is reloaded', async (type, payload) => {
    stub({ status: 'running' });
    socket = createFakeWebSocket({ isConnected: true });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByTestId('running-job-row-run-1');
    socket.emit({ type, payload } as never);
    expect(screen.queryByTestId('running-job-row-run-1')).toBeNull();
    expect(screen.getByRole('button', { name: /Läuft gerade/ })).toHaveTextContent('0');
    expect(screen.getByRole('button', { name: /Starten: Nightly/ })).not.toBeDisabled();
  });

  it('a resumed run is listed as preparing again', async () => {
    stub({ status: 'running' });
    socket = createFakeWebSocket({ isConnected: true });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByTestId('running-job-row-run-1');
    socket.emit({ type: 'job:paused', payload: { runId: 'run-1', jobId: 'j1' } });
    expect(screen.queryByTestId('running-job-row-run-1')).toBeNull();
    socket.emit({ type: 'job:resumed', payload: { runId: 'run-1', jobId: 'j1' } });
    expect(screen.getByTestId('running-job-row-run-1')).toHaveTextContent('Vorbereiten');
  });

  // Review 2026-11-12 #118: a settled id was kept for the whole session. Once
  // the reload shows the run ended, the id is dropped — a later reload that
  // shows the same run running again lists it as preparing.
  it('forgets a settled run once the reload shows it ended', async () => {
    const state = { status: 'running' };
    stub(state);
    const runListLoads = (): number =>
      vi.mocked(fetch).mock.calls.filter(([u]) => typeof u === 'string' && u.includes('/api/runs?'))
        .length;
    socket = createFakeWebSocket({ isConnected: true });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByTestId('running-job-row-run-1');
    state.status = 'success';
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'run-1', jobId: 'j1', status: 'success' },
    });
    await waitFor(() => expect(runListLoads()).toBe(2));
    // The row is Success now; another reload shows it running again.
    state.status = 'running';
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'other-run', jobId: 'j-other', status: 'success' },
    });
    // #17: two reloads keep a gap of at least 2 s.
    await waitFor(() => expect(runListLoads()).toBe(3), { timeout: 3_500 });
    expect(await screen.findByTestId('running-job-row-run-1')).toHaveTextContent('Vorbereiten');
  });

  it('lists no run as preparing while the service link is down', async () => {
    stub({ status: 'running' });
    socket = createFakeWebSocket({ isConnected: false });
    render(<DashboardPage />, { wrapper: Wrapper });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Starten: Nightly/ })).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('running-job-row-run-1')).toBeNull();
    expect(screen.getByRole('button', { name: /Läuft gerade/ })).toHaveTextContent('0');
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #56 — Stop from the running section
// ---------------------------------------------------------------------------

describe('DashboardPage — Stop in the running section (#56)', () => {
  const workflow = {
    id: 'wf-1',
    name: 'Fotos sichern',
    description: '',
    steps: [
      { id: 'b1', type: 'backup', config: { format: 'zip' }, retryCount: 0, retryDelayMs: 0 },
    ],
    edges: [],
    triggers: [],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const job = {
    id: 'j1',
    name: 'Praxisdaten',
    description: '',
    type: 'sync-one',
    source: { type: 'local', path: '/src' },
    destination: { type: 'local', path: '/dst' },
    triggers: [{ type: 'manual' }],
    filters: {},
    options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const runRow = {
    id: 'r1',
    jobId: 'j1',
    kind: 'job',
    status: 'running',
    startedAt: Date.now() - 5000,
    finishedAt: null,
    filesScanned: 0,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 0,
    errorMessage: null,
  };
  const progress = (runId: string): SyncProgress => ({
    runId,
    filesCopied: 1,
    filesTotal: 4,
    bytesCopied: 100,
    bytesTotal: 400,
    currentFile: 'a.txt',
    bytesPerSecond: 50,
  });

  let cancels: string[] = [];
  let cancelAnswer: () => Promise<unknown> = () =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });

  function stubApi(runs: unknown[]): void {
    cancels = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST' && u.endsWith('/cancel')) {
          cancels.push(u);
          return cancelAnswer();
        }
        const payload = u.includes('/api/workflows')
          ? [workflow]
          : u.includes('/api/jobs')
            ? [job]
            : u.includes('/api/runs')
              ? runs
              : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
  }

  function runningSicherung(): ReturnType<typeof reduceWorkflowEvent> {
    return reduceWorkflowEvent(new Map(), {
      type: 'step:started',
      payload: {
        runId: 'wr1',
        workflowId: 'wf-1',
        stepId: 'b1',
        stepType: 'backup',
        stepIndex: 0,
        totalSteps: 1,
      },
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    cancelAnswer = () =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
  });

  // Review 2026-11-12 #88: a long run pushed out of the newest-200 list by a
  // busy watcher job is still resolved through the per-owner latest run.
  it('resolves a live run outside the run list through the latest runs (#88)', async () => {
    const others = Array.from({ length: 200 }, (_u, i) => ({
      ...runRow,
      id: `other-${i}`,
      jobId: 'someone-else',
      status: 'success',
      finishedAt: Date.now(),
    }));
    cancels = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST' && u.endsWith('/cancel')) {
          cancels.push(u);
          return cancelAnswer();
        }
        const payload = u.includes('/api/workflows')
          ? []
          : u.includes('/api/runs/latest')
            ? [{ ...runRow, id: 'r-long' }]
            : u.includes('/api/runs')
              ? others
              : u.includes('/api/jobs')
                ? [job]
                : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    socket = createFakeWebSocket({
      isConnected: true,
      jobProgress: new Map([['r-long', progress('r-long')]]),
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    const stop = await screen.findByRole('button', { name: 'Praxisdaten stoppen' });
    await waitFor(() => expect(stop).toBeEnabled());
    expect(screen.getByRole('button', { name: /Starten: Praxisdaten/ })).toBeDisabled();
    fireEvent.click(stop);
    await waitFor(() => expect(cancels).toContain('http://127.0.0.1:7432/api/jobs/j1/cancel'));
  });

  it('stops a sync job and a Sicherung from their rows', async () => {
    stubApi([runRow]);
    socket = createFakeWebSocket({
      isConnected: true,
      workflowRuns: runningSicherung(),
      jobProgress: new Map([['r1', progress('r1')]]),
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    const syncStop = await screen.findByRole('button', { name: 'Praxisdaten stoppen' });
    await waitFor(() => expect(syncStop).toBeEnabled());
    fireEvent.click(syncStop);
    await waitFor(() => expect(cancels).toContain('http://127.0.0.1:7432/api/jobs/j1/cancel'));
    await waitFor(() => expect(syncStop).toBeDisabled());
    expect(syncStop).toHaveTextContent('Wird abgebrochen');

    const wfStop = screen.getByRole('button', { name: 'Fotos sichern stoppen' });
    fireEvent.click(wfStop);
    await waitFor(() => expect(cancels).toContain('http://127.0.0.1:7432/api/jobs/wf-1/cancel'));
  });

  it('a sync row whose run row is not loaded yet offers no usable Stop', async () => {
    stubApi([]);
    socket = createFakeWebSocket({
      isConnected: true,
      jobProgress: new Map([['r-unknown', progress('r-unknown')]]),
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    const stop = await screen.findByTestId('running-job-stop-r-unknown');
    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(cancels).toHaveLength(0);
  });

  it('a failed cancel enables Stop again and says why', async () => {
    cancelAnswer = () => Promise.reject(new TypeError('Failed to fetch'));
    stubApi([runRow]);
    socket = createFakeWebSocket({
      isConnected: true,
      jobProgress: new Map([['r1', progress('r1')]]),
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    const stop = await screen.findByRole('button', { name: 'Praxisdaten stoppen' });
    await waitFor(() => expect(stop).toBeEnabled());
    fireEvent.click(stop);
    expect(await screen.findByTestId('dashboard-run-error')).toHaveTextContent(/nicht erreichbar/);
    await waitFor(() => expect(stop).toBeEnabled());
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #55 — a bounded activity feed, Start near the top, and a
// start error that stays in view
// ---------------------------------------------------------------------------

describe('DashboardPage — bounded activity feed (#55)', () => {
  const job = {
    id: 'j1',
    name: 'Praxisdaten',
    description: '',
    type: 'sync-one',
    source: { type: 'local', path: '/src' },
    destination: { type: 'local', path: '/dst' },
    triggers: [{ type: 'manual' }],
    filters: {},
    options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
  const runs = (n: number): unknown[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `r${i}`,
      jobId: 'j1',
      kind: 'job',
      status: 'success',
      startedAt: Date.now() - (i + 1) * 60_000,
      finishedAt: Date.now() - i * 60_000,
      filesScanned: 1,
      filesCopied: 1,
      filesDeleted: 0,
      filesSkipped: 0,
      bytesTotal: 1,
      errorMessage: null,
    }));

  function stubApi(runList: unknown[]): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows')
          ? []
          : u.includes('/api/jobs')
            ? [job]
            : u.includes('/api/runs/latest')
              ? []
              : u.includes('/api/runs')
                ? runList
                : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the newest 8 runs and a way to the full history', async () => {
    stubApi(runs(200));
    render(
      <>
        <DashboardPage />
        <NavProbe />
      </>,
      { wrapper: Wrapper },
    );
    const feed = await screen.findByRole('list', { name: 'Letzte Aktivität' });
    expect(feed.querySelectorAll('.sv-activity-feed__item')).toHaveLength(8);
    fireEvent.click(screen.getByTestId('dashboard-full-history'));
    expect(screen.getByTestId('nav')).toHaveTextContent('logs:');
  });

  it('shows all runs and no history button when there are few', async () => {
    stubApi(runs(5));
    render(<DashboardPage />, { wrapper: Wrapper });
    const feed = await screen.findByRole('list', { name: 'Letzte Aktivität' });
    expect(feed.querySelectorAll('.sv-activity-feed__item')).toHaveLength(5);
    expect(screen.queryByTestId('dashboard-full-history')).toBeNull();
  });

  it('puts the Jobs card with the Start buttons before the activity feed', async () => {
    stubApi(runs(3));
    render(<DashboardPage />, { wrapper: Wrapper });
    const feed = await screen.findByRole('list', { name: 'Letzte Aktivität' });
    const jobsTitle = screen.getByRole('heading', { name: 'Jobs' });
    expect(jobsTitle.compareDocumentPosition(feed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps a start error in view while scrolled (sticky)', async () => {
    stubApi(runs(1));
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === 'POST') return Promise.reject(new TypeError('Failed to fetch'));
        const payload = u.includes('/api/jobs') ? [job] : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Jobs' });
    fireEvent.click(screen.getAllByRole('button', { name: /Jetzt ausführen|Starten/ })[0]!);
    expect(await screen.findByTestId('dashboard-run-error')).toHaveClass('sv-page-toast');
  });
});

// Review 2026-11-12 #39: a switched-off job only stops starting on its own;
// it can still be started by hand — on the Dashboard as on the Jobs page.
describe('DashboardPage — a switched-off job (#39)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('can still be started by hand', async () => {
    const jobs = [
      {
        id: 'j-off',
        name: 'Ausgeschaltet',
        description: '',
        type: 'backup',
        source: { type: 'local', path: '/src' },
        destination: { type: 'local', path: '/dst' },
        triggers: [{ type: 'manual' }],
        filters: {},
        options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
        enabled: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/jobs'))
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(jobs) });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );
    render(<DashboardPage />, { wrapper: Wrapper });
    const start = await screen.findByRole('button', { name: /Ausgeschaltet/ });
    expect(start).toBeEnabled();
  });
});

// Review 2026-11-12 #99: a Sicherung built in the simple builder carried the
// badge "Workflow"; an empty install showed two empty states with the same
// "Neuer Job" button, the welcome one at the bottom under the log console.
describe('Dashboard wording on the first-run path', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubLists(workflows: unknown[]): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const payload = String(url).includes('/api/workflows') ? workflows : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
  }

  const step = (id: string, type: string, config: Record<string, unknown>) => ({
    id,
    type,
    config,
    retryCount: 0,
    retryDelayMs: 5000,
  });

  it('labels a Sicherung from the simple builder "Sicherung", not "Workflow"', async () => {
    stubLists([
      {
        id: 'w1',
        name: 'Praxisdaten',
        description: '',
        steps: [
          step('source-1', 'source', { path: 'E:\\a' }),
          step('backup-1', 'backup', {
            destDir: 'D:\\backup',
            nameTemplate: 'backup-%YYYY-%MM-%DD',
            packed: true,
            format: '7z',
          }),
          step('retention-1', 'retention', { destDir: 'D:\\backup', keepCount: 7 }),
        ],
        edges: [],
        triggers: [],
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      },
    ]);
    render(<DashboardPage />, { wrapper: Wrapper });

    const row = (await screen.findByText('Praxisdaten')).closest('li')!;
    expect(within(row).getByText('Sicherung')).toBeInTheDocument();
    expect(within(row).queryByText('Workflow')).not.toBeInTheDocument();
  });

  it('keeps the "Workflow" badge for a pipeline the simple builder cannot show', async () => {
    stubLists([
      {
        id: 'w2',
        name: 'Eigene Pipeline',
        description: '',
        steps: [
          step('s1', 'source', { path: 'E:\\a' }),
          step('d1', 'delete', { pattern: '*.tmp' }),
        ],
        edges: [{ id: 'e1', source: 's1', target: 'd1' }],
        triggers: [],
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      },
    ]);
    render(<DashboardPage />, { wrapper: Wrapper });

    const row = (await screen.findByText('Eigene Pipeline')).closest('li')!;
    expect(within(row).getByText('Workflow')).toBeInTheDocument();
  });

  it('shows one welcome with one "Neuer Job" button, at the top, on an empty install', async () => {
    stubLists([]);
    render(<DashboardPage />, { wrapper: Wrapper });

    const welcome = await screen.findByText('Willkommen bei SyncVault');
    expect(screen.getAllByRole('button', { name: 'Neuer Job' })).toHaveLength(1);
    expect(screen.queryByText('Keine Jobs vorhanden')).not.toBeInTheDocument();
    const stats = screen.getByRole('button', { name: /Aktivierte Jobs/ });
    // The welcome comes before the statistics in reading order.
    expect(welcome.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12, run display (ux-runs cluster)
// ---------------------------------------------------------------------------

/** Shows the page and every param the dashboard navigated with. */
function NavParamsProbe(): React.JSX.Element {
  const { currentPage, params } = useNavigation();
  return <div data-testid="nav-params">{`${currentPage}:${JSON.stringify(params)}`}</div>;
}

function uxJob(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'job-1',
    name: 'Praxisdaten',
    description: '',
    type: 'mirror',
    source: { type: 'local', path: '/src' },
    destination: { type: 'local', path: '/dst' },
    triggers: [],
    filters: {},
    options: { conflictStrategy: 'newer-wins', deleteOrphans: false },
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function uxRun(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'run-1',
    jobId: 'job-1',
    kind: 'job',
    status: 'success',
    startedAt: Date.now() - 60_000,
    finishedAt: Date.now() - 1_000,
    filesScanned: 0,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 0,
    errorMessage: null,
    remainingPlan: null,
    ...over,
  };
}

function stubUx(opts: { jobs?: unknown[]; workflows?: unknown[]; runs?: unknown[] }): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      const u = String(url);
      const payload = u.includes('/api/workflows')
        ? (opts.workflows ?? [])
        : u.includes('/api/runs/latest')
          ? []
          : u.includes('/api/runs/')
            ? { run: (opts.runs ?? [])[0], logs: [] }
            : u.includes('/api/runs')
              ? (opts.runs ?? [])
              : u.includes('/api/jobs')
                ? (opts.jobs ?? [])
                : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    }),
  );
}

function jobRow(name: string): HTMLElement {
  const row = within(screen.getByRole('list', { name: 'Jobs' }))
    .getByText(name)
    .closest('li');
  if (!row) throw new Error(`row ${name} missing`);
  return row;
}

describe('DashboardPage — run display (review 2026-11-12)', () => {
  const originalMatchMedia = window.matchMedia;
  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket({ isConnected: true });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  // #178: a name cut off by the ellipsis can still be read in full.
  it('gives clipped names a tooltip (#178)', async () => {
    const long = 'Praxisdaten → NAS M: (täglich, 7 Versionen, mit Prüfung)';
    stubUx({
      jobs: [
        uxJob({
          name: long,
          description: 'Nachts auf das NAS',
          triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
        }),
      ],
      runs: [uxRun()],
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const next = document.querySelector('.sv-next-job-card__name');
    expect(next).toHaveAttribute('title', long);
    expect(document.querySelector('.sv-next-job-card__desc')).toHaveAttribute(
      'title',
      'Nachts auf das NAS',
    );
    expect(document.querySelector('.sv-activity-feed__name')).toHaveAttribute('title', long);
    expect(document.querySelector('.sv-dashboard-job__name')).toHaveAttribute('title', long);
  });

  // #179: under reduced motion the running card jumps to the section.
  it.each([
    [true, 'auto'],
    [false, 'smooth'],
  ])('reduce=%s scrolls to the running section with %s (#179)', async (reduce, behavior) => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({ matches: reduce, media: query }),
    });
    const scroll = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scroll,
    });
    stubUx({
      jobs: [uxJob()],
      runs: [uxRun({ status: 'running', finishedAt: null })],
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    const card = await screen.findByRole('button', { name: /Läuft gerade/ });
    await waitFor(() => expect(card).toHaveTextContent('1'));
    fireEvent.click(card);
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ behavior }));
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  });

  // #155: the schedule column says what the Jobs card says.
  it.each([
    [[{ type: 'file-watcher' }], 'Automatisch bei Änderungen'],
    // A quarterly cron is beyond the schedule picker: it reads as a plain
    // "Nach Zeitplan", never the cron text.
    [[{ type: 'schedule', cron: '0 2 1 */3 *' }], 'Nach Zeitplan'],
    // Weekday ranges are something the picker maps (#158), so they read in words.
    [[{ type: 'schedule', cron: '0 2 * * 1-5' }], 'Montag bis Freitag um 02:00'],
    [[], 'Nur manuell'],
  ])('schedule %j reads "%s" (#155)', async (triggers, label) => {
    stubUx({ jobs: [uxJob({ triggers })], workflows: [] });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const cell = jobRow('Praxisdaten').querySelector('.sv-dashboard-job__schedule');
    expect(cell?.textContent).toMatch(new RegExp(label, 'i'));
    expect(cell?.textContent).not.toMatch(/\* \*/);
  });

  it('a Sicherung without triggers reads as manual, a daily one as before (#155)', async () => {
    stubUx({
      jobs: [uxJob({ triggers: [{ type: 'schedule', cron: '0 2 * * *' }] })],
      workflows: [
        {
          id: 'wf-1',
          name: 'Fotos sichern',
          description: '',
          steps: [],
          edges: [],
          triggers: [],
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    expect(
      jobRow('Fotos sichern').querySelector('.sv-dashboard-job__schedule')?.textContent,
    ).toMatch(/Manuell/i);
    expect(jobRow('Praxisdaten').querySelector('.sv-dashboard-job__schedule')?.textContent).toMatch(
      /02:00/,
    );
  });

  // #61: the last result is said in words, not only by a dot's colour.
  it.each([
    ['error', 'Fehler'],
    ['warning', 'Warnung'],
    ['cancelled', 'Abgebrochen'],
    ['paused', 'Pausiert'],
    ['success', 'Erfolgreich'],
  ])('a job whose last run is %s says "%s" in its row (#61)', async (status, word) => {
    stubUx({ jobs: [uxJob()], runs: [uxRun({ status })] });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const row = jobRow('Praxisdaten');
    await waitFor(() => expect(within(row).getByText(word)).toBeInTheDocument());
    expect(row.querySelector('.sv-status-dot--idle')).toBeNull();
  });

  it('a Sicherung whose last run is a warning says so in its row (#61)', async () => {
    stubUx({
      workflows: [
        {
          id: 'wf-1',
          name: 'Fotos sichern',
          description: '',
          steps: [],
          edges: [],
          triggers: [],
          enabled: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      runs: [uxRun({ jobId: 'wf-1', kind: 'workflow', status: 'warning' })],
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    await waitFor(() =>
      expect(within(jobRow('Fotos sichern')).getByText('Warnung')).toBeInTheDocument(),
    );
  });

  it('a job that never ran shows no status word (#61)', async () => {
    stubUx({ jobs: [uxJob()] });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    expect(jobRow('Praxisdaten').querySelector('.sv-dashboard-job__status')).toBeNull();
  });

  it('a paused job offers "Fortsetzen", which resumes instead of starting afresh (#61)', async () => {
    stubUx({ jobs: [uxJob()], runs: [uxRun({ status: 'paused', finishedAt: null })] });
    const fetchMock = vi.mocked(fetch);
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const row = jobRow('Praxisdaten');
    const resume = await within(row).findByRole('button', { name: 'Fortsetzen: Praxisdaten' });
    expect(within(row).queryByRole('button', { name: /^Starten/ })).toBeNull();
    fireEvent.click(resume);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/jobs/job-1/resume'),
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(
      fetchMock.mock.calls.some(
        ([u]) => typeof u === 'string' && u.endsWith('/api/jobs/job-1/run'),
      ),
    ).toBe(false);
  });

  // The row offers only "Fortsetzen" for a paused job. A refusal that says
  // "start it anew" must offer that start — on the Dashboard too.
  it.each(['JOB_CONFIG_CHANGED', 'NO_PAUSED_RUN'])(
    'a refused resume (%s) offers a fresh start right there',
    async (code) => {
      stubUx({ jobs: [uxJob()], runs: [uxRun({ status: 'paused', finishedAt: null })] });
      const base = vi.mocked(fetch).getMockImplementation()!;
      const fetchMock = vi.fn((url: string, init?: RequestInit) =>
        String(url).endsWith('/resume')
          ? Promise.resolve({
              ok: false,
              status: 409,
              text: () => Promise.resolve(JSON.stringify({ error: 'x', code })),
              json: () => Promise.resolve({ error: 'x', code }),
            })
          : String(url).endsWith('/run')
            ? Promise.resolve({
                ok: true,
                status: 200,
                json: () => Promise.resolve({ runId: 'r' }),
              })
            : base(url, init),
      );
      vi.stubGlobal('fetch', fetchMock);
      render(<DashboardPage />, { wrapper: Wrapper });
      await screen.findByText('Dashboard');
      fireEvent.click(
        await within(jobRow('Praxisdaten')).findByRole('button', {
          name: 'Fortsetzen: Praxisdaten',
        }),
      );
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('jobs.cardRestart') }));
      await waitFor(() =>
        expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/api/jobs/job-1/run'))).toBe(
          true,
        ),
      );
    },
  );

  // #62: the summary cards say what happened today, and lead to it.
  function statsValue(label: RegExp): string {
    const card = screen.getByText(label).closest('.sv-stats-card');
    return card?.querySelector('.sv-stats-card__value')?.textContent ?? '';
  }

  it('counts a warning run of today under "Probleme heute" and opens the filtered Verlauf (#62)', async () => {
    stubUx({ jobs: [uxJob()], runs: [uxRun({ status: 'warning' })] });
    render(
      <>
        <DashboardPage />
        <NavParamsProbe />
      </>,
      { wrapper: Wrapper },
    );
    await screen.findByText('Dashboard');
    expect(statsValue(/Probleme heute/)).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: /Probleme heute/ }));
    const nav = screen.getByTestId('nav-params').textContent ?? '';
    expect(nav).toMatch(/^logs:/);
    const params = JSON.parse(nav.slice('logs:'.length)) as Record<string, string>;
    expect(params['status']).toBe('problems');
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    expect(params['from']).toBe(today);
  });

  it('"Heute kopiert" counts only today\'s runs, grouped in the UI language (#62)', async () => {
    const yesterday = Date.now() - 2 * 86_400_000;
    const old = Array.from({ length: 50 }, (_, i) =>
      uxRun({ id: `old-${i}`, startedAt: yesterday - i, filesCopied: 100 }),
    );
    stubUx({ jobs: [uxJob()], runs: [uxRun({ id: 'today', filesCopied: 1234 }), ...old] });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    expect(statsValue(/Heute kopiert/)).toBe('1.234');
  });

  it('"Letzter Lauf" names the job and its result, skips a skipped row, and opens its log (#62)', async () => {
    const now = Date.now();
    stubUx({
      jobs: [uxJob({ id: 'job-x', name: 'Andere' }), uxJob()],
      runs: [
        uxRun({ id: 'run-skip', jobId: 'job-x', status: 'skipped', startedAt: now - 1_000 }),
        uxRun({ id: 'run-err', status: 'error', startedAt: now - 60_000 }),
      ],
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const card = screen.getByRole('button', { name: /Letzter Lauf/ });
    expect(card).toHaveTextContent('Praxisdaten');
    expect(card).toHaveTextContent('Fehler');
    fireEvent.click(card);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Praxisdaten');
  });

  // #67: the log icon in an activity row is a control of its own — Enter on
  // it is not swallowed by the row, and no button sits inside a button.
  it("Enter on an activity row's log icon is not taken over by the row (#67)", async () => {
    stubUx({ jobs: [uxJob()], runs: [uxRun({ status: 'error' })] });
    render(
      <>
        <DashboardPage />
        <NavParamsProbe />
      </>,
      { wrapper: Wrapper },
    );
    await screen.findByText('Dashboard');
    const feed = screen.getByRole('list', { name: 'Letzte Aktivität' });
    const logButton = within(feed).getByRole('button', { name: /^Ausführungslog/ });
    expect(fireEvent.keyDown(logButton, { key: 'Enter' })).toBe(true);
    expect(screen.getByTestId('nav-params')).toHaveTextContent(/^dashboard:/);
    expect(document.querySelector('[role="button"] button')).toBeNull();
    fireEvent.click(logButton);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('nav-params')).toHaveTextContent(/^dashboard:/);
  });

  // #166: the clicked run opens in the Verlauf, not just the Verlauf.
  it('an activity row opens the Verlauf on that run (#166)', async () => {
    stubUx({ jobs: [uxJob()], runs: [uxRun({ id: 'run-7', status: 'error' })] });
    render(
      <>
        <DashboardPage />
        <NavParamsProbe />
      </>,
      { wrapper: Wrapper },
    );
    await screen.findByText('Dashboard');
    const feed = screen.getByRole('list', { name: 'Letzte Aktivität' });
    fireEvent.click(within(feed).getByRole('button', { name: /Praxisdaten — Fehler/ }));
    expect(screen.getByTestId('nav-params')).toHaveTextContent('logs:{"runId":"run-7"}');
  });

  // Review 2026-11-12 #86: two runs of one job must not sound the same, and a
  // log button says whose log it opens.
  it('names activity rows and log buttons by job and date (#86)', async () => {
    const day = 86_400_000;
    const first = Date.now() - 2 * day;
    const second = Date.now() - day;
    stubUx({
      jobs: [uxJob()],
      runs: [
        uxRun({ id: 'run-b', startedAt: second, finishedAt: second + 1000 }),
        uxRun({ id: 'run-a', startedAt: first, finishedAt: first + 1000 }),
      ],
    });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const feed = screen.getByRole('list', { name: 'Letzte Aktivität' });
    const items = within(feed).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    const names = items.map((li) =>
      within(li)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label') ?? ''),
    );
    expect(names[0]![0]).toContain(formatDate(second));
    expect(names[1]![0]).toContain(formatDate(first));
    expect(names[0]![1]).toBe(`Ausführungslog: Praxisdaten, ${formatDate(second)}`);
    expect(names[1]![1]).toBe(`Ausführungslog: Praxisdaten, ${formatDate(first)}`);
    const row = jobRow('Praxisdaten');
    expect(within(row).getByRole('button', { name: 'Ausführungslog: Praxisdaten' })).toBeEnabled();
  });

  // Review 2026-11-12 #147: the last run's job name is cut off on the tile;
  // its full name is a tooltip away.
  it('the last-run tile gives the job name a tooltip (#147)', async () => {
    const long = 'Praxisdaten → NAS M: (täglich, gespiegelt)';
    stubUx({ jobs: [uxJob({ name: long })], runs: [uxRun()] });
    render(<DashboardPage />, { wrapper: Wrapper });
    await screen.findByText('Dashboard');
    const name = document.querySelector('.sv-stats-card__detail-text');
    expect(name).toHaveTextContent(long);
    expect(name).toHaveAttribute('title', long);
  });
});
