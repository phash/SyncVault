// ---------------------------------------------------------------------------
// SyncVault — a page that could not load at start heals itself
// ---------------------------------------------------------------------------
// Review 2026-11-12 #1: the window is up before the service. A first load
// that hit the not-yet-listening port left the full-page "Service nicht
// erreichbar" on screen until the user clicked Retry — although the service
// came up a moment later and the connection indicator turned green.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { WebSocketSharedContext } from '../hooks/websocket-shared-context.js';
import { createFakeWebSocket } from '../test-utils/fake-web-socket.js';
import { DashboardPage } from './DashboardPage.js';
import { JobsPage } from './JobsPage.js';
import { LogsPage } from './LogsPage.js';

const socket = createFakeWebSocket({ isConnected: false });

/**
 * One tree, rendered inline and re-rendered as the SAME tree: with
 * `render(…, { wrapper })` + `rerender` React remounts the page, and a fresh
 * mount loads anyway — the test would pass without the fix.
 */
function tree(Page: () => React.JSX.Element, isConnected: boolean): React.JSX.Element {
  return (
    <I18nextProvider i18n={i18n}>
      <WebSocketSharedContext.Provider value={{ ...socket.value, isConnected }}>
        <NavigationProvider>
          <Page />
        </NavigationProvider>
      </WebSocketSharedContext.Provider>
    </I18nextProvider>
  );
}

function okFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }));
}

const PAGES: ReadonlyArray<[string, () => React.JSX.Element]> = [
  ['Dashboard', DashboardPage],
  ['Jobs', JobsPage],
  ['Logs', LogsPage],
];

describe('a first load that failed is repeated once the service is connected', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(PAGES)('%s', async (_name, Page) => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    const { rerender } = render(tree(Page, false));
    expect(await screen.findByText(/Service nicht erreichbar/i)).toBeInTheDocument();

    // The service is up now — and the WebSocket says so.
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    rerender(tree(Page, true));

    await waitFor(() => expect(screen.queryByText(/Service nicht erreichbar/i)).toBeNull());
    expect(fetchMock).toHaveBeenCalled();
  });

  it.each(PAGES)(
    '%s: a page that has its data does not load again on a reconnect',
    async (_n, Page) => {
      const fetchMock = okFetch();
      vi.stubGlobal('fetch', fetchMock);
      const { rerender } = render(tree(Page, true));
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await waitFor(() => expect(screen.queryByRole('status', { busy: true })).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 50));
      const calls = fetchMock.mock.calls.length;

      rerender(tree(Page, false));
      rerender(tree(Page, true));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(fetchMock.mock.calls.length).toBe(calls);
    },
  );
});
