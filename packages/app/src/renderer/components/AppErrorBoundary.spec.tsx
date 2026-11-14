// ---------------------------------------------------------------------------
// SyncVault — AppErrorBoundary (Review 2026-11-12 #27)
// ---------------------------------------------------------------------------
// Without a boundary React unmounts the whole root on any render exception.
// The window is frameless: titlebar, window buttons and drag region go with
// it, and what stays is a dark rectangle without a word.
// ---------------------------------------------------------------------------

import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { axe } from 'jest-axe';
import i18n from '../i18n/index.js';
import { AppErrorBoundary } from './AppErrorBoundary.js';

let shouldThrow = true;

function Boom(): React.JSX.Element {
  if (shouldThrow) throw new Error('Cannot read properties of undefined');
  return <p>Seite geladen</p>;
}

function renderWith(ui: React.ReactNode): ReturnType<typeof render> {
  return render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>);
}

describe('AppErrorBoundary', () => {
  let close: ReturnType<typeof vi.fn>;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    shouldThrow = true;
    close = vi.fn(async () => undefined);
    // TST-29: stub the bridge, never `window`.
    vi.stubGlobal('syncvault', {
      window: { minimize: vi.fn(), maximize: vi.fn(), close },
    });
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders its children while nothing fails', () => {
    shouldThrow = false;
    renderWith(
      <AppErrorBoundary variant="app">
        <Boom />
      </AppErrorBoundary>,
    );
    expect(screen.getByText('Seite geladen')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  describe('variant "app" — the whole tree failed', () => {
    it('keeps the titlebar, says what happened and offers a reload', () => {
      const reload = vi.fn();
      renderWith(
        <AppErrorBoundary variant="app" reload={reload}>
          <Boom />
        </AppErrorBoundary>,
      );

      // The window can still be moved and closed.
      expect(screen.getByTestId('titlebar')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('window-close'));
      expect(close).toHaveBeenCalledTimes(1);

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('Die Oberfläche ist auf einen Fehler gestoßen');
      expect(alert).toHaveTextContent('Cannot read properties of undefined');

      fireEvent.click(screen.getByRole('button', { name: 'Fenster neu laden' }));
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('writes the error to the console instead of swallowing it', () => {
      renderWith(
        <AppErrorBoundary variant="app">
          <Boom />
        </AppErrorBoundary>,
      );
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('[AppErrorBoundary]'),
        expect.any(Error),
        expect.anything(),
      );
    });

    it('has no accessibility violations', async () => {
      const { container } = renderWith(
        <AppErrorBoundary variant="app">
          <Boom />
        </AppErrorBoundary>,
      );
      expect(await axe(container)).toHaveNoViolations();
    });
  });

  describe('variant "page" — one page failed', () => {
    it('leaves everything around the page mounted and shows no second titlebar', () => {
      renderWith(
        <div data-testid="app-shell">
          <nav>Navigation</nav>
          <AppErrorBoundary variant="page">
            <Boom />
          </AppErrorBoundary>
        </div>,
      );

      expect(screen.getByText('Navigation')).toBeInTheDocument();
      expect(screen.queryByTestId('titlebar')).toBeNull();
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Diese Seite konnte nicht angezeigt werden',
      );
    });

    it('"Erneut versuchen" renders the page again', () => {
      renderWith(
        <AppErrorBoundary variant="page">
          <Boom />
        </AppErrorBoundary>,
      );
      shouldThrow = false;
      fireEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }));

      expect(screen.getByText('Seite geladen')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('offers the reload as well (a chunk that failed to load stays failed)', () => {
      const reload = vi.fn();
      renderWith(
        <AppErrorBoundary variant="page" reload={reload}>
          <Boom />
        </AppErrorBoundary>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Fenster neu laden' }));
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('a new resetKey (another page) clears the error', () => {
      function Host(): React.JSX.Element {
        const [page, setPage] = useState('a');
        return (
          <>
            <button type="button" onClick={() => setPage('b')}>
              weiter
            </button>
            <AppErrorBoundary variant="page" resetKey={page}>
              {page === 'a' ? <Boom /> : <p>Seite B</p>}
            </AppErrorBoundary>
          </>
        );
      }
      renderWith(<Host />);
      expect(screen.getByRole('alert')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'weiter' }));

      expect(screen.getByText('Seite B')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});
