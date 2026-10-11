import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { BackupStagingSettings } from './BackupStagingSettings.js';

const DEFAULT = 'C:\\temp';
const CHOSEN = 'D:\\Arbeitsordner';

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

interface MockOptions {
  stored?: string | null;
  putStatus?: number;
  putError?: Record<string, unknown>;
  getFails?: boolean;
}

function createMockFetch(options: MockOptions = {}) {
  let stored: string | null = options.stored ?? null;
  const { putStatus = 204, putError = {}, getFails = false } = options;
  return vi.fn().mockImplementation((url: string, init?: RequestInit) => {
    if (url.includes('/settings/backup-staging') && init?.method === 'PUT') {
      if (putStatus >= 400) {
        return Promise.resolve({
          ok: false,
          status: putStatus,
          text: () => Promise.resolve(JSON.stringify(putError)),
        });
      }
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as {
        path: string | null;
      };
      stored = body.path;
      return Promise.resolve({ ok: true, status: 204, json: () => Promise.resolve({}) });
    }
    if (url.includes('/settings/backup-staging')) {
      if (getFails) {
        return Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('boom') });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({ data: { stored, effective: stored ?? DEFAULT, defaultPath: DEFAULT } }),
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data: null }) });
  });
}

// Stub the bridge, never `window` (CLAUDE.md harness trap).
function mockFolderPick(dir: string | null): void {
  vi.stubGlobal('syncvault', {
    service: { getAuthToken: vi.fn().mockResolvedValue(null) },
    dialog: { openDirectory: vi.fn().mockResolvedValue(dir) },
  });
}

function putPaths(fetchMock: ReturnType<typeof vi.fn>): Array<string | null> {
  return fetchMock.mock.calls
    .filter((call) => (call[1] as RequestInit | undefined)?.method === 'PUT')
    .map(
      (call) =>
        (JSON.parse((call[1] as RequestInit).body as string) as { path: string | null }).path,
    );
}

describe('BackupStagingSettings', () => {
  beforeEach(() => {
    mockFolderPick(CHOSEN);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the effective folder and marks it as the default', async () => {
    vi.stubGlobal('fetch', createMockFetch());
    render(<BackupStagingSettings />, { wrapper: Wrapper });

    expect(await screen.findByTestId('backup-staging-path')).toHaveTextContent(DEFAULT);
    expect(screen.getByTestId('backup-staging-default')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-staging-reset')).not.toBeInTheDocument();
  });

  it('shows a chosen folder without the default mark and offers a reset', async () => {
    vi.stubGlobal('fetch', createMockFetch({ stored: CHOSEN }));
    render(<BackupStagingSettings />, { wrapper: Wrapper });

    expect(await screen.findByTestId('backup-staging-path')).toHaveTextContent(CHOSEN);
    expect(screen.queryByTestId('backup-staging-default')).not.toBeInTheDocument();
    expect(screen.getByTestId('backup-staging-reset')).toBeInTheDocument();
  });

  it('saves a picked folder and shows it', async () => {
    const fetchMock = createMockFetch();
    vi.stubGlobal('fetch', fetchMock);
    render(<BackupStagingSettings />, { wrapper: Wrapper });
    await screen.findByTestId('backup-staging-path');

    fireEvent.click(screen.getByTestId('backup-staging-pick'));

    await waitFor(() => expect(putPaths(fetchMock)).toEqual([CHOSEN]));
    await waitFor(() =>
      expect(screen.getByTestId('backup-staging-path')).toHaveTextContent(CHOSEN),
    );
    expect(screen.queryByTestId('backup-staging-default')).not.toBeInTheDocument();
  });

  it('does nothing when the folder dialog is dismissed', async () => {
    mockFolderPick(null);
    const fetchMock = createMockFetch();
    vi.stubGlobal('fetch', fetchMock);
    render(<BackupStagingSettings />, { wrapper: Wrapper });
    await screen.findByTestId('backup-staging-path');

    fireEvent.click(screen.getByTestId('backup-staging-pick'));

    await waitFor(() => expect(putPaths(fetchMock)).toEqual([]));
  });

  it('resets to the default', async () => {
    const fetchMock = createMockFetch({ stored: CHOSEN });
    vi.stubGlobal('fetch', fetchMock);
    render(<BackupStagingSettings />, { wrapper: Wrapper });
    await screen.findByTestId('backup-staging-reset');

    fireEvent.click(screen.getByTestId('backup-staging-reset'));

    await waitFor(() => expect(putPaths(fetchMock)).toEqual([null]));
    expect(await screen.findByTestId('backup-staging-default')).toBeInTheDocument();
  });

  it('names the jobs when the folder lies inside a job folder, and keeps the old one', async () => {
    vi.stubGlobal(
      'fetch',
      createMockFetch({
        putStatus: 400,
        putError: {
          error: 'inside',
          code: 'staging-inside-job-folder',
          details: [{ id: 'j1', name: 'Praxis-Backup', kind: 'job' }],
        },
      }),
    );
    render(<BackupStagingSettings />, { wrapper: Wrapper });
    await screen.findByTestId('backup-staging-path');

    fireEvent.click(screen.getByTestId('backup-staging-pick'));

    expect(await screen.findByTestId('backup-staging-error')).toHaveTextContent('Praxis-Backup');
    expect(screen.getByTestId('backup-staging-path')).toHaveTextContent(DEFAULT);
  });

  it('explains a folder the service cannot use', async () => {
    vi.stubGlobal(
      'fetch',
      createMockFetch({ putStatus: 400, putError: { error: 'no', code: 'staging-not-usable' } }),
    );
    render(<BackupStagingSettings />, { wrapper: Wrapper });
    await screen.findByTestId('backup-staging-path');

    fireEvent.click(screen.getByTestId('backup-staging-pick'));

    expect(await screen.findByTestId('backup-staging-error')).toHaveTextContent(CHOSEN);
  });

  it('reports a failed load and does not offer picking', async () => {
    vi.stubGlobal('fetch', createMockFetch({ getFails: true }));
    render(<BackupStagingSettings />, { wrapper: Wrapper });

    expect(await screen.findByTestId('backup-staging-error')).toBeInTheDocument();
    expect(screen.getByTestId('backup-staging-pick')).toBeDisabled();
    expect(screen.getByTestId('backup-staging-retry')).toBeInTheDocument();
  });
});
