// ---------------------------------------------------------------------------
// SyncVault — UpdatePage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import type { BoundFunctions, queries } from '@testing-library/react';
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
  // APP-21: `update:available` / `update:downloaded` arrive through the
  // per-listener subscriptions; they are routed into `on` so tests can grab
  // the callback the same way for every channel.
  type OnMock = ReturnType<typeof vi.fn<(channel: string, cb: (info: unknown) => void) => void>>;
  const on: OnMock = (extraProps['on'] as OnMock | undefined) ?? vi.fn();
  const subscribe =
    (channel: string) =>
    (cb: (info: unknown) => void): (() => void) => {
      on(channel, cb);
      return (extraProps['unsubscribe'] as (() => void) | undefined) ?? vi.fn();
    };
  return {
    window: { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn(), isMaximized: vi.fn() },
    service: { getStatus: vi.fn(), getAuthToken: vi.fn() },
    update: {
      getStatus: vi.fn().mockResolvedValue(statusResult),
      checkForUpdates: vi.fn().mockResolvedValue(undefined),
      downloadUpdate: vi.fn().mockResolvedValue(undefined),
      installAndRestart: vi.fn().mockResolvedValue({ installed: true }),
      getAutoCheck: vi.fn().mockResolvedValue(true),
      setAutoCheck: vi.fn().mockResolvedValue(undefined),
      onAvailable: subscribe('update:available'),
      onDownloaded: subscribe('update:downloaded'),
      ...((extraProps['update'] as Record<string, unknown> | undefined) ?? {}),
    },
    app: {
      getVersion: vi.fn().mockResolvedValue('1.2.3'),
    },
    shell: {
      openExternal: vi.fn().mockResolvedValue(undefined),
    },
    removeAllListeners: vi.fn(),
    ...extraProps,
    on,
  };
}

/**
 * Queries inside the status card: the page also announces the state in a
 * visually hidden line (#47), which holds the same words.
 */
const inCard = (): BoundFunctions<typeof queries> =>
  within(screen.getByTestId('update-status-card'));

const WEBSITE_DOWNLOAD_URL = 'https://syncvault.mr-development.de/download.html';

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
    expect(await inCard().findByText(/Sie sind aktuell/i)).toBeInTheDocument();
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
    expect(await inCard().findByText(/Update wird heruntergeladen/i)).toBeInTheDocument();
    const progressBar = screen.getByRole('progressbar');
    expect(progressBar).toHaveAttribute('aria-valuenow', '42');
  });

  it('should show install button when getStatus returns ready', async () => {
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'ready', version: '2.0.0' }));
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(
      await screen.findByRole('button', { name: /Installieren & Neu starten/i }),
    ).toBeInTheDocument();
    expect(inCard().getByText(/2\.0\.0/)).toBeInTheDocument();
  });

  it('should show error state when getStatus returns error', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock({ kind: 'error', message: 'Network error occurred' }),
    );
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(await inCard().findByText('Update fehlgeschlagen')).toBeInTheDocument();
    expect(inCard().getByText('Network error occurred')).toBeInTheDocument();
  });

  // 0.11.2: update failures are the main reason to send a report.
  it('the error state offers the error report dialog', async () => {
    const collect = vi.fn().mockResolvedValue([]);
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock(
        { kind: 'error', message: 'Network error occurred' },
        { report: { collect, send: vi.fn(), save: vi.fn() } },
      ),
    );
    render(<UpdatePage />, { wrapper: Wrapper });
    await inCard().findByText('Update fehlgeschlagen');
    fireEvent.click(screen.getByRole('button', { name: 'Fehler an den Entwickler schicken' }));
    expect(
      await screen.findByRole('dialog', { name: 'Fehler an den Entwickler schicken' }),
    ).toBeInTheDocument();
    expect(collect).toHaveBeenCalledTimes(1);
  });

  it('offers no report button outside the error state', async () => {
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'not-available' }));
    render(<UpdatePage />, { wrapper: Wrapper });
    await inCard().findByText(/Sie sind aktuell/i);
    expect(screen.queryByRole('button', { name: 'Fehler an den Entwickler schicken' })).toBeNull();
  });

  it('should show available state when getStatus returns available', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock({ kind: 'available', version: '3.1.0', releaseDate: '2026-01-01' }),
    );
    render(<UpdatePage />, { wrapper: Wrapper });
    expect(await inCard().findByText(/3\.1\.0/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Herunterladen/i })).toBeInTheDocument();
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

    expect(await inCard().findByText(/Suche nach Updates/i)).toBeInTheDocument();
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
      expect(inCard().getByText('Update fehlgeschlagen')).toBeInTheDocument();
    });
  });

  it('should call downloadUpdate when Download button is clicked', async () => {
    const downloadUpdate = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock(
        { kind: 'available', version: '2.0.0', releaseDate: '2026-01-01' },
        {
          update: {
            getStatus: vi.fn().mockResolvedValue({
              kind: 'available',
              version: '2.0.0',
              releaseDate: '2026-01-01',
            }),
            checkForUpdates: vi.fn(),
            downloadUpdate,
            installAndRestart: vi.fn(),
          },
        },
      ),
    );
    render(<UpdatePage />, { wrapper: Wrapper });

    const downloadBtn = await screen.findByRole('button', { name: /Herunterladen/i });
    fireEvent.click(downloadBtn);

    await waitFor(() => {
      expect(downloadUpdate).toHaveBeenCalled();
    });
  });

  it('shows a download error when downloadUpdate rejects', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock(
        { kind: 'available', version: '0.2.0', releaseDate: '2026-04-10' },
        {
          update: {
            getStatus: vi.fn().mockResolvedValue({
              kind: 'available',
              version: '0.2.0',
              releaseDate: '2026-04-10',
            }),
            checkForUpdates: vi.fn(),
            downloadUpdate: vi.fn().mockRejectedValue(new Error('network down')),
            installAndRestart: vi.fn(),
          },
        },
      ),
    );
    render(<UpdatePage />, { wrapper: Wrapper });

    const downloadBtn = await screen.findByRole('button', { name: /Herunterladen/i });
    fireEvent.click(downloadBtn);

    await waitFor(() => {
      expect(inCard().getByText(/Update-Download fehlgeschlagen/i)).toBeInTheDocument();
    });
  });

  // Review 2026-11-12 #183: 'Später' emptied the status card and left no
  // way back to the download until the page was reopened.
  it('keeps the version and the download button in the card; no dead-end "Später"', async () => {
    const mock = makeSyncvaultMock({
      kind: 'available',
      version: '2.0.0',
      releaseDate: '2026-01-01',
    });
    vi.stubGlobal('syncvault', mock);
    render(<UpdatePage />, { wrapper: Wrapper });

    const card = await screen.findByTestId('update-status-card');
    expect(await within(card).findByText(/2\.0\.0/)).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /Später/i })).not.toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: /Herunterladen/i }));
    expect(mock.update.downloadUpdate).toHaveBeenCalledTimes(1);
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

  // ── IPC event callbacks ────────────────────────────────────────────────────

  it('handles update:not-available IPC event and shows up-to-date state', async () => {
    const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Jetzt prüfen/i });

    const callback = syncvaultMock.on.mock.calls.find(
      (c) => c[0] === 'update:not-available',
    )?.[1] as (() => void) | undefined;
    act(() => callback?.());

    expect(await inCard().findByText(/Sie sind aktuell/i)).toBeInTheDocument();
  });

  it('handles update:available IPC event and shows available state with Download button', async () => {
    const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Jetzt prüfen/i });

    const callback = syncvaultMock.on.mock.calls.find((c) => c[0] === 'update:available')?.[1];
    act(() => callback?.({ version: '3.0.0', releaseDate: '2026-01-01' }));

    expect(await inCard().findByText(/3\.0\.0/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Herunterladen/i })).toBeInTheDocument();
  });

  it('handles update:download-progress IPC event and shows progress bar', async () => {
    const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Jetzt prüfen/i });

    const callback = syncvaultMock.on.mock.calls.find(
      (c) => c[0] === 'update:download-progress',
    )?.[1];
    act(() =>
      callback?.({ percent: 75, transferred: 750_000, total: 1_000_000, bytesPerSecond: 100_000 }),
    );

    const progressBar = await screen.findByRole('progressbar');
    expect(progressBar).toHaveAttribute('aria-valuenow', '75');
  });

  it('handles update:downloaded IPC event and shows install button', async () => {
    const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Jetzt prüfen/i });

    const callback = syncvaultMock.on.mock.calls.find((c) => c[0] === 'update:downloaded')?.[1];
    act(() => callback?.({ version: '4.0.0' }));

    expect(
      await screen.findByRole('button', { name: /Installieren & Neu starten/i }),
    ).toBeInTheDocument();
  });

  it('handles a structured update:error IPC event (unknown category shows raw message)', async () => {
    const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Jetzt prüfen/i });

    const callback = syncvaultMock.on.mock.calls.find((c) => c[0] === 'update:error')?.[1];
    act(() => callback?.({ message: 'Connection refused', category: 'unknown' }));

    expect(await inCard().findByText('Update fehlgeschlagen')).toBeInTheDocument();
    expect(inCard().getByText('Connection refused')).toBeInTheDocument();
  });

  it('maps the signature error category to an actionable message + keeps the raw detail', async () => {
    const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Jetzt prüfen/i });

    const callback = syncvaultMock.on.mock.calls.find((c) => c[0] === 'update:error')?.[1];
    act(() =>
      callback?.({
        message: 'New version 0.8.0 is not signed by the application owner',
        category: 'signature',
      }),
    );

    // Friendly, actionable message (not the raw electron-updater text)
    expect(await inCard().findByText(/nicht korrekt signiert/i)).toBeInTheDocument();
    // Raw detail kept for support / power users
    expect(inCard().getByText(/is not signed by the application owner/i)).toBeInTheDocument();
  });

  it('does NOT clobber the real error message when downloadUpdate also rejects', async () => {
    // Reproduction of the reported bug: the descriptive update:error arrives, then
    // downloadUpdate() rejects — the generic catch must not overwrite the real one.
    const errorRef: { fire?: (payload: unknown) => void } = {};
    const downloadUpdate = vi.fn().mockImplementation(async () => {
      errorRef.fire?.({
        message: 'is not signed by the application owner',
        category: 'signature',
      });
      throw new Error('Error invoking remote method update:download');
    });
    const syncvaultMock = makeSyncvaultMock(
      { kind: 'available', version: '0.8.0', releaseDate: '2026-06-23' },
      {
        update: {
          getStatus: vi.fn().mockResolvedValue({
            kind: 'available',
            version: '0.8.0',
            releaseDate: '2026-06-23',
          }),
          checkForUpdates: vi.fn(),
          downloadUpdate,
          installAndRestart: vi.fn(),
        },
      },
    );
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });

    const downloadBtn = await screen.findByRole('button', { name: /^Herunterladen$/i });
    errorRef.fire = syncvaultMock.on.mock.calls.find((c) => c[0] === 'update:error')?.[1];
    fireEvent.click(downloadBtn);

    await waitFor(() => {
      expect(inCard().getByText(/nicht korrekt signiert/i)).toBeInTheDocument();
    });
    // The generic fallback must NOT be shown — that was the "no useful message" bug.
    expect(inCard().queryByText(/Update-Download fehlgeschlagen/i)).not.toBeInTheDocument();
  });

  // ── Manual download link (website) ─────────────────────────────────────────

  // Review 2026-11-12 #27 (owner decision R3 #27): no in-app install on Linux.
  it('a manual update (Linux) offers the download page instead of Download', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const syncvaultMock = makeSyncvaultMock(
      { kind: 'available', version: '3.1.0', releaseDate: '2026-01-01', manual: true },
      { shell: { openExternal } },
    );
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    const button = await screen.findByRole('button', { name: /Download-Seite öffnen/i });
    expect(screen.queryByRole('button', { name: /^Herunterladen$/i })).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(openExternal).toHaveBeenCalledWith(WEBSITE_DOWNLOAD_URL);
    expect(syncvaultMock.update.downloadUpdate).not.toHaveBeenCalled();
  });

  it('the pushed update:available keeps the manual mark', async () => {
    const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Jetzt prüfen/i });
    const callback = syncvaultMock.on.mock.calls.find((c) => c[0] === 'update:available')?.[1];
    act(() => callback?.({ version: '3.0.0', releaseDate: '2026-01-01', manual: true }));
    expect(
      await screen.findByRole('button', { name: /Download-Seite öffnen/i }),
    ).toBeInTheDocument();
  });

  // Review 2026-11-12 #153: an offline machine can switch the checks off.
  it('switches automatic update checks off and on', async () => {
    const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
    vi.stubGlobal('syncvault', syncvaultMock);
    render(<UpdatePage />, { wrapper: Wrapper });
    const box = await screen.findByRole('checkbox', { name: /Automatisch nach Updates suchen/i });
    await waitFor(() => expect(box).toBeChecked());
    fireEvent.click(box);
    expect(syncvaultMock.update.setAutoCheck).toHaveBeenCalledWith(false);
    await waitFor(() => expect(box).not.toBeChecked());
  });

  it('offers a manual download link to the website on the update page', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'idle' }, { shell: { openExternal } }));
    render(<UpdatePage />, { wrapper: Wrapper });

    const link = await screen.findByRole('button', { name: /Manueller Download/i });
    fireEvent.click(link);

    expect(openExternal).toHaveBeenCalledWith(WEBSITE_DOWNLOAD_URL);
  });

  it('shows a manual download button in the error state too', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock(
        { kind: 'error', message: 'boom', category: 'signature' },
        { shell: { openExternal } },
      ),
    );
    render(<UpdatePage />, { wrapper: Wrapper });

    // Two entry points to the manual download now: the error-card recovery
    // action and the persistent page footer link. Both target the website.
    const buttons = await screen.findAllByRole('button', { name: /Manueller Download/i });
    expect(buttons.length).toBeGreaterThanOrEqual(1);
    fireEvent.click(buttons[0]!);
    expect(openExternal).toHaveBeenCalledWith(WEBSITE_DOWNLOAD_URL);
  });

  // A self-signed release fails on every PC that does not trust the
  // SyncVault certificate yet. The website explains the one-time fix.
  it('offers the certificate guide for a signature error', async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock(
        { kind: 'error', message: 'not signed by the application owner', category: 'signature' },
        { shell: { openExternal } },
      ),
    );
    render(<UpdatePage />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByRole('button', { name: /Zertifikat/i }));
    expect(openExternal).toHaveBeenCalledWith(`${WEBSITE_DOWNLOAD_URL}#zertifikat`);
  });

  it('does not offer the certificate guide for other errors', async () => {
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock({ kind: 'error', message: 'net::ERR_X', category: 'network' }),
    );
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findAllByRole('button', { name: /Manueller Download/i });
    expect(screen.queryByRole('button', { name: /Zertifikat/i })).toBeNull();
  });

  // ── Review 2026-11-12 #47: one quiet announcement, not the whole card ──

  describe('screen reader announcements (#47)', () => {
    afterEach(async () => {
      vi.useRealTimers();
      await i18n.changeLanguage('de');
    });

    const liveRegions = (): Element[] => Array.from(document.querySelectorAll('[aria-live]'));

    it.each([
      ['idle', { kind: 'idle' }],
      ['available', { kind: 'available', version: '9.0.0' }],
      ['ready', { kind: 'ready', version: '9.0.0' }],
      [
        'downloading',
        { kind: 'downloading', percent: 42, transferred: 1, total: 2, bytesPerSecond: 1 },
      ],
    ])('the %s card is no live region and no button sits in one', async (_l, state) => {
      vi.stubGlobal('syncvault', makeSyncvaultMock(state));
      render(<UpdatePage />, { wrapper: Wrapper });
      const card = await screen.findByTestId('update-status-card');
      await waitFor(() => expect(card.textContent).not.toBe(''));
      expect(card).not.toHaveAttribute('aria-live');
      expect(card).not.toHaveAttribute('role', 'status');
      for (const region of liveRegions()) {
        expect(region.querySelector('button')).toBeNull();
      }
    });

    it('announces download progress in coarse steps, without bytes or speed', async () => {
      vi.useFakeTimers();
      const syncvaultMock = makeSyncvaultMock({ kind: 'idle' });
      vi.stubGlobal('syncvault', syncvaultMock);
      render(<UpdatePage />, { wrapper: Wrapper });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const progress = syncvaultMock.on.mock.calls.find(
        (c) => c[0] === 'update:download-progress',
      )?.[1];
      const live = screen.getByTestId('update-announcement');
      const seen: string[] = [];
      for (let p = 1; p <= 20; p++) {
        act(() =>
          progress?.({
            percent: p,
            transferred: p * 1_000_000,
            total: 121_000_000,
            bytesPerSecond: 5_200_000,
          }),
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        const text = live.textContent ?? '';
        expect(text).not.toMatch(/MB|\/s/);
        if (seen.at(-1) !== text) seen.push(text);
      }
      // 20 events in 20 s: at most one new text per 10 s — not one per event.
      expect(seen.length).toBeLessThanOrEqual(3);
      expect(seen[0]).toBe(i18n.t('update.downloading'));
    });

    it('still announces a change of state at once', async () => {
      const syncvaultMock = makeSyncvaultMock({ kind: 'available', version: '9.0.0' });
      vi.stubGlobal('syncvault', syncvaultMock);
      render(<UpdatePage />, { wrapper: Wrapper });
      const live = screen.getByTestId('update-announcement');
      await waitFor(() => expect(live).toHaveTextContent('9.0.0'));
      const downloaded = syncvaultMock.on.mock.calls.find((c) => c[0] === 'update:downloaded')?.[1];
      act(() => downloaded?.({ version: '9.0.0' }));
      await waitFor(() =>
        expect(live).toHaveTextContent(i18n.t('update.ready', { version: '9.0.0' })),
      );
    });

    it('writes the percent the way the language does (fr: "42 %")', async () => {
      await i18n.changeLanguage('fr');
      vi.stubGlobal(
        'syncvault',
        makeSyncvaultMock({
          kind: 'downloading',
          percent: 42,
          transferred: 1,
          total: 2,
          bytesPerSecond: 1,
        }),
      );
      render(<UpdatePage />, { wrapper: Wrapper });
      await screen.findByRole('progressbar');
      expect(screen.getByTestId('update-status-card')).toHaveTextContent('42 %');
    });
  });

  // Review 2026-11-12 #152: a downloaded update installs on ANY quit.
  it('says that a downloaded update installs when SyncVault quits', async () => {
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'ready', version: '9.0.0' }));
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Installieren & Neu starten/i });
    expect(screen.getByTestId('update-status-card')).toHaveTextContent(/beendet/);
  });

  it('says that nothing is downloaded before the user clicks', async () => {
    vi.stubGlobal('syncvault', makeSyncvaultMock({ kind: 'idle' }));
    render(<UpdatePage />, { wrapper: Wrapper });
    await screen.findByRole('button', { name: /Jetzt prüfen/i });
    const card = screen.getByTestId('update-status-card');
    expect(card).not.toHaveTextContent(/automatisch verwaltet/);
    expect(card).toHaveTextContent(/erst.*klicken|wenn Sie .*klicken/i);
  });

  it('should remove event listeners on unmount', () => {
    const removeAllListeners = vi.fn();
    const unsubscribe = vi.fn();
    vi.stubGlobal(
      'syncvault',
      makeSyncvaultMock({ kind: 'idle' }, { removeAllListeners, unsubscribe }),
    );

    const { unmount } = render(<UpdatePage />, { wrapper: Wrapper });
    unmount();

    expect(removeAllListeners).toHaveBeenCalledWith('update:not-available');
    expect(removeAllListeners).toHaveBeenCalledWith('update:download-progress');
    expect(removeAllListeners).toHaveBeenCalledWith('update:error');
    // APP-21: the shared channels are left alone — removing ALL their
    // listeners would kill the app shell's update badge.
    expect(removeAllListeners).not.toHaveBeenCalledWith('update:available');
    expect(removeAllListeners).not.toHaveBeenCalledWith('update:downloaded');
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});
