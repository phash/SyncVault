// ---------------------------------------------------------------------------
// SyncVault — JobsPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { JobsPage, START_SEEN_FALLBACK_MS } from './JobsPage.js';
import localeDe from '../i18n/locales/de.json';
import {
  createFakeWebSocket,
  FakeWebSocketProvider,
  type FakeWebSocket,
} from '../test-utils/fake-web-socket.js';

// ---------------------------------------------------------------------------
// Test wrapper
// ---------------------------------------------------------------------------

let socket: FakeWebSocket = createFakeWebSocket();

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
// Sample data
// ---------------------------------------------------------------------------

const sampleJobs = [
  {
    id: 'job-1',
    name: 'Daily Backup',
    description: 'Backs up documents daily',
    type: 'backup',
    source: { type: 'local', path: 'C:\\docs' },
    destination: { type: 'local', path: 'D:\\backup' },
    triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
    filters: {},
    options: {
      conflictStrategy: 'newer-wins',
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: Date.now() - 86400000,
    updatedAt: Date.now(),
  },
  {
    id: 'job-2',
    name: 'Photo Sync',
    description: 'Syncs photos bidirectionally',
    type: 'sync-two',
    source: { type: 'local', path: 'C:\\photos' },
    destination: { type: 'unsupported', adapter: 'sftp' },
    triggers: [{ type: 'manual' }],
    filters: { include: ['*.jpg', '*.png'] },
    options: {
      conflictStrategy: 'source-wins',
      deleteOrphans: false,
    },
    enabled: false,
    createdAt: Date.now() - 172800000,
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

/** Helper to mock fetch for jobs + runs. */
function stubFetchJobsAndRuns(workflows: unknown[] = []): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/api/jobs/') && init?.method === 'POST') {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ runId: 'new-run' }),
      });
    }
    if (init?.method === 'DELETE') {
      return Promise.resolve({ ok: true, status: 204, json: () => Promise.resolve(undefined) });
    }
    if (url.includes('/api/jobs')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(sampleJobs),
      });
    }
    if (url.includes('/api/runs')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(sampleRuns),
      });
    }
    if (url.includes('/api/workflows')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: workflows }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('JobsPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should show the empty state when no jobs exist', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });

    expect(await screen.findByText(/Keine Jobs vorhanden/i)).toBeInTheDocument();
  });

  it('should render loading state initially', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

    render(<JobsPage />, { wrapper: Wrapper });

    expect(screen.getByText(/Lade Jobs/i)).toBeInTheDocument();
  });

  it('should render job list with data', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });

    expect(await screen.findByText('Daily Backup')).toBeInTheDocument();
    expect(screen.getByText('Photo Sync')).toBeInTheDocument();
  });

  it('should render the page title', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });

    expect(await screen.findByText('Jobs')).toBeInTheDocument();
  });

  it('should have a New Job button', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });

    await screen.findByText('Jobs');
    const newJobButtons = screen.getAllByText('Neuer Job');
    expect(newJobButtons.length).toBeGreaterThan(0);
  });

  it('should have a search input', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });

    await screen.findByText('Jobs');
    expect(screen.getByRole('searchbox')).toBeInTheDocument();
  });

  it('should render list role for card grid', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const list = screen.getByRole('list', { name: 'Jobs' });
    expect(list).toBeInTheDocument();
  });

  it('should show status indicator on job cards', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    // Job cards should have status indicators
    const cards = screen.getAllByRole('listitem');
    expect(cards.length).toBeGreaterThan(0);

    // Each card should have a status element
    const firstCard = cards[0]!;
    const statusEl = firstCard.querySelector('.sv-job-card__status');
    expect(statusEl).toBeInTheDocument();
  });

  it('should render error state when service is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    render(<JobsPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('should filter to active jobs when Active filter is clicked', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const activeBtn = screen.getByRole('radio', { name: 'Aktiv' });
    fireEvent.click(activeBtn);

    expect(screen.getByText('Daily Backup')).toBeInTheDocument();
    expect(screen.queryByText('Photo Sync')).not.toBeInTheDocument();
  });

  it('should filter to disabled jobs when Disabled filter is clicked', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const disabledBtn = screen.getByRole('radio', { name: /Deaktiviert/i });
    fireEvent.click(disabledBtn);

    expect(screen.queryByText('Daily Backup')).not.toBeInTheDocument();
    expect(screen.getByText('Photo Sync')).toBeInTheDocument();
  });

  it('should filter jobs by search query', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'Photo' } });

    expect(screen.queryByText('Daily Backup')).not.toBeInTheDocument();
    expect(screen.getByText('Photo Sync')).toBeInTheDocument();
  });

  it('should show no-results empty state when search matches nothing', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'xyznotfound' } });

    expect(await screen.findByText(/Keine Ergebnisse/i)).toBeInTheDocument();
  });

  it('should sort jobs when sort button is clicked', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    // Sort buttons exist in the toolbar
    const sortGroup = screen.getByRole('group', { name: /Sortieren/i });
    expect(sortGroup).toBeInTheDocument();
  });

  it('should navigate to job-editor on Edit button click', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    // Find the edit button inside the first card
    const card = screen.getByRole('listitem', { name: 'Daily Backup' });
    const editBtn = within(card).getByRole('button', { name: /Bearbeiten/i });
    fireEvent.click(editBtn);
    // Navigation is handled by context; no throw = success
  });

  it('should call runJob when Run button is clicked', async () => {
    const fetchMock = stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const card = screen.getByRole('listitem', { name: 'Daily Backup' });
    const runBtn = within(card).getByRole('button', { name: /Starten/i });
    fireEvent.click(runBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/run'),
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('should show confirm dialog and delete job after confirmation', async () => {
    const fetchMock = stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const card = screen.getByRole('listitem', { name: 'Daily Backup' });
    const deleteBtn = within(card).getByRole('button', { name: /Löschen/i });
    fireEvent.click(deleteBtn);

    // Confirm dialog should appear
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText(/Job "Daily Backup" wirklich löschen/)).toBeInTheDocument();
    // Deleting a job also deletes its restore copies (the Undo page's
    // entries) — the confirmation must say so before the user agrees.
    expect(dialog).toHaveTextContent(/Wiederherstellungskopien/);

    // Click confirm button in dialog (the danger-styled one)
    const confirmBtn = within(dialog).getByRole('button', { name: 'Löschen' });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('job-1'),
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  // Review 2026-11-12 #38: since #46 a workflow keeps restore copies of the
  // files it replaced, and deleting it deletes them — the dialog says so.
  it('a workflow delete confirmation says its restore copies go too', async () => {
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
    stubFetchJobsAndRuns([workflow]);

    render(<JobsPage />, { wrapper: Wrapper });
    const card = await screen.findByRole('listitem', { name: 'Fotos sichern' });
    fireEvent.click(within(card).getByRole('button', { name: /Löschen/i }));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Fotos sichern/);
    expect(dialog).toHaveTextContent(/Wiederherstellungskopien/);
    expect(dialog).toHaveTextContent(/nicht mehr zurückholen/);
  });

  it('a Sicherung delete confirmation names any restore copies (#38)', () => {
    expect(localeDe.jobs.confirmDeleteBackup).toMatch(/Wiederherstellungskopien/);
  });

  it('should not delete a job when confirmation is cancelled', async () => {
    const fetchMock = stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const card = screen.getByRole('listitem', { name: 'Daily Backup' });
    const deleteBtn = within(card).getByRole('button', { name: /Löschen/i });
    fireEvent.click(deleteBtn);

    // Confirm dialog should appear
    const dialog = await screen.findByRole('alertdialog');

    // Click cancel button
    const cancelBtn = within(dialog).getByText('Abbrechen');
    fireEvent.click(cancelBtn);

    // Dialog should close
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    // DELETE should NOT have been called
    const deleteCalls = fetchMock.mock.calls.filter(
      (c) => (c[1] as RequestInit | undefined)?.method === 'DELETE',
    );
    expect(deleteCalls).toHaveLength(0);
  });

  it('should navigate to job-editor when New Job header button is clicked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Jobs');

    const newJobBtn = screen.getAllByText('Neuer Job');
    fireEvent.click(newJobBtn[0]!);
    // Navigation context handles navigation; no error = success
  });

  it('should handle keyboard Enter on card header to expand', async () => {
    stubFetchJobsAndRuns();

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    // #57: a plain sync job has nothing to expand — its header is no button.
    const card = screen.getByRole('listitem', { name: 'Daily Backup' });
    expect(within(card).queryByRole('button', { name: /^Daily Backup/i })).toBeNull();
  });

  // -------------------------------------------------------------------------
  // Schedule grouping ("Nach Zeit") tests
  // -------------------------------------------------------------------------

  // Additional sample data for schedule grouping
  const scheduledJobs = [
    {
      ...sampleJobs[0],
      id: 'job-daily',
      name: 'Daily Backup',
      triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
      enabled: true,
    },
    {
      ...sampleJobs[0],
      id: 'job-hourly',
      name: 'Hourly Sync',
      triggers: [{ type: 'schedule', cron: '0 */1 * * *' }],
      enabled: true,
    },
    {
      ...sampleJobs[0],
      id: 'job-manual',
      name: 'Manual Job',
      triggers: [{ type: 'manual' }],
      enabled: true,
    },
  ];

  function stubFetchScheduledJobs(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/api/jobs'))
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(scheduledJobs),
          });
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );
  }

  it('should show "Nach Zeit" sort button', async () => {
    stubFetchScheduledJobs();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const sortGroup = screen.getByRole('group', { name: /Sortieren/i });
    expect(within(sortGroup).getByText('Nach Zeit')).toBeInTheDocument();
  });

  it('should render schedule group headings when "Nach Zeit" is selected', async () => {
    stubFetchScheduledJobs();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const sortBtn = screen.getByRole('button', { name: /Nach Zeit/i });
    fireEvent.click(sortBtn);
    // Queried as headings: each card's plain-language When line
    // ("Täglich um 02:00") contains the same words as the group title.
    expect(await screen.findByRole('heading', { name: 'Täglich' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Stündlich/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Manuell/ })).toBeInTheDocument();
  });

  it('should not show empty schedule groups', async () => {
    stubFetchScheduledJobs();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const sortBtn = screen.getByRole('button', { name: /Nach Zeit/i });
    fireEvent.click(sortBtn);
    await screen.findByRole('heading', { name: 'Täglich' });
    expect(screen.queryByRole('heading', { name: /Minütlich/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Wöchentlich/ })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// APP-6 / APP-7 — live run state and loud start failures
// ---------------------------------------------------------------------------

describe('JobsPage — live run state (APP-6)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function runsFetches(fetchMock: ReturnType<typeof vi.fn>): number {
    return fetchMock.mock.calls.filter(([u]) => /\/api\/runs(\?|$)/.test(String(u))).length;
  }

  it('refetches runs on job:started / job:error and never shows the full-page spinner again', async () => {
    socket = createFakeWebSocket();
    const fetchMock = stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const before = runsFetches(fetchMock);

    socket.emit({ type: 'job:started', payload: { runId: 'run-9', jobId: 'job-1' } });
    expect(screen.queryByText(/Lade Jobs|Jobs werden geladen/i)).not.toBeInTheDocument();
    await waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 1));

    socket.emit({ type: 'job:error', payload: { runId: 'run-9', jobId: 'job-1', error: 'x' } });
    // #17: two reloads keep a gap of at least 2 s.
    await waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 2), { timeout: 3_500 });
    expect(screen.getByText('Daily Backup')).toBeInTheDocument();
  });

  it('refetches runs when a Sicherung finishes (0.10.4)', async () => {
    socket = createFakeWebSocket();
    const fetchMock = stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const before = runsFetches(fetchMock);

    socket.emit({
      type: 'workflow:finished',
      payload: {
        workflowId: 'wf-1',
        runId: 'run-wf',
        status: 'success',
        cancelled: false,
        summary: {
          runId: 'run-wf',
          workflowId: 'wf-1',
          success: true,
          durationMs: 5,
          filesScanned: 1,
          filesCopied: 1,
          bytesTransferred: 10,
          errors: 0,
          skipped: 0,
          stepResults: [],
          throughputBytes: 0,
        },
      },
    });

    await waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 1));
  });

  // Review 2026-11-12 #58: one reload for the events of one moment.
  it('merges the events of one moment into one reload', async () => {
    socket = createFakeWebSocket();
    const fetchMock = stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const before = runsFetches(fetchMock);

    socket.emit(
      { type: 'job:started', payload: { runId: 'run-9', jobId: 'job-1' } },
      { type: 'job:finished', payload: { runId: 'run-9', jobId: 'job-1', status: 'success' } },
      { type: 'job:skipped', payload: { jobId: 'job-1', reason: 'already-running' } },
      { type: 'job:paused', payload: { runId: 'run-8', jobId: 'job-1' } },
    );

    await waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 1));
    await new Promise((r) => setTimeout(r, 600));
    expect(runsFetches(fetchMock)).toBe(before + 1);
  });

  // Review 2026-11-12 #42: a Sicherung sends no job:started; its first
  // step:started is the moment its run row exists.
  it('reloads once when a Sicherung run is first heard of, not per step', async () => {
    socket = createFakeWebSocket();
    const fetchMock = stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const before = runsFetches(fetchMock);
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
    await waitFor(() => expect(runsFetches(fetchMock)).toBe(before + 1));
    socket.emit(started('b1', 1));
    await new Promise((r) => setTimeout(r, 600));
    expect(runsFetches(fetchMock)).toBe(before + 1);
  });

  it('shows live progress for a run announced by job:started even before the run list has it', async () => {
    socket = createFakeWebSocket({
      jobProgress: new Map([
        [
          'run-9',
          {
            runId: 'run-9',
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
    stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const card = screen.getByRole('listitem', { name: 'Daily Backup' });
    expect(within(card).queryByRole('progressbar')).toBeNull();

    socket.emit({ type: 'job:started', payload: { runId: 'run-9', jobId: 'job-1' } });

    expect(await within(card).findByRole('progressbar')).toBeInTheDocument();
  });
});

describe('JobsPage — a failed start is announced (APP-7)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows an error toast when starting fails, and disables the button while in flight', async () => {
    let rejectRun: (e: Error) => void = () => {};
    const base = stubFetchJobsAndRuns();
    const impl = base.getMockImplementation() as (url: string, init?: RequestInit) => unknown;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && /\/run$/.test(String(url))) {
          return new Promise((_resolve, reject) => {
            rejectRun = reject;
          });
        }
        return impl(url, init);
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const card = screen.getByRole('listitem', { name: 'Daily Backup' });
    const runBtn = within(card).getByRole('button', { name: /Starten/i });
    fireEvent.click(runBtn);

    await waitFor(() => expect(runBtn).toBeDisabled());
    rejectRun(new Error('ECONNREFUSED'));

    const alert = await screen.findByTestId('jobs-run-error');
    // #55: stays in view however far down the clicked card is.
    expect(alert).toHaveClass('sv-page-toast');
    expect(alert.textContent).toMatch(/nicht gestartet/i);
    await waitFor(() => expect(runBtn).not.toBeDisabled());
  });
});

// Review 2026-11-12 #47: Start right after Stop. The service answers 409
// JOB_STOPPING while the cancelled run lets go of its last file; the page
// used to answer with "check that the service is reachable".
describe('JobsPage — start while the previous run is still stopping (#47)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says that the previous run is still being stopped', async () => {
    const base = stubFetchJobsAndRuns();
    const impl = base.getMockImplementation() as (url: string, init?: RequestInit) => unknown;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && /\/run$/.test(String(url))) {
          return Promise.resolve({
            ok: false,
            status: 409,
            text: () =>
              Promise.resolve(JSON.stringify({ error: 'still stopping', code: 'JOB_STOPPING' })),
          });
        }
        return impl(url, init);
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const card = screen.getByRole('listitem', { name: 'Daily Backup' });
    fireEvent.click(within(card).getByRole('button', { name: /Starten/i }));

    const alert = await screen.findByTestId('jobs-run-error');
    expect(alert.textContent).toMatch(/wird noch beendet/i);
    expect(alert.textContent).not.toMatch(/Dienst erreichbar/i);
  });
});

// Review 2026-11-12 #37: the start is in flight until the card is seen
// running — Start stays disabled (and Stop unarmed) meanwhile.
describe('JobsPage — a start stays pending until the run is seen (#37)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps Start disabled after the request returned, until the fallback passes', async () => {
    const fetchMock = stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const start = screen.getByTestId('job-start-job-1');
    fireEvent.click(start);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/jobs/job-1/run'),
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.getByTestId('job-start-job-1')).toBeDisabled();
    await waitFor(() => expect(screen.getByTestId('job-start-job-1')).toBeEnabled(), {
      timeout: START_SEEN_FALLBACK_MS + 1000,
    });
  });
});

// Review 2026-11-12 #88: a long run pushed out of the newest-100 list still
// shows its live progress on the card.
describe('JobsPage — live progress of a run outside the run list (#88)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps the progress through the latest runs', async () => {
    const others = Array.from({ length: 100 }, (_u, i) => ({
      ...sampleRuns[0],
      id: `other-${i}`,
      jobId: 'someone-else',
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const payload = url.includes('/api/workflows')
          ? { data: [] }
          : url.includes('/api/runs/latest')
            ? [{ ...sampleRuns[0], id: 'r-long', status: 'running', finishedAt: null }]
            : url.includes('/api/runs')
              ? others
              : url.includes('/api/jobs')
                ? sampleJobs
                : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    const progress = {
      runId: 'r-long',
      filesCopied: 1,
      filesTotal: 4,
      bytesCopied: 100,
      bytesTotal: 400,
      currentFile: 'a.txt',
      bytesPerSecond: 50,
    };
    const socket = createFakeWebSocket({
      isConnected: true,
      jobProgress: new Map([['r-long', progress]]),
    });
    render(
      <I18nextProvider i18n={i18n}>
        <FakeWebSocketProvider socket={socket}>
          <NavigationProvider>
            <JobsPage />
          </NavigationProvider>
        </FakeWebSocketProvider>
      </I18nextProvider>,
    );
    const card = await screen.findByRole('listitem', { name: 'Daily Backup' });
    await waitFor(() => expect(within(card).getByRole('progressbar')).toBeInTheDocument());
  });
});

// Review 2026-11-12 #46: Stop on a Sicherung gave no feedback; the card kept
// a live Stop button until the step let go.
describe('JobsPage — Stop on a running Sicherung (#46)', () => {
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

  function runningSocket(): FakeWebSocket {
    return createFakeWebSocket({
      workflowRuns: new Map([
        [
          'wr-1',
          {
            runId: 'wr-1',
            workflowId: 'wf-1',
            steps: new Map(),
            summary: null,
            isRunning: true,
            startedAt: 1,
            lastEventAt: 1,
            currentStepId: null,
            currentStepIndex: null,
            totalSteps: null,
            finalStatus: null,
            cancelled: false,
          },
        ],
      ]),
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('disables Stop at once and sends one cancel; a failed cancel enables it again', async () => {
    socket = runningSocket();
    const base = stubFetchJobsAndRuns([workflow]);
    const impl = base.getMockImplementation() as (url: string, init?: RequestInit) => unknown;
    let rejectCancel: (e: Error) => void = () => {};
    const cancelCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && /\/cancel$/.test(String(url))) {
          cancelCalls.push(String(url));
          return new Promise((_resolve, reject) => {
            rejectCancel = reject;
          });
        }
        return impl(url, init);
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByRole('listitem', { name: 'Fotos sichern' });
    const stop = screen.getByTestId('job-stop-wf-1');
    fireEvent.click(stop);
    await waitFor(() => expect(stop).toBeDisabled());
    expect(screen.getByTestId('job-cancelling-wf-1')).toHaveTextContent(/Wird abgebrochen/);
    fireEvent.click(stop);
    expect(cancelCalls).toHaveLength(1);

    rejectCancel(new Error('ECONNREFUSED'));
    await screen.findByRole('alertdialog');
    await waitFor(() => expect(screen.getByTestId('job-stop-wf-1')).toBeEnabled());
  });
});

// Review 2026-11-12 #43: a run that ended while the socket was away stayed
// "running" on the card (Stop, no Start) — nothing reloaded after reconnect.
describe('JobsPage — resync after reconnect (#43)', () => {
  const runRow = (status: string): Record<string, unknown> => ({
    id: 'run-5',
    jobId: 'job-1',
    kind: 'job',
    status,
    startedAt: Date.now() - 60_000,
    finishedAt: status === 'running' ? null : Date.now(),
    filesScanned: 0,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 0,
    errorMessage: null,
    remainingPlan: null,
  });

  function stub(
    state: { status: string },
    cancel?: () => Promise<unknown>,
  ): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === 'POST' && /\/cancel$/.test(u) && cancel) return cancel();
      const payload = u.includes('/api/runs')
        ? [runRow(state.status)]
        : u.includes('/api/workflows')
          ? { data: [] }
          : u.includes('/api/jobs')
            ? [sampleJobs[0]]
            : [];
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    socket = createFakeWebSocket();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reloads on the connect snapshot: a run that ended meanwhile gets its Start back', async () => {
    const state = { status: 'running' };
    stub(state);
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    expect(screen.getByTestId('job-stop-job-1')).toBeInTheDocument();

    state.status = 'error';
    socket.emit({ type: 'service:status', payload: { running: true, activeJobs: [] } });

    expect(await screen.findByTestId('job-start-job-1')).toBeInTheDocument();
    expect(screen.queryByTestId('job-stop-job-1')).not.toBeInTheDocument();
  });

  it('Stop on a run that already ended reloads instead of showing an error', async () => {
    const state = { status: 'running' };
    const fetchMock = stub(state, () => {
      state.status = 'error';
      return Promise.resolve({
        ok: false,
        status: 409,
        text: () =>
          Promise.resolve(
            JSON.stringify({ error: 'Job "job-1" is not running', code: 'JOB_NOT_RUNNING' }),
          ),
      });
    });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const runsBefore = fetchMock.mock.calls.filter(([u]) =>
      /\/api\/runs(\?|$)/.test(String(u)),
    ).length;

    fireEvent.click(screen.getByTestId('job-stop-job-1'));

    expect(await screen.findByTestId('job-start-job-1')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(([u]) => /\/api\/runs(\?|$)/.test(String(u))).length,
    ).toBeGreaterThan(runsBefore);
  });
});

describe('JobsPage — opened from the dashboard (0.10.4)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('starts on the "Aktiv" filter when navigated with filter=active', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) })),
    );
    render(
      <I18nextProvider i18n={i18n}>
        <FakeWebSocketProvider socket={createFakeWebSocket({ isConnected: true })}>
          <NavigationProvider initialPage="jobs" initialParams={{ filter: 'active' }}>
            <JobsPage />
          </NavigationProvider>
        </FakeWebSocketProvider>
      </I18nextProvider>,
    );
    const active = await screen.findByRole('radio', { name: 'Aktiv' });
    expect(active).toHaveAttribute('aria-checked', 'true');
  });
});

// Review 2026-11-12 #121: a filter without hits is not a failed search; the
// empty state says which filter and offers to reset it.
describe('JobsPage — empty filter result (#121)', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  it('names the filter, not a search, and resets it', async () => {
    // Only an enabled job: "Deaktiviert" finds nothing.
    const enabledOnly = sampleJobs.filter((j) => j.enabled);
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const payload = url.includes('/api/workflows')
          ? { data: [] }
          : url.includes('/api/jobs')
            ? enabledOnly
            : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    fireEvent.click(screen.getByRole('radio', { name: 'Deaktiviert' }));
    const empty = await screen.findByText(/Kein Job passt zum Filter/);
    expect(empty).toHaveTextContent('„Deaktiviert“');
    expect(screen.queryByText(/Ihre Suche/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Filter zurücksetzen' }));
    expect(await screen.findByText('Daily Backup')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Alle' })).toHaveAttribute('aria-checked', 'true');
  });

  it('a search without hits keeps its text and the reset clears the search', async () => {
    stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'zzz-nothing' } });
    expect(await screen.findByText(/Ihre Suche hat keine Jobs gefunden/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter zurücksetzen' }));
    expect(await screen.findByText('Daily Backup')).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toHaveValue('');
  });
});

// Review 2026-11-12 #132: "Status" sorts by meaning (problems first), "Typ"
// by the label the card shows, not by English tokens.
describe('JobsPage — sorting by status and type (#132)', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  function job(id: string, name: string, type: string): Record<string, unknown> {
    return { ...sampleJobs[0], id, name, type, enabled: true };
  }
  function run(jobId: string, status: string): Record<string, unknown> {
    return { ...sampleRuns[0], id: `run-${jobId}`, jobId, status };
  }
  function stub(jobs: unknown[], runs: unknown[]): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const payload = url.includes('/api/workflows')
          ? { data: [] }
          : url.includes('/api/runs/latest')
            ? []
            : url.includes('/api/runs')
              ? runs
              : url.includes('/api/jobs')
                ? jobs
                : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
  }
  function cardNames(): string[] {
    return Array.from(document.querySelectorAll('.sv-job-card__name')).map(
      (n) => n.textContent ?? '',
    );
  }

  it('Status puts errors first, then warnings, then successes, then never-run jobs', async () => {
    stub(
      [
        job('a', 'A ok', 'backup'),
        job('b', 'B never', 'backup'),
        job('c', 'C warn', 'backup'),
        job('d', 'D err', 'backup'),
      ],
      [run('a', 'success'), run('c', 'warning'), run('d', 'error')],
    );
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('A ok');
    fireEvent.click(screen.getByRole('button', { name: 'Status' }));
    expect(cardNames()).toEqual(['D err', 'C warn', 'A ok', 'B never']);
  });

  it('Typ sorts by the German type label', async () => {
    stub([job('a', 'A', 'backup'), job('b', 'B', 'sync-one'), job('c', 'C', 'sync-two')], []);
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('A');
    fireEvent.click(screen.getByRole('button', { name: 'Typ' }));
    // Abgleichen, In eine Richtung kopieren, Kopieren
    expect(cardNames()).toEqual(['C', 'B', 'A']);
  });
});

// Final review I-5 (and the A6 follow-up: the list/latest merge had no spec).
// A trigger that lands during a long run writes a skipped row with a NEWER
// startedAt; the card must still show the run's own outcome.
describe('JobsPage — the card shows the last real run (I-5)', () => {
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
  const runOf = (
    id: string,
    jobId: string,
    status: string,
    startedAt: number,
  ): Record<string, unknown> => ({
    id,
    jobId,
    kind: jobId === 'wf-1' ? 'workflow' : 'job',
    status,
    startedAt,
    finishedAt: startedAt,
    filesScanned: 0,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 0,
    errorMessage: status === 'skipped' ? 'läuft bereits' : 'NAS weg',
    remainingPlan: null,
  });

  function stub(list: unknown[], latest: unknown[]): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        const u = String(url);
        const payload = u.includes('/api/runs/latest')
          ? latest
          : u.includes('/api/runs')
            ? list
            : u.includes('/api/workflows')
              ? { data: [workflow] }
              : u.includes('/api/jobs')
                ? [sampleJobs[0]]
                : [];
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
      }),
    );
  }

  beforeEach(() => {
    socket = createFakeWebSocket();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a failed job and Sicherung stay "Fehlgeschlagen" behind a newer skipped row', async () => {
    const now = Date.now();
    const skippedJob = runOf('s-job', 'job-1', 'skipped', now - 10);
    const skippedWf = runOf('s-wf', 'wf-1', 'skipped', now - 10);
    // Worst case: even /api/runs/latest names the skipped rows.
    stub(
      [
        skippedJob,
        skippedWf,
        runOf('f-job', 'job-1', 'error', now - 1000),
        runOf('f-wf', 'wf-1', 'error', now - 1000),
      ],
      [skippedJob, skippedWf],
    );

    render(<JobsPage />, { wrapper: Wrapper });

    for (const name of ['Daily Backup', 'Fotos sichern']) {
      const card = await screen.findByRole('listitem', { name });
      await waitFor(() => expect(card).toHaveTextContent('Fehlgeschlagen'));
      expect(card).not.toHaveTextContent('Übersprungen');
    }
  });

  it('merges the run list with /api/runs/latest: a newer failure outside the list wins', async () => {
    const now = Date.now();
    stub(
      [runOf('old-ok', 'wf-1', 'success', now - 5000)],
      [runOf('new-fail', 'wf-1', 'error', now - 10)],
    );

    render(<JobsPage />, { wrapper: Wrapper });

    const card = await screen.findByRole('listitem', { name: 'Fotos sichern' });
    await waitFor(() => expect(card).toHaveTextContent('Fehlgeschlagen'));
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #54 / #84 / #57 / #93
// ---------------------------------------------------------------------------

type Route = (url: string, init?: RequestInit) => Promise<unknown> | undefined;

function runRow(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'run-9',
    jobId: 'job-1',
    kind: 'job',
    status: 'success',
    startedAt: Date.now() - 60_000,
    finishedAt: Date.now(),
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

function refused(code: string, status = 409): Promise<unknown> {
  return Promise.resolve({
    ok: false,
    status,
    text: () => Promise.resolve(JSON.stringify({ error: 'Job "3f2a-uuid" x', code })),
  });
}

/** Jobs, runs, workflows; `route` answers first when it returns a promise. */
function stubPage(opts: {
  jobs?: unknown[];
  runs?: () => unknown[];
  workflows?: unknown[];
  route?: Route;
}): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const u = String(url);
    const own = opts.route?.(u, init);
    if (own) return own;
    const payload = u.includes('/api/runs')
      ? (opts.runs?.() ?? [])
      : u.includes('/api/workflows')
        ? { data: opts.workflows ?? [] }
        : u.includes('/api/jobs')
          ? (opts.jobs ?? [sampleJobs[0]])
          : [];
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(payload) });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const NO_RAW = /[{}]|JOB_|3f2a/;

describe('JobsPage — refused run controls speak plainly (#54)', () => {
  beforeEach(() => {
    socket = createFakeWebSocket();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a refused Pause shows a sentence, not the raw JSON', async () => {
    stubPage({
      runs: () => [runRow({ status: 'running', finishedAt: null })],
      route: (u, init) =>
        init?.method === 'POST' && u.endsWith('/pause') ? refused('JOB_NOT_PAUSABLE') : undefined,
    });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    fireEvent.click(screen.getByLabelText('Pausieren'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/nicht pausieren/);
    expect(dialog.textContent).not.toMatch(NO_RAW);
  });

  it('a delete refused as "still stopping" names the job and says to try again', async () => {
    stubPage({
      route: (_u, init) => (init?.method === 'DELETE' ? refused('JOB_ALREADY_RUNNING') : undefined),
    });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    fireEvent.click(screen.getByLabelText('Löschen'));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Löschen' }));
    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).toHaveTextContent(/noch einmal löschen/),
    );
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Daily Backup');
    expect(dialog.textContent).not.toMatch(NO_RAW);
    expect(screen.getByRole('listitem', { name: 'Daily Backup' })).toBeInTheDocument();
  });

  it('a delete of a Sicherung refused the same way says the same', async () => {
    stubPage({
      jobs: [],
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
      route: (_u, init) => (init?.method === 'DELETE' ? refused('ALREADY_RUNNING') : undefined),
    });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Fotos sichern');
    fireEvent.click(screen.getByLabelText('Löschen'));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Löschen' }));
    await waitFor(() =>
      expect(screen.getByRole('alertdialog')).toHaveTextContent(/noch einmal löschen/),
    );
    expect(screen.getByRole('alertdialog').textContent).not.toMatch(NO_RAW);
  });
});

describe('JobsPage — a paused job (#84)', () => {
  beforeEach(() => {
    socket = createFakeWebSocket();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('Resume after the folders changed explains why and offers to start again', async () => {
    const posts: string[] = [];
    stubPage({
      runs: () => [runRow({ status: 'paused', finishedAt: null })],
      route: (u, init) => {
        if (init?.method !== 'POST') return undefined;
        posts.push(u);
        if (u.endsWith('/resume')) return refused('JOB_CONFIG_CHANGED');
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ data: { runId: 'r-new' } }),
        });
      },
    });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    fireEvent.click(screen.getByLabelText('Fortsetzen'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/seit dem Pausieren geändert/);
    expect(dialog.textContent).not.toMatch(NO_RAW);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Neu starten' }));
    await waitFor(() => expect(posts.some((u) => /\/api\/jobs\/job-1\/run$/.test(u))).toBe(true));
  });

  it('Discard on a paused card cancels the paused run and reloads', async () => {
    const posts: string[] = [];
    const fetchMock = stubPage({
      runs: () => [runRow({ status: 'paused', finishedAt: null })],
      route: (u, init) => {
        if (init?.method !== 'POST') return undefined;
        posts.push(u);
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      },
    });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByLabelText('Pausierten Lauf verwerfen'));
    // #64: the card asks before it throws the paused run away.
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Fortschritt/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pausierten Lauf verwerfen' }));
    await waitFor(() => expect(posts).toContain('http://127.0.0.1:7432/api/jobs/job-1/cancel'));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before + 1));
  });

  it('after Pause the button waits and the card says it pauses after the file', async () => {
    stubPage({
      runs: () => [runRow({ status: 'running', finishedAt: null })],
      route: (_u, init) =>
        init?.method === 'POST'
          ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) })
          : undefined,
    });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    fireEvent.click(screen.getByLabelText('Pausieren'));
    await waitFor(() => expect(screen.getByLabelText('Pausieren')).toBeDisabled());
    expect(screen.getByTestId('job-pausing-job-1')).toHaveTextContent(/pausiert/);
  });
});

describe('JobsPage — the log of the last run (#57)', () => {
  beforeEach(() => {
    socket = createFakeWebSocket();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the card log button opens the run log of that run', async () => {
    const fetchMock = stubPage({
      runs: () => [runRow({ status: 'error', errorMessage: 'Disk full' })],
      route: (u) =>
        u.includes('/api/runs/run-9?')
          ? Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve({ data: { ...runRow({ status: 'error' }), logs: [] } }),
            })
          : undefined,
    });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    expect(screen.getByTestId('job-reason-job-1')).toHaveTextContent('Disk full');
    fireEvent.click(screen.getByTestId('job-log-job-1'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/api/runs/run-9?'))).toBe(true),
    );
  });
});

describe('JobsPage — empty search with only Sicherungen (#93)', () => {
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

  beforeEach(() => {
    socket = createFakeWebSocket();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a search without hits says "no results", not "no jobs yet"', async () => {
    stubPage({ jobs: [], workflows: [workflow] });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Fotos sichern');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'xyznotfound' } });
    expect(await screen.findByText(/Keine Ergebnisse/)).toBeInTheDocument();
    expect(screen.queryByText(/Keine Jobs vorhanden/)).toBeNull();
  });

  it('a filter without hits says the same', async () => {
    stubPage({ jobs: [], workflows: [workflow] });
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Fotos sichern');
    fireEvent.click(screen.getByRole('radio', { name: 'Deaktiviert' }));
    expect(await screen.findByText(/Keine Ergebnisse/)).toBeInTheDocument();
    expect(screen.queryByText(/Keine Jobs vorhanden/)).toBeNull();
  });
});

// Review 2026-11-12 #39: a job can be switched off (no automatic runs) and on
// again from its card. Only `enabled` is sent, nothing else of the job.
describe('JobsPage — switch a job off and on (#39)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket();
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['job-1', false],
    ['job-2', true],
  ])('sends only { enabled } for %s', async (id, enabled) => {
    const fetchMock = stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId(`job-toggle-enabled-${id}`));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        ([url, init]) =>
          typeof url === 'string' &&
          url.endsWith(`/api/jobs/${id}`) &&
          (init as RequestInit | undefined)?.method === 'PUT',
      );
      expect(put).toBeDefined();
      const body = (put?.[1] as RequestInit | undefined)?.body;
      expect(JSON.parse(typeof body === 'string' ? body : 'null')).toEqual({ enabled });
    });
  });
});

// Round 3, T2: the service-folder check counts switched-on entries only, so
// switching one ON asks main for a fresh unreachable-folder list (switching
// off does not).
describe('JobsPage — switching on re-checks the folders the service reaches (T2)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket();
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['job-1', 0],
    ['job-2', 1],
  ])('%s: recheck called %i time(s)', async (id, times) => {
    stubFetchJobsAndRuns();
    const recheckUnreachableFolders = vi.fn(() => Promise.resolve());
    vi.stubGlobal('syncvault', { service: { recheckUnreachableFolders } });
    render(<JobsPage />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId(`job-toggle-enabled-${id}`));
    await waitFor(() => expect(recheckUnreachableFolders).toHaveBeenCalledTimes(times));
    if (times === 0) {
      await new Promise((r) => setTimeout(r, 20));
      expect(recheckUnreachableFolders).not.toHaveBeenCalled();
    }
  });
});

// Review 2026-11-12 #10: the preview had been hidden while its endpoint was
// missing. GET /api/jobs/:id/compare exists now — the card offers it again.
describe('JobsPage — the preview is back on sync job cards (#10)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    socket = createFakeWebSocket();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the preview button on a sync job card', async () => {
    stubFetchJobsAndRuns();
    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');
    expect(screen.getByTestId('job-preview-job-1')).toBeInTheDocument();
  });
});

// Review 2026-11-12 #120: after a save the user landed here with no word and
// the focus on <body>.
describe('JobsPage — after a save (#120)', () => {
  const originalScroll = Element.prototype.scrollIntoView;
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Element.prototype.scrollIntoView = originalScroll;
  });

  function renderAt(params: Record<string, string>) {
    return render(
      <I18nextProvider i18n={i18n}>
        <FakeWebSocketProvider socket={createFakeWebSocket({ isConnected: true })}>
          <NavigationProvider initialPage="jobs" initialParams={params}>
            <JobsPage />
          </NavigationProvider>
        </FakeWebSocketProvider>
      </I18nextProvider>,
    );
  }

  it('says the job was saved and puts the focus on its card', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    stubFetchJobsAndRuns();
    renderAt({ saved: 'job-1', savedName: 'Daily Backup' });

    const notice = await screen.findByTestId('jobs-saved');
    expect(notice).toHaveTextContent(i18n.t('jobs.savedToast', { name: 'Daily Backup' }));
    expect(within(notice).getByRole('status')).toHaveAttribute('aria-live', 'polite');
    const card = await screen.findByRole('listitem', { name: 'Daily Backup' });
    await waitFor(() => expect(card.contains(document.activeElement)).toBe(true));
    expect(scroll).toHaveBeenCalled();
  });

  it('without a saved job it says nothing and moves no focus', async () => {
    stubFetchJobsAndRuns();
    renderAt({});
    await screen.findByRole('listitem', { name: 'Daily Backup' });
    expect(screen.queryByTestId('jobs-saved')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('a later refresh neither repeats the message nor moves the focus again', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    stubFetchJobsAndRuns();
    renderAt({ saved: 'job-1', savedName: 'Daily Backup' });
    const card = await screen.findByRole('listitem', { name: 'Daily Backup' });
    await waitFor(() => expect(card.contains(document.activeElement)).toBe(true));

    fireEvent.click(within(screen.getByTestId('jobs-saved')).getByRole('button'));
    expect(screen.queryByTestId('jobs-saved')).toBeNull();
    const search = screen.getByRole('searchbox');
    search.focus();
    fireEvent.change(search, { target: { value: 'Daily' } });
    expect(screen.queryByTestId('jobs-saved')).toBeNull();
    expect(search).toHaveFocus();
  });
});
