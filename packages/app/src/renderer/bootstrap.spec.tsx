// ---------------------------------------------------------------------------
// SyncVault — renderer start (Review 2026-11-12 #26, #25, #1)
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from '@testing-library/react';
import i18n from './i18n/index.js';
import { SERVICE_FAILURE_TEXT } from './service-failure-text.js';

vi.mock('./App.js', () => ({
  App: (): React.JSX.Element => <div data-testid="app-shell" />,
}));
vi.mock('./context/WebSocketContext.js', () => ({
  WebSocketProvider: ({ children }: { children: React.ReactNode }): React.JSX.Element => (
    <>{children}</>
  ),
}));
vi.mock('./context/NavigationContext.js', () => ({
  NavigationProvider: ({ children }: { children: React.ReactNode }): React.JSX.Element => (
    <>{children}</>
  ),
}));
vi.mock('./styles/global.css', () => ({}));

import { bootstrap } from './bootstrap.js';

type Ready = { success: boolean; error?: string };

function stubBridge(overrides: {
  waitReady: () => Promise<Ready>;
  onReady?: (cb: (result: Ready) => void) => () => void;
}): { restart: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } {
  const restart = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  // TST-29: stub the bridge, never `window`.
  vi.stubGlobal('syncvault', {
    service: {
      waitReady: overrides.waitReady,
      getAuthToken: async () => 'tok',
      getStartupPhase: async () => null,
      restart,
      ...(overrides.onReady ? { onReady: overrides.onReady } : {}),
    },
    window: { close },
  });
  return { restart, close };
}

function settingsResponse(settings: Record<string, string>): Response {
  return new Response(JSON.stringify({ data: settings }), { status: 200 });
}

describe('bootstrap', () => {
  let unmount: (() => void) | null = null;

  beforeEach(async () => {
    document.body.innerHTML = '<div id="splash"></div><div id="root"></div>';
    document.documentElement.removeAttribute('data-theme');
    localStorage.clear();
    await i18n.changeLanguage('de');
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('de-DE');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('connection refused'))),
    );
  });

  afterEach(async () => {
    act(() => unmount?.());
    unmount = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    await i18n.changeLanguage('de');
  });

  async function boot(): Promise<void> {
    await act(async () => {
      const started = await bootstrap();
      unmount = started.unmount;
    });
  }

  it('shows the app when the service started', async () => {
    stubBridge({ waitReady: async () => ({ success: true }) });
    await boot();

    expect(document.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  // #26: the screen used to be appended BELOW the 100vh app shell, where
  // `body { overflow: hidden }` made it unreachable.
  it('replaces the app with the failure screen when the service did not start', async () => {
    const { restart, close } = stubBridge({
      waitReady: async () => ({ success: false, error: 'SQLITE_CANTOPEN' }),
    });
    await boot();

    const alert = document.querySelector<HTMLElement>('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('SQLITE_CANTOPEN');
    expect(alert?.textContent).toContain(SERVICE_FAILURE_TEXT.de.title);
    expect(alert?.style.position).toBe('fixed');

    // The app is gone — not merely covered — so nothing keeps polling a
    // service that will not come.
    expect(document.querySelector('[data-testid="app-shell"]')).toBeNull();
    expect(document.getElementById('root')?.hidden).toBe(true);
    expect(document.getElementById('splash')).toBeNull();

    // The window has no frame: the screen brings its own two buttons.
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="alert"] button')];
    expect(buttons.map((b) => b.textContent)).toEqual([
      SERVICE_FAILURE_TEXT.de.restart,
      SERVICE_FAILURE_TEXT.de.close,
    ]);
    expect(document.activeElement).toBe(buttons[0]);
    buttons[0]?.click();
    expect(restart).toHaveBeenCalledTimes(1);
    buttons[1]?.click();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('uses a fallback text when the failure carries no message', async () => {
    stubBridge({ waitReady: async () => ({ success: false }) });
    await boot();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      SERVICE_FAILURE_TEXT.de.unknownError,
    );
  });

  it('keeps the app when the readiness check itself fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stubBridge({ waitReady: async () => Promise.reject(new Error('ipc gone')) });
    await boot();

    expect(document.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  // #25: the settings request that lost the race against the service start
  // was never repeated — the session stayed German and dark.
  it('loads language and theme again once the service is ready', async () => {
    let release: (result: Ready) => void = () => undefined;
    const ready = new Promise<Ready>((resolve) => {
      release = resolve;
    });
    stubBridge({ waitReady: () => ready });
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('connection refused'))
      .mockResolvedValue(settingsResponse({ language: 'en', theme: 'light' }));
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      const pending = bootstrap();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(i18n.language).toBe('de');
      release({ success: true });
      unmount = (await pending).unmount;
    });

    await vi.waitFor(() => expect(i18n.language).toBe('en'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.lang).toBe('en');
  });

  it('loads them again after a later start of the service (config restore)', async () => {
    let pushReady: (result: Ready) => void = () => undefined;
    stubBridge({
      waitReady: async () => ({ success: true }),
      onReady: (cb) => {
        pushReady = cb;
        return (): void => undefined;
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(settingsResponse({ language: 'de' }));
    vi.stubGlobal('fetch', fetchMock);
    await boot();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

    fetchMock.mockResolvedValue(settingsResponse({ language: 'it', theme: 'light' }));
    pushReady({ success: true });

    await vi.waitFor(() => expect(i18n.language).toBe('it'));
  });

  it('shows the failure screen when a later start of the service fails', async () => {
    let pushReady: (result: Ready) => void = () => undefined;
    stubBridge({
      waitReady: async () => ({ success: true }),
      onReady: (cb) => {
        pushReady = cb;
        return (): void => undefined;
      },
    });
    await boot();
    expect(document.querySelector('[role="alert"]')).toBeNull();

    act(() => pushReady({ success: false, error: 'EADDRINUSE' }));

    expect(document.querySelector('[role="alert"]')?.textContent).toContain('EADDRINUSE');
    expect(document.querySelector('[data-testid="app-shell"]')).toBeNull();
  });

  // #102: tray and dialogs follow the system language on a fresh profile;
  // the window showed German.
  it('starts in the system language while nothing is stored', async () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('fr-FR');
    stubBridge({ waitReady: async () => ({ success: true }) });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => settingsResponse({})),
    );
    await boot();

    await vi.waitFor(() => expect(i18n.language).toBe('fr'));
  });
});
