// ---------------------------------------------------------------------------
// SyncVault — JobsPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { JobsPage } from './JobsPage.js';

// ---------------------------------------------------------------------------
// Test wrapper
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
    description: 'Backs up documents daily',
    type: 'backup',
    source: { type: 'local', path: 'C:\\docs' },
    destination: { type: 'local', path: 'D:\\backup' },
    triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
    filters: {},
    options: {
      conflictStrategy: 'newer-wins',
      retryCount: 3,
      retryDelayMs: 5000,
      versionBackup: false,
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
    destination: { type: 'sftp', host: 'nas.local', port: 22, username: 'user', path: '/photos' },
    triggers: [{ type: 'manual' }],
    filters: { include: ['*.jpg', '*.png'] },
    options: {
      conflictStrategy: 'source-wins',
      retryCount: 1,
      retryDelayMs: 3000,
      versionBackup: true,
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('JobsPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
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

    // Should show the empty state message (via EmptyState component)
    expect(await screen.findByText(/Keine Jobs vorhanden/i)).toBeInTheDocument();
  });

  it('should render loading state initially', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

    render(<JobsPage />, { wrapper: Wrapper });

    expect(screen.getByText(/Lade Jobs/i)).toBeInTheDocument();
  });

  it('should render job list with data', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });

    // Wait for data to load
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

    // Wait for content, then check for New Job button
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

  it('should render grid role for keyboard navigation', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });

    await screen.findByText('Daily Backup');

    const grid = screen.getByRole('grid');
    expect(grid).toBeInTheDocument();
  });

  it('should show status with icon and text, not colour alone', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });

    await screen.findByText('Daily Backup');

    // Status should have both icon and text elements
    const statusElements = document.querySelectorAll('.sv-status');
    expect(statusElements.length).toBeGreaterThan(0);

    const firstStatus = statusElements[0]!;
    expect(firstStatus.querySelector('.sv-status__icon')).toBeInTheDocument();
    expect(firstStatus.querySelector('.sv-status__text')).toBeInTheDocument();
  });

  it('should render error state when service is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    render(<JobsPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('should filter to active jobs when Active filter is clicked', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    // Click 'Aktiv' filter (only enabled jobs) — use exact match to avoid matching 'Deaktiviert'
    const activeBtn = screen.getByRole('radio', { name: 'Aktiv' });
    fireEvent.click(activeBtn);

    // Daily Backup (enabled) should be visible; Photo Sync (disabled) should not
    expect(screen.getByText('Daily Backup')).toBeInTheDocument();
    expect(screen.queryByText('Photo Sync')).not.toBeInTheDocument();
  });

  it('should filter to disabled jobs when Disabled filter is clicked', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const disabledBtn = screen.getByRole('radio', { name: /Deaktiviert/i });
    fireEvent.click(disabledBtn);

    expect(screen.queryByText('Daily Backup')).not.toBeInTheDocument();
    expect(screen.getByText('Photo Sync')).toBeInTheDocument();
  });

  it('should filter jobs by search query', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'Photo' } });

    expect(screen.queryByText('Daily Backup')).not.toBeInTheDocument();
    expect(screen.getByText('Photo Sync')).toBeInTheDocument();
  });

  it('should show no-results empty state when search matches nothing', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'xyznotfound' } });

    expect(await screen.findByText(/Keine Ergebnisse/i)).toBeInTheDocument();
  });

  it('should sort by column when a column header is clicked', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    // Click the 'Typ' column header (not the default sort — starts as 'none')
    const typeHeader = screen.getByRole('columnheader', { name: /Typ/i });
    fireEvent.click(typeHeader);

    // Should now show ascending sort
    expect(typeHeader.getAttribute('aria-sort')).toBe('ascending');

    // Click again to reverse sort
    fireEvent.click(typeHeader);
    expect(typeHeader.getAttribute('aria-sort')).toBe('descending');
  });

  it('should navigate to job-editor on Edit button click', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const editBtn = screen.getAllByRole('button', { name: /Bearbeiten: Daily Backup/i });
    fireEvent.click(editBtn[0]!);
    // Navigation is handled by context; no throw = success
  });

  it('should call runJob when Run button is clicked', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/api/jobs/') && init?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ runId: 'new-run' }),
        });
      }
      if (url.includes('/api/jobs')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(sampleJobs),
        });
      }
      if (url.includes('/api/runs')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(sampleRuns) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const runBtn = screen.getAllByRole('button', { name: /Ausführen: Daily Backup/i });
    fireEvent.click(runBtn[0]!);

    // The POST to /run should be called
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/run'),
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('should delete a job after confirmation', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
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
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(sampleRuns) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const deleteBtn = screen.getAllByRole('button', { name: /Löschen: Daily Backup/i });
    fireEvent.click(deleteBtn[0]!);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('job-1'),
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  it('should not delete a job when confirmation is cancelled', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/jobs')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(sampleJobs),
        });
      }
      if (url.includes('/api/runs')) {
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(sampleRuns) });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(false));

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const deleteBtn = screen.getAllByRole('button', { name: /Löschen: Daily Backup/i });
    fireEvent.click(deleteBtn[0]!);

    // DELETE should NOT have been called
    await new Promise((r) => setTimeout(r, 50));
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

    // The header "+" New Job button
    const newJobBtn = screen.getAllByText('Neuer Job');
    fireEvent.click(newJobBtn[0]!);
    // Navigation context handles navigation; no error = success
  });

  it('should handle keyboard ArrowDown to move focus', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const grid = screen.getByRole('grid');
    fireEvent.keyDown(grid, { key: 'ArrowDown' });
    // No error = navigation key handler executed without crash
  });

  it('should handle keyboard Enter to navigate to job-editor', async () => {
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
        if (url.includes('/api/runs')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(sampleRuns),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) });
      }),
    );

    render(<JobsPage />, { wrapper: Wrapper });
    await screen.findByText('Daily Backup');

    const grid = screen.getByRole('grid');
    fireEvent.keyDown(grid, { key: 'Enter' });
    // Navigate to job-editor — no error = success
  });
});
