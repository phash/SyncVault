// ---------------------------------------------------------------------------
// SyncVault — DashboardPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { DashboardPage } from './DashboardPage.js';

// ---------------------------------------------------------------------------
// Mock useWebSocket (avoid real WebSocket in tests)
// ---------------------------------------------------------------------------

vi.mock('../hooks/useWebSocket.js', () => ({
  useWebSocket: () => ({
    lastEvent: null,
    isConnected: false,
    jobProgress: new Map(),
  }),
}));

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
// Tests
// ---------------------------------------------------------------------------

describe('DashboardPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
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
    expect(screen.getByText('Aktive Jobs')).toBeInTheDocument();
    expect(screen.getByText('Fehler heute')).toBeInTheDocument();
    expect(screen.getByText('Dateien synchronisiert')).toBeInTheDocument();

    // Activity feed should have a run (name appears in feed and quick-run)
    const backupEntries = screen.getAllByText('Test Backup');
    expect(backupEntries.length).toBeGreaterThan(0);
  });

  it('should render error state when service is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    render(<DashboardPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/Service nicht erreichbar/i)).toBeInTheDocument();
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
          retryCount: 3,
          retryDelayMs: 5000,
          versionBackup: false,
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
        retryCount: 3,
        retryDelayMs: 5000,
        versionBackup: false,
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
