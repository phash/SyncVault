// ---------------------------------------------------------------------------
// SyncVault — LogsPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { LogsPage } from './LogsPage.js';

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
      retryCount: 3,
      retryDelayMs: 5000,
      versionBackup: false,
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

  it('should open detail panel with Enter key on a row', async () => {
    const user = userEvent.setup();
    mockFetchWith(sampleJobs, sampleRuns);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('table');
    const dataRow = screen.getByRole('row', { name: /Daily Backup/ });
    dataRow.focus();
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

  it('should render the Apply and Reset filter buttons', async () => {
    mockFetchWith([], []);
    render(<LogsPage />, { wrapper: Wrapper });
    await screen.findByRole('heading', { name: 'Verlauf' });
    // German: logs.apply = "Anwenden", logs.reset = "Zurücksetzen"
    expect(screen.getByRole('button', { name: 'Anwenden' })).toBeInTheDocument();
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

    // Fire two WS job:finished events back-to-back → two concurrent loadData
    // calls (fetch #1 then fetch #2).
    emitWs({ type: 'job:finished', payload: { runId: 'r1', jobId: 'job-1', status: 'success' } });
    await waitFor(() => expect(runsResolvers[1]).toBeDefined());
    emitWs({ type: 'job:finished', payload: { runId: 'r2', jobId: 'job-1', status: 'success' } });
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
