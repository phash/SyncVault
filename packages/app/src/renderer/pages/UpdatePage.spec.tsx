// ---------------------------------------------------------------------------
// SyncVault — UpdatePage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { UpdatePage } from './UpdatePage.js';

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSyncvaultMock(
  statusResult: Record<string, unknown> = { kind: 'idle' },
  extraProps: Record<string, unknown> = {},
) {
  return {
    window: { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn(), isMaximized: vi.fn() },
    service: { getStatus: vi.fn(), getAuthToken: vi.fn() },
    update: {
      getStatus: vi.fn().mockResolvedValue(statusResult),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      installAndRestart: vi.fn().mockResolvedValue(undefined),
      ...((extraProps['update'] as Record<string, unknown> | undefined) ?? {}),
    },
    app: {
      getVersion: vi.fn().mockResolvedValue('1.2.3'),
    },
    on: vi.fn(),
    removeAllListeners: vi.fn(),
    ...extraProps,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('UpdatePage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ── Rendering ─────────────────────────────────────────────────────────────

  it('should render the page title', () => {
    vi.stubGlobal('syncvault', undefined);
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Updates');
  });

  it('should show the idle state with "Check now" button', async () => {
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'idle' }));
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(await screen.findByRole('button', { name: /Jetzt prüfen/i })).toBeInTheDocument();
  });

  it('should display the installed version', async () => {
    vi.stubGlobal('syncvault', makeSyncvaultMock());
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(await screen.findByText('1.2.3')).toBeInTheDocument();
  });

  it('should have an accessible status region with aria-live', () => {
    vi.stubGlobal('syncvault', undefined);
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(document.querySelector('[aria-live="polite"]')).toBeInTheDocument();
  });

  // ── States from getStatus ─────────────────────────────────────────────────

  it('should show up-to-date state when getStatus returns not-available', async () => {
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'not-available' }));
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(await screen.findByText(/Sie sind aktuell/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Erneut prüfen/i })).toBeInTheDocument();
  });

  it('should show download progress when getStatus returns downloading', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock({
        kind: 'downloading',
        percent: 42,
        transferred: 4200000,
        total: 10000000,
        bytesPerSecond: 500000,
      }),
    );
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(await screen.findByText(/Update wird heruntergeladen/i)).toBeInTheDocument();
    const progressBar = screen.getByRole('progressbar');
    expect(progressBar).toHaveAttribute('aria-valuenow', '42');
  });

  it('should show install button when getStatus returns ready', async () => {
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'ready', version: '2.0.0' }));
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(
      await screen.findByRole('button', { name: /Installieren & Neu starten/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/2\.0\.0/)).toBeInTheDocument();
  });

  it('should show error state when getStatus returns error', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock({ kind: 'error', message: 'Network error occurred' }),
    );
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(await screen.findByText('Update fehlgeschlagen')).toBeInTheDocument();
    expect(screen.getByText('Network error occurred')).toBeInTheDocument();
  });

  it('should show available state when getStatus returns available', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock({ kind: 'available', version: '3.1.0', releaseDate: '2026-01-01' }),
    );
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(await screen.findByText(/3\.1\.0/)).toBeInTheDocument();
    expect(screen.getByText(/heruntergeladen/i)).toBeInTheDocument();
  });

  // ── Interactions ──────────────────────────────────────────────────────────

  it('should show checking state when check button is clicked', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock(
        { kind: 'idle' },
        {
          update: {
            getStatus: vi.fn().mockResolvedValue({ kind: 'idle' }),
            checkForUpdates: vi.fn().mockReturnValue(new Promise(() => {})), // never resolves
            installAndRestart: vi.fn(),
          },
        },
      ),
    );
    render(<UpdatePage />, { wrapper: Wrapper });

    const checkBtn = await screen.findByRole('button', { name: /Jetzt prüfen/i });
    fireEvent.click(checkBtn);

    expect(await screen.findByText(/Suche nach Updates/i)).toBeInTheDocument();
  });

  it('should show error when checkForUpdates rejects', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock(
        { kind: 'idle' },
        {
          update: {
            getStatus: vi.fn().mockResolvedValue({ kind: 'idle' }),
            checkForUpdates: vi.fn().mockRejectedValue(new Error('No network')),
            installAndRestart: vi.fn(),
          },
        },
      ),
    );
    render(<UpdatePage />, { wrapper: Wrapper });

    const checkBtn = await screen.findByRole('button', { name: /Jetzt prüfen/i });
    fireEvent.click(checkBtn);

    await waitFor(() => {
      expect(screen.getByText('Update fehlgeschlagen')).toBeInTheDocument();
    });
  });

  it('should call installAndRestart when install button is clicked', async () => {
    const installAndRestart = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock(
        { kind: 'ready', version: '2.0.0' },
        {
          update: {
            getStatus: vi.fn().mockResolvedValue({ kind: 'ready', version: '2.0.0' }),
            checkForUpdates: vi.fn(),
            installAndRestart,
          },
        },
      ),
    );
    render(<UpdatePage />, { wrapper: Wrapper });

    const installBtn = await screen.findByRole('button', {
      name: /Installieren & Neu starten/i,
    });
    fireEvent.click(installBtn);

    expect(installAndRestart).toHaveBeenCalled();
  });

  it('should remove event listeners on unmount', () => {
    const removeAllListeners = vi.fn();
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'idle' }, { removeAllListeners }));

    const { unmount } = render(<UpdatePage />, { wrapper: Wrapper });
    unmount();

    expect(removeAllListeners).toHaveBeenCalledWith('update:not-available');
    expect(removeAllListeners).toHaveBeenCalledWith('update:available');
    expect(removeAllListeners).toHaveBeenCalledWith('update:download-progress');
    expect(removeAllListeners).toHaveBeenCalledWith('update:downloaded');
    expect(removeAllListeners).toHaveBeenCalledWith('update:error');
  });
});
