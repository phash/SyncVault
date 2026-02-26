// ---------------------------------------------------------------------------
// SyncVault — JobsPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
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
    expect(
      await screen.findByText(/Keine Jobs vorhanden/i),
    ).toBeInTheDocument();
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
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(sampleRuns),
        });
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
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(sampleRuns),
        });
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
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    );

    render(<JobsPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });
});
