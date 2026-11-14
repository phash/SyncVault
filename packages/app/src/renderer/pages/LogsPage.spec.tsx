// ---------------------------------------------------------------------------
// SyncVault — LogsPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { LogsPage } from './LogsPage.js';
import { formatBytes, formatDate } from '../utils/format.js';
import { createFakeWebSocket, FakeWebSocketProvider } from '../test-utils/fake-web-socket.js';
import { axe } from 'jest-axe';

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider>{children}</NavigationProvider>
    </I18nextProvider>
  );
}

// ---------------------------------------------------------------------------
// Sample data
// ---------------------------------------------------------------------------

const sampleJobs = [
  {
    id: 'job-1',
    name: 'Daily Backup',
    description: '',
    type: 'backup',
    source: { type: 'local', path: 'C:\\docs' },
    destination: { type: 'local', path: 'D:\\backup' },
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

const sampleRuns = [
  {
    id: 'run-1',
    jobId: 'job-1',
    status: 'success',
    startedAt: Date.now() - 3600000,
    finishedAt: Date.now() - 3500000,
    filesScanned: 200,
    filesCopied: 15,
    filesDeleted: 0,
    filesSkipped: 185,
    bytesTotal: 50000000,
    errorMessage: null,
  },
];

function mockFetchWith(jobs: unknown[], runs: unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/jobs')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(jobs) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(runs) });
    }),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('LogsPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should render the loading state initially', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));
    render(<LogsPage />, { wrapper: Wrapper });
    expect(screen.getByTestId('page-logs')).toHaveAttribute('aria-busy', 'true');
  });

  it('should show the loading text while fetching', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));
    render(<LogsPage />, { wrapper: Wrapper });
    // German: "Lade Verlauf…"
    expect(screen.getByText(/Lade Verlauf/)).toBeInTheDocument();
  });

  it('should render the page heading after loading', async () => {
    mockFetchWith([], []);
    render(<LogsPage />, { wrapper: Wrapper });
    // German: logs.title = "Verlauf"
    expect(await screen.findByRole('heading', { name: 'Verlauf' })).toBeInTheDocument();
  });

  it('should show error state when fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));
    render(<LogsPage />, { wrapper: Wrapper });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('should show empty state when no runs exist', async () => {
    mockFetchWith([], []);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Verlauf' });
    // "Keine Aufzeichnungen" = emptyStates.noLogsTitle
    expect(screen.getByText('Keine Aufzeichnungen')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('should render run table when data is available', async () => {
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    expect(await screen.findByRole('table')).toBeInTheDocument();
    // Job name appears in both filter dropdown and table cell
    const matches = screen.getAllByText('Daily Backup');
    expect(matches.length).toBeGreaterThan(0);
  });

  it('should display status with icon and text elements', async () => {
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('table');
    const statusElements = document.querySelectorAll('.sv-status');
    expect(statusElements.length).toBeGreaterThan(0);
    expect(statusElements[0]!.querySelector('.sv-status__icon')).toBeInTheDocument();
    expect(statusElements[0]!.querySelector('.sv-status__text')).toBeInTheDocument();
  });

  it('should show run detail panel when a table row is clicked', async () => {
    const user = userEvent.setup();
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('table');
    // Find the data row in the table body (not the header)
    const dataRow = screen.getByRole('row', { name: /Daily Backup/ });
    await user.click(dataRow);
    expect(document.querySelector('.sv-run-detail')).toBeInTheDocument();
    expect(screen.getByText('run-1')).toBeInTheDocument();
  });

  it('should toggle detail panel off when the same row is clicked again', async () => {
    const user = userEvent.setup();
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('table');
    const dataRow = screen.getByRole('row', { name: /Daily Backup/ });
    await user.click(dataRow);
    expect(document.querySelector('.sv-run-detail')).toBeInTheDocument();
    await user.click(dataRow);
    expect(document.querySelector('.sv-run-detail')).not.toBeInTheDocument();
  });

  it("should open detail panel with Enter key on a row's run name", async () => {
    const user = userEvent.setup();
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('table');
    // #145: the run name is the keyboard's way into the details.
    screen.getByRole('button', { name: 'Daily Backup' }).focus();
    await user.keyboard('{Enter}');
    expect(document.querySelector('.sv-run-detail')).toBeInTheDocument();
  });

  it('should render filter controls (job and status selects)', async () => {
    mockFetchWith([], []);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Verlauf' });
    // Selects have ids: filter-job, filter-status
    expect(document.getElementById('filter-job')).toBeInTheDocument();
    expect(document.getElementById('filter-status')).toBeInTheDocument();
  });

  it('should render date range filter inputs', async () => {
    mockFetchWith([], []);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Verlauf' });
    expect(document.getElementById('filter-from')).toBeInTheDocument();
    expect(document.getElementById('filter-to')).toBeInTheDocument();
  });

  it('should render the Refresh and Reset filter buttons', async () => {
    mockFetchWith([], []);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Verlauf' });
    // Review 2026-11-12 #134: filters apply at once; the button refreshes.
    expect(screen.getByRole('button', { name: 'Aktualisieren' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Anwenden' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Zurücksetzen' })).toBeInTheDocument();
  });

  it('should render the Export CSV button', async () => {
    mockFetchWith([], []);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Verlauf' });
    // German: logs.exportCsv = "Als CSV exportieren"
    expect(screen.getByRole('button', { name: 'Als CSV exportieren' })).toBeInTheDocument();
  });

  it('should render pagination navigation when runs exist', async () => {
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('table');
    expect(screen.getByRole('navigation', { name: /Seite/ })).toBeInTheDocument();
  });

  it('should disable Previous button on the first page', async () => {
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('table');
    // German: logs.previous = "Zurück"
    expect(screen.getByRole('button', { name: 'Zurück' })).toBeDisabled();
  });

  it('should export CSV by triggering a download anchor click', async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn().mockReturnValue('blob:mock');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'Als CSV exportieren' }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // FUNC-S-50 — filter/WS refetch race: a slow earlier fetch must not
  // overwrite the newer filtered result.
  // -------------------------------------------------------------------------

  it('does not let a slow earlier runs-fetch clobber a newer one (FUNC-S-50)', async () => {
    const oldRun = {
      ...sampleRuns[0],
      id: 'run-old',
      jobId: 'job-1',
      status: 'error' as const,
    };
    const newRun = {
      ...sampleRuns[0],
      id: 'run-new',
      jobId: 'job-1',
      status: 'success' as const,
    };

    // Minimal WebSocket mock so we can emit `job:finished`, which is one of
    // the two effects (filter effect + WS effect) that both call loadData and
    // can therefore race. Emitting two events back-to-back puts two runs
    // fetches in flight concurrently.
    const wsListeners: Record<string, Array<(e?: unknown) => void>> = {};
    const mockWs = {
      addEventListener: (type: string, fn: (e?: unknown) => void) => {
        (wsListeners[type] ??= []).push(fn);
      },
      close: vi.fn(),
      readyState: 1,
    };
    vi.stubGlobal(
      'WebSocket',
      vi.fn(function MockWebSocket(this: object) {
        Object.assign(this, mockWs);
      }),
    );
    const emitWs = (data: unknown): void => {
      for (const fn of wsListeners['message'] ?? []) fn({ data: JSON.stringify(data) });
    };

    // Hand out runs-fetch resolvers so the test controls resolution order.
    const runsResolvers: Array<(runs: unknown[]) => void> = [];
    let runsCall = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/jobs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleJobs),
          });
        }
        if (url.includes('/api/workflows')) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
        }
        const idx = runsCall++;
        return new Promise((resolve) => {
          runsResolvers[idx] = (runs: unknown[]) =>
            resolve({ ok: true, status: 200, json: () => Promise.resolve(runs) });
        });
      }),
    );

    render(<LogsPage />, { wrapper: Wrapper });

    // Resolve the initial load (fetch #0) so the table renders.
    await waitFor(() => expect(runsResolvers[0]).toBeDefined());
    runsResolvers[0]!([oldRun]);
    await screen.findByRole('table');

    // A WS job:finished starts the event refresh (fetch #1); Apply while it
    // is in flight starts a second, concurrent load (fetch #2). (Two events
    // no longer overlap: the event refresh runs one load at a time since
    // Review 2026-11-12 #58; a filter change loads nothing since #131.)
    emitWs({ type: 'job:finished', payload: { runId: 'r1', jobId: 'job-1', status: 'success' } });
    await waitFor(() => expect(runsResolvers[1]).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: 'Aktualisieren' }));
    await waitFor(() => expect(runsResolvers[2]).toBeDefined());

    // Resolve the NEWER fetch (#2) first, then the STALE one (#1) last. The
    // guard must drop the stale result so run-new survives.
    runsResolvers[2]!([newRun]);
    runsResolvers[1]!([oldRun]);

    await screen.findByRole('table');
    await waitFor(() => {
      expect(screen.queryByText('run-old')).not.toBeInTheDocument();
    });
    const row = screen.getByRole('row', { name: /Daily Backup/ });
    fireEvent.click(row);
    expect(screen.getByText('run-new')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// APP-14 / APP-15 — background refresh keeps the page; workflow runs named
// ---------------------------------------------------------------------------

describe('LogsPage — live refresh and Sicherung runs', () => {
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

  function makeRuns(n: number, jobId = 'job-1'): unknown[] {
    return Array.from({ length: n }, (_, i) => ({
      ...sampleRuns[0],
      id: `run-${i}`,
      jobId,
      startedAt: Date.now() - i * 1000,
    }));
  }

  function stub(runs: unknown[]): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((url: string) => {
      const u = String(url);
      const payload = u.includes('/api/workflows')
        ? [workflow]
        : u.includes('/api/jobs')
          ? sampleJobs
          : runs;
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Review 2026-11-12 #131: all filtering is client-side; a filter change
  // used to refetch jobs, workflows and 200 runs each time.
  describe('filters without refetch (Review 2026-11-12 #131)', () => {
    const mixed = (): unknown[] => [
      ...makeRuns(25),
      { ...sampleRuns[0], id: 'run-err', jobId: 'job-1', status: 'error', startedAt: Date.now() },
      { ...sampleRuns[0], id: 'run-wf', jobId: 'wf-1', status: 'success', startedAt: Date.now() },
    ];
    const runsCallsOf = (fetchMock: ReturnType<typeof vi.fn>): number =>
      fetchMock.mock.calls.filter(([u]) => String(u).includes('/api/runs')).length;
    const pageInfo = (): string =>
      document.querySelector('.sv-pagination__info')?.textContent ?? '';

    it('changes no request, filters the rows and goes back to page 1', async () => {
      const socket = createFakeWebSocket();
      const fetchMock = stub(mixed());
      render(
        <FakeWebSocketProvider socket={socket}>
          <LogsPage />
        </FakeWebSocketProvider>,
        { wrapper: Wrapper },
      );
      await screen.findByRole('table');
      fireEvent.click(screen.getByRole('button', { name: /Weiter|Nächste/i }));
      expect(pageInfo()).toMatch(/2/);
      const before = runsCallsOf(fetchMock);

      const status = document.getElementById('filter-status') as HTMLSelectElement;
      for (const v of ['success', 'warning', 'error', '', 'error']) {
        fireEvent.change(status, { target: { value: v } });
      }
      const from = document.getElementById('filter-from') as HTMLInputElement;
      for (const v of ['2020-01-01', '2021-01-01', '2000-01-01']) {
        fireEvent.change(from, { target: { value: v } });
      }
      fireEvent.change(document.getElementById('filter-job') as HTMLSelectElement, {
        target: { value: 'job-1' },
      });
      // Let any (wrongly) started load land before counting.
      await new Promise((r) => setTimeout(r, 50));

      expect(runsCallsOf(fetchMock)).toBe(before);
      const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
      expect(rows).toHaveLength(1);
      fireEvent.click(rows[0]!);
      expect(screen.getByText('run-err')).toBeInTheDocument();
      expect(pageInfo()).toMatch(/^\D*1\D/);
    });

    it('Refresh refetches once', async () => {
      const fetchMock = stub(mixed());
      render(<LogsPage />, { wrapper: Wrapper });
      await screen.findByRole('table');
      const before = runsCallsOf(fetchMock);
      fireEvent.click(screen.getByRole('button', { name: 'Aktualisieren' }));
      await waitFor(() => expect(runsCallsOf(fetchMock)).toBe(before + 1));
      await new Promise((r) => setTimeout(r, 50));
      expect(runsCallsOf(fetchMock)).toBe(before + 1);
    });

    it('an event refresh applies the active filter to the new data', async () => {
      const socket = createFakeWebSocket();
      let runs = makeRuns(3);
      const fetchMock = vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/workflows')
          ? [workflow]
          : u.includes('/api/jobs')
            ? sampleJobs
            : runs;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      });
      vi.stubGlobal('fetch', fetchMock);
      render(
        <FakeWebSocketProvider socket={socket}>
          <LogsPage />
        </FakeWebSocketProvider>,
        { wrapper: Wrapper },
      );
      await screen.findByRole('table');
      fireEvent.change(document.getElementById('filter-status') as HTMLSelectElement, {
        target: { value: 'error' },
      });
      expect(screen.queryByRole('table')).not.toBeInTheDocument();

      runs = [
        ...runs,
        {
          ...sampleRuns[0],
          id: 'run-new-err',
          jobId: 'job-1',
          status: 'error',
          startedAt: Date.now(),
        },
      ];
      const before = runsCallsOf(fetchMock);
      socket.emit({
        type: 'job:finished',
        payload: { runId: 'run-new-err', jobId: 'job-1', status: 'error' },
      });
      await waitFor(() => expect(runsCallsOf(fetchMock)).toBe(before + 1));
      const table = await screen.findByRole('table');
      expect(within(table).getAllByRole('row').slice(1)).toHaveLength(1);
    });
  });

  it('a WebSocket-triggered refresh keeps the current page and shows no spinner (APP-14)', async () => {
    const socket = createFakeWebSocket();
    const fetchMock = stub(makeRuns(45));
    render(
      <FakeWebSocketProvider socket={socket}>
        <LogsPage />
      </FakeWebSocketProvider>,
      { wrapper: Wrapper },
    );
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: /Weiter|Nächste/i }));
    const pageInfo = (): string =>
      document.querySelector('.sv-pagination__info')?.textContent ?? '';
    const onPage2 = pageInfo();
    expect(onPage2).toMatch(/2/);

    const runsCalls = (): number =>
      fetchMock.mock.calls.filter(([u]) => String(u).includes('/api/runs')).length;
    const before = runsCalls();
    socket.emit({
      type: 'job:finished',
      payload: { runId: 'r', jobId: 'job-1', status: 'success' },
    });

    expect(screen.queryByText(/Lade Verlauf/i)).not.toBeInTheDocument();
    await waitFor(() => expect(runsCalls()).toBe(before + 1));
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(pageInfo()).toBe(onPage2);
  });

  // 0.10.4: a job's start and a Sicherung's end both change the history —
  // and a Sicherung sends no job:* events at all.
  it('refreshes on job:started and on workflow:finished', async () => {
    const socket = createFakeWebSocket();
    const fetchMock = stub(makeRuns(1));
    render(
      <FakeWebSocketProvider socket={socket}>
        <LogsPage />
      </FakeWebSocketProvider>,
      { wrapper: Wrapper },
    );
    await screen.findByRole('table');
    const runsCalls = (): number =>
      fetchMock.mock.calls.filter(([u]) => String(u).includes('/api/runs')).length;
    const before = runsCalls();

    socket.emit({ type: 'job:started', payload: { runId: 'r', jobId: 'job-1' } });
    await waitFor(() => expect(runsCalls()).toBe(before + 1));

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
          filesScanned: 1,
          filesCopied: 0,
          bytesTransferred: 0,
          errors: 1,
          skipped: 0,
          stepResults: [],
          throughputBytes: 0,
        },
      },
    });
    // #17: two reloads keep a gap of at least 2 s.
    await waitFor(() => expect(runsCalls()).toBe(before + 2), { timeout: 3_500 });
  });

  it('names Sicherung (workflow) runs and lets the filter select them (APP-15)', async () => {
    const socket = createFakeWebSocket();
    stub([
      ...makeRuns(1, 'wf-1'),
      ...makeRuns(1, 'job-1').map((r) => ({ ...(r as object), id: 'run-job' })),
    ]);
    render(
      <FakeWebSocketProvider socket={socket}>
        <LogsPage />
      </FakeWebSocketProvider>,
      { wrapper: Wrapper },
    );
    await screen.findByRole('table');
    expect(screen.getByRole('row', { name: /Fotos sichern/ })).toBeInTheDocument();

    const select = screen.getByLabelText(/Job/i, { selector: 'select' });
    expect(within(select).getByRole('option', { name: 'Fotos sichern' })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'wf-1' } });
    await waitFor(() =>
      expect(screen.queryByRole('row', { name: /Daily Backup/ })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('row', { name: /Fotos sichern/ })).toBeInTheDocument();
  });
});

describe('LogsPage average speed column', () => {
  const T0 = 1_700_000_000_000;
  function run(id: string, extra: Record<string, unknown>): Record<string, unknown> {
    return { ...sampleRuns[0], id, startedAt: T0, finishedAt: T0 + 20 * 60_000, ...extra };
  }
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the average of a finished run, and a dash for null or running', async () => {
    mockFetchWith(sampleJobs, [
      run('r-fast', { throughputBytes: 30e9 }),
      run('r-old', { throughputBytes: null }),
      run('r-live', { throughputBytes: 5e9, finishedAt: null, status: 'running' }),
    ]);
    render(<LogsPage />, { wrapper: Wrapper });
    expect(
      await screen.findByRole('columnheader', { name: 'Ø Geschwindigkeit' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('run-avg-r-fast')).toHaveTextContent(`${formatBytes(25e6)}/s`);
    expect(screen.getByTestId('run-avg-r-old')).toHaveTextContent('—');
    expect(screen.getByTestId('run-avg-r-live')).toHaveTextContent('—');
    expect(screen.getByTestId('run-avg-r-live')).not.toHaveTextContent('Infinity');
  });

  it('a run that moved no bytes shows a dash, not "0 B/s"', async () => {
    mockFetchWith(sampleJobs, [run('r-zero', { throughputBytes: 0 })]);
    render(<LogsPage />, { wrapper: Wrapper });
    expect(await screen.findByTestId('run-avg-r-zero')).toHaveTextContent('—');
    expect(screen.getByTestId('run-avg-r-zero')).not.toHaveTextContent('0 B/s');
  });
});

// Review 2026-11-12 #86: without a filter the list ended at page 10 of 10
// with no word that older runs exist.
describe('LogsPage — bounded history notice (#86)', () => {
  const runs = (n: number): unknown[] =>
    Array.from({ length: n }, (_, i) => ({ ...sampleRuns[0], id: `run-${i}` }));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says that only the newest runs are shown when the window is full', async () => {
    mockFetchWith(sampleJobs, runs(200));
    render(<LogsPage />, { wrapper: Wrapper });
    const notice = await screen.findByTestId('logs-latest-notice');
    expect(notice).toHaveTextContent(/letzten 200 Läufe/);
  });

  it('says nothing while the window is not full', async () => {
    mockFetchWith(sampleJobs, runs(199));
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findAllByText('Daily Backup');
    expect(screen.queryByTestId('logs-latest-notice')).toBeNull();
  });
});

// Review 2026-11-12 #53: the detail panel always claimed "Keine Log-Einträge"
// and showed the run's reason only as English diagnostic text.
describe('LogsPage — run detail (#53)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers the run log instead of claiming there is none', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        const body = url.includes('/api/jobs')
          ? sampleJobs
          : url.includes('/api/runs/run-1')
            ? { data: { ...sampleRuns[0], logs: [] } }
            : sampleRuns;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
      }),
    );
    render(<LogsPage />, { wrapper: Wrapper });
    await user.click(await screen.findByRole('row', { name: /Daily Backup/ }));
    expect(screen.queryByText(/Keine Log-Einträge für diesen Lauf/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Ausführungslog öffnen' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('says a coded reason in the user language and keeps the diagnostic text', async () => {
    const user = userEvent.setup();
    mockFetchWith(sampleJobs, [
      {
        ...sampleRuns[0],
        status: 'cancelled',
        errorMessage: 'Cancelled by user',
        errorCode: 'RUN_CANCELLED',
      },
    ]);
    render(<LogsPage />, { wrapper: Wrapper });
    await user.click(await screen.findByRole('row', { name: /Daily Backup/ }));
    const detail = document.querySelector('.sv-run-detail') as HTMLElement;
    expect(within(detail).getByText(/Vom Benutzer abgebrochen/)).toBeInTheDocument();
    expect(within(detail).getByText('Cancelled by user')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12, run display (ux-runs cluster)
// ---------------------------------------------------------------------------

function uxLogRun(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'run-x',
    jobId: 'job-1',
    status: 'success',
    startedAt: Date.now() - 60_000,
    finishedAt: Date.now() - 1_000,
    filesScanned: 1,
    filesCopied: 1,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 10,
    errorMessage: null,
    ...over,
  };
}

/** The page inside its providers, opened with `params` (no wrapper + rerender). */
function renderLogs(params: Record<string, string> = {}): void {
  render(
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="logs" initialParams={params}>
        <LogsPage />
      </NavigationProvider>
    </I18nextProvider>,
  );
}

function localDay(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

describe('LogsPage — run display (review 2026-11-12)', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  it('opened from "Probleme heute": lists only today\'s warnings and errors (#62)', async () => {
    const now = Date.now();
    mockFetchWith(sampleJobs, [
      uxLogRun({ id: 'ok', status: 'success' }),
      uxLogRun({ id: 'warn', status: 'warning' }),
      uxLogRun({ id: 'err', status: 'error' }),
      uxLogRun({ id: 'old-err', status: 'error', startedAt: now - 3 * 86_400_000 }),
    ]);
    renderLogs({ status: 'problems', from: localDay(now) });
    await screen.findByRole('table');
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(screen.getByLabelText('Nach Status filtern')).toHaveValue('problems');
  });

  it("Enter on a row's log icon is the icon's, not the row's (#67)", async () => {
    mockFetchWith(sampleJobs, [uxLogRun({ id: 'r1' })]);
    renderLogs();
    await screen.findByRole('table');
    const row = within(screen.getByRole('table')).getAllByRole('row')[1] as HTMLElement;
    const icon = within(row).getByRole('button', { name: /^Ausführungslog/ });
    expect(fireEvent.keyDown(icon, { key: 'Enter' })).toBe(true);
    const open = within(row).getByRole('button', { name: 'Daily Backup' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
  });

  // Review 2026-11-12 #145: a static table has no selectable rows. The run
  // name is the button that opens the details, the details are a labelled
  // region that takes the focus, and the table passes axe.
  it('the run name opens the details as a region and moves the focus there (#145)', async () => {
    mockFetchWith(sampleJobs, [uxLogRun({ id: 'r1' })]);
    renderLogs();
    await screen.findByRole('table');
    const row = within(screen.getByRole('table')).getAllByRole('row')[1] as HTMLElement;
    expect(row).not.toHaveAttribute('aria-selected');
    expect(row).not.toHaveAttribute('tabindex');
    const open = within(row).getByRole('button', { name: 'Daily Backup' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    expect(open).toHaveAttribute('aria-controls', 'sv-run-detail');
    open.focus();
    await userEvent.keyboard('{Enter}');
    expect(open).toHaveAttribute('aria-expanded', 'true');
    const region = screen.getByRole('region', { name: /^Details zum Lauf/ });
    expect(region).toHaveAttribute('id', 'sv-run-detail');
    expect(region).toHaveAccessibleName(expect.stringContaining('Daily Backup'));
    expect(region).not.toHaveAccessibleName(expect.stringContaining('r1'));
    expect(document.activeElement).toBe(
      within(region).getByRole('heading', { name: 'Details zum Lauf' }),
    );
    expect(screen.queryByRole('heading', { name: 'Log-Einträge' })).toBeNull();
  });

  // Review 2026-11-12 #86: two runs of one job have log buttons that differ.
  it('log buttons name the job and the run date (#86)', async () => {
    const now = Date.now();
    mockFetchWith(sampleJobs, [
      uxLogRun({ id: 'r1', startedAt: now - 60_000 }),
      uxLogRun({ id: 'r2', startedAt: now - 86_400_000 }),
    ]);
    renderLogs();
    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    const names = rows.map((r) =>
      within(r)
        .getByRole('button', { name: /^Ausführungslog/ })
        .getAttribute('aria-label'),
    );
    expect(names[0]).toBe(`Ausführungslog: Daily Backup, ${formatDate(now - 60_000)}`);
    expect(names[1]).toBe(`Ausführungslog: Daily Backup, ${formatDate(now - 86_400_000)}`);
  });

  it('the table passes axe: named log column, no ARIA on a static row (#145)', async () => {
    mockFetchWith(sampleJobs, [uxLogRun({ id: 'r1' }), uxLogRun({ id: 'r2', status: 'error' })]);
    renderLogs();
    const table = await screen.findByRole('table');
    const headers = within(table).getAllByRole('columnheader');
    expect(headers[headers.length - 1]).toHaveAccessibleName('Ausführungslog');
    fireEvent.click(within(table).getAllByRole('row')[1] as HTMLElement);
    // jsdom has no CSS; the page renders without the app's landmarks here.
    const results = await axe(document.body, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(results).toHaveNoViolations();
  });

  // Review 2026-11-12 #134: refreshing keeps the page the user is on.
  it('Refresh keeps the current page (#134)', async () => {
    const now = Date.now();
    const runs = Array.from({ length: 45 }, (_, i) =>
      uxLogRun({ id: `r${i}`, startedAt: now - i * 60_000 }),
    );
    mockFetchWith(sampleJobs, runs);
    renderLogs();
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: 'Weiter' }));
    expect(screen.getByText('Seite 2 von 3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Aktualisieren' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByText('Seite 2 von 3')).toBeInTheDocument();
  });

  // #166: duration, the order of the detail panel, a neutral reason label for
  // a cancel or skip, and a deep link from the Dashboard.
  it('shows how long a run took, in the table and the detail panel (#166)', async () => {
    const t0 = Date.now() - 3_600_000;
    mockFetchWith(sampleJobs, [uxLogRun({ id: 'r1', startedAt: t0, finishedAt: t0 + 723_000 })]);
    renderLogs();
    await screen.findByRole('table');
    expect(screen.getByRole('columnheader', { name: 'Dauer' })).toBeInTheDocument();
    const row = within(screen.getByRole('table')).getAllByRole('row')[1] as HTMLElement;
    expect(row).toHaveTextContent('12 min 3 s');
    fireEvent.click(row);
    const terms = Array.from(document.querySelectorAll('.sv-run-detail dt')).map(
      (dt) => dt.textContent,
    );
    expect(terms[0]).toBe('Status');
    expect(terms[1]).toBe('Dauer');
    expect(terms[terms.length - 1]).toBe('Lauf-ID');
  });

  it.each([
    ['cancelled', 'RUN_CANCELLED', 'Cancelled by user'],
    ['skipped', 'RUN_ALREADY_RUNNING', 'already running'],
  ])('a %s run\'s reason is a note, not "Fehler" (#166)', async (status, errorCode, msg) => {
    mockFetchWith(sampleJobs, [uxLogRun({ id: 'r1', status, errorCode, errorMessage: msg })]);
    renderLogs();
    await screen.findByRole('table');
    fireEvent.click(within(screen.getByRole('table')).getAllByRole('row')[1] as HTMLElement);
    const reason = screen.getByText(msg).closest('.sv-detail-list__item');
    expect(reason?.querySelector('dt')?.textContent).toBe('Hinweis');
    expect(reason).not.toHaveClass('sv-detail-list__item--error');
  });

  it('a failed run\'s reason stays "Fehler" (#166)', async () => {
    mockFetchWith(sampleJobs, [uxLogRun({ id: 'r1', status: 'error', errorMessage: 'boom' })]);
    renderLogs();
    await screen.findByRole('table');
    fireEvent.click(within(screen.getByRole('table')).getAllByRole('row')[1] as HTMLElement);
    const reason = screen.getByText('boom').closest('.sv-detail-list__item');
    expect(reason?.querySelector('dt')?.textContent).toBe('Fehler');
    expect(reason).toHaveClass('sv-detail-list__item--error');
  });

  it('opened with a runId: selects that run on its page and scrolls to its details (#166)', async () => {
    const scroll = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scroll,
    });
    const now = Date.now();
    const runs = Array.from({ length: 30 }, (_, i) =>
      uxLogRun({ id: `r${i}`, startedAt: now - i * 60_000 }),
    );
    mockFetchWith(sampleJobs, runs);
    renderLogs({ runId: 'r25' });
    await screen.findByRole('table');
    await waitFor(() => expect(screen.getByText('Seite 2 von 2')).toBeInTheDocument());
    const selected = document.querySelector('tr.sv-table__row--selected');
    expect(selected).not.toBeNull();
    expect(document.querySelector('.sv-run-detail')).toHaveTextContent('r25');
    expect(scroll).toHaveBeenCalled();
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  });

  // #163: a filter that matches nothing says so, not "no records yet".
  it('a filter without hits says so and offers a reset (#163)', async () => {
    mockFetchWith(sampleJobs, [uxLogRun({ id: 'r1', status: 'success' })]);
    renderLogs();
    await screen.findByRole('table');
    fireEvent.change(screen.getByLabelText('Nach Status filtern'), {
      target: { value: 'error' },
    });
    expect(await screen.findByText('Keine Läufe für diese Auswahl')).toBeInTheDocument();
    expect(screen.queryByText('Keine Aufzeichnungen')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Filter zurücksetzen' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });

  it('exports a CSV German Excel opens in columns (#120)', async () => {
    const blobs: Blob[] = [];
    const createObjectURL = vi.fn((b: Blob) => {
      blobs.push(b);
      return 'blob:mock';
    });
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    mockFetchWith(sampleJobs, [uxLogRun({ id: 'r1', status: 'warning' })]);
    renderLogs();
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('button', { name: 'Als CSV exportieren' }));
    expect(blobs).toHaveLength(1);
    const blob = blobs[0];
    if (!blob) throw new Error('no blob');
    // Blob.text() drops a BOM while decoding; the bytes keep it.
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = await blob.text();
    expect(text.split('\r\n')[0]).toContain('"Status";"Gestartet"');
    expect(text).toContain('"Warnung"');
  });
});
