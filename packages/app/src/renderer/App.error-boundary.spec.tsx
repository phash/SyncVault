// ---------------------------------------------------------------------------
// SyncVault — a page that throws does not take the app shell with it
// ---------------------------------------------------------------------------
// Review 2026-11-12 #27. Own file: the failing page is a module mock, which
// would apply to every test of App.spec.tsx.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from './i18n/index.js';
import { NavigationProvider } from './context/NavigationContext.js';
import { App } from './App.js';

vi.mock('./hooks/useWebSocket.js', () => ({
  useWebSocket: () => ({
    isConnected: false,
    jobProgress: new Map(),
    workflowRuns: new Map(),
    subscribe: () => () => undefined,
  }),
  useWebSocketStatus: () => ({
    isConnected: false,
    subscribe: () => () => undefined,
    anyRunActive: false,
  }),
  useServiceEvents: () => undefined,
  jobErrorText: (p: { error?: string; message?: string }) => p.error ?? p.message ?? '',
}));

vi.mock('./pages/UndoPage.js', () => ({
  UndoPage: (): React.JSX.Element => {
    throw new Error('items.map is not a function');
  },
}));

// Review 2026-11-12 #124: pages are lazy chunks now. A chunk that does not
// load (a broken install, a file locked by a scanner) must land in the page
// boundary as well.
vi.mock('./pages/PhotoSyncPage.js', () => {
  throw new Error('Failed to fetch dynamically imported module');
});

vi.mock('./pages/HelpPage.js', () => ({
  HelpPage: (): React.JSX.Element => <p>Hilfe-Seite</p>,
}));

describe('App — a page fails to render', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps shell, titlebar and navigation and explains the page', async () => {
    render(
      <I18nextProvider i18n={i18n}>
        <NavigationProvider initialPage="undo">
          <App />
        </NavigationProvider>
      </I18nextProvider>,
    );

    // Before the fix the container was empty: React had unmounted the root.
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByTestId('app-shell')).toBeInTheDocument();
    expect(screen.getByTestId('titlebar')).toBeInTheDocument();
    expect(screen.getByRole('navigation')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Diese Seite konnte nicht angezeigt werden',
    );
    expect(screen.getByRole('alert')).toHaveTextContent('items.map is not a function');
  });

  it('going to another page leaves the error behind', async () => {
    render(
      <I18nextProvider i18n={i18n}>
        <NavigationProvider initialPage="undo">
          <App />
        </NavigationProvider>
      </I18nextProvider>,
    );
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('nav-help'));

    expect(await screen.findByText('Hilfe-Seite')).toBeInTheDocument();
    expect(screen.queryByTestId('error-boundary-page')).toBeNull();
  });

  it('a page chunk that does not load lands in the page boundary, the shell stays', async () => {
    render(
      <I18nextProvider i18n={i18n}>
        <NavigationProvider initialPage="photo-sync">
          <App />
        </NavigationProvider>
      </I18nextProvider>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Diese Seite konnte nicht angezeigt werden',
    );
    expect(screen.getByTestId('titlebar')).toBeInTheDocument();
    expect(screen.getByRole('navigation')).toBeInTheDocument();
  });
});
