// ---------------------------------------------------------------------------
// SyncVault — NavigationContext: unsaved input is asked about before leaving
// ---------------------------------------------------------------------------
// Review 2026-11-12 #31: Cancel, a sidebar entry or a deep link unmounted the
// job builder at once and the user's input was gone without a question.
// Review 2026-11-12 #35: the question is SyncVault's own dialog, not the
// native window.confirm (on Windows Electron the form's text fields could
// stay without a caret after "Abbrechen"), and the focus goes back.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useEffect } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider, useNavigation, useUnsavedWork } from './NavigationContext.js';

type Nav = ReturnType<typeof useNavigation>;
type Unsaved = ReturnType<typeof useUnsavedWork>;

function Probe({ onReady }: { onReady: (nav: Nav, unsaved: Unsaved) => void }) {
  const nav = useNavigation();
  const unsaved = useUnsavedWork();
  useEffect(() => onReady(nav, unsaved));
  return (
    <>
      <div data-testid="page">{nav.currentPage}</div>
      <div data-testid="params">{JSON.stringify(nav.params)}</div>
      <div data-testid="unsaved">{String(unsaved.unsavedWork)}</div>
      <label>
        Name
        <input data-testid="field" />
      </label>
    </>
  );
}

function setup(): { nav: () => Nav; unsaved: () => Unsaved } {
  let nav: Nav | null = null;
  let unsaved: Unsaved | null = null;
  render(
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="job-editor">
        <Probe
          onReady={(n, u) => {
            nav = n;
            unsaved = u;
          }}
        />
      </NavigationProvider>
    </I18nextProvider>,
  );
  return {
    nav: () => {
      if (!nav) throw new Error('not ready');
      return nav;
    },
    unsaved: () => {
      if (!unsaved) throw new Error('not ready');
      return unsaved;
    },
  };
}

function dialogButton(name: string): HTMLElement {
  return within(screen.getByRole('alertdialog')).getByRole('button', { name });
}

describe('NavigationContext — unsaved work', () => {
  afterEach(() => vi.restoreAllMocks());

  it('navigates without asking while nothing is unsaved', () => {
    const confirm = vi.spyOn(window, 'confirm');
    const { nav } = setup();
    act(() => nav().navigate('jobs'));
    expect(screen.getByTestId('page')).toHaveTextContent('jobs');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('asks in its own dialog, never with window.confirm (#35)', () => {
    const confirm = vi.spyOn(window, 'confirm');
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    expect(screen.getByTestId('unsaved')).toHaveTextContent('true');
    act(() => nav().navigate('dashboard'));

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveTextContent('Verwerfen?');
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByTestId('page')).toHaveTextContent('job-editor');
  });

  it('stays, and gives the focus back to the field, when the user cancels', () => {
    const { nav, unsaved } = setup();
    const field = screen.getByTestId('field');
    field.focus();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    act(() => nav().navigate('dashboard'));

    fireEvent.click(dialogButton(i18n.t('common.cancel')));

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('page')).toHaveTextContent('job-editor');
    expect(screen.getByTestId('unsaved')).toHaveTextContent('true');
    expect(field).toHaveFocus();
  });

  it('leaves, with the params, and forgets the unsaved state, when the user agrees', () => {
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    act(() => nav().navigate('logs', { status: 'error' }));

    fireEvent.click(dialogButton(i18n.t('nav.leaveConfirmOk')));

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('page')).toHaveTextContent('logs');
    expect(screen.getByTestId('params')).toHaveTextContent('{"status":"error"}');
    expect(screen.getByTestId('unsaved')).toHaveTextContent('false');
  });

  it('a second navigation while the question is open replaces the target', () => {
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    act(() => nav().navigate('logs'));
    act(() => nav().navigate('settings'));
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);

    fireEvent.click(dialogButton(i18n.t('nav.leaveConfirmOk')));
    expect(screen.getByTestId('page')).toHaveTextContent('settings');
  });

  it('asks nothing once the unsaved state was cleared', () => {
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    act(() => unsaved().setUnsavedWork(null));
    act(() => nav().navigate('jobs'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('page')).toHaveTextContent('jobs');
  });

  // Review of fix run 4: a leave question opened while a save was in flight
  // outlived it — the save navigated to the jobs page, and "discard unsaved
  // input?" stayed open over it although nothing was unsaved any more.
  it('a finished save closes the leave question it made obsolete', () => {
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    act(() => nav().navigate('dashboard'));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    act(() => {
      unsaved().setUnsavedWork(null);
      nav().navigate('jobs', { saved: 'job-1' });
    });

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('page')).toHaveTextContent('jobs');
    expect(screen.getByTestId('params')).toHaveTextContent('{"saved":"job-1"}');
  });

  it('clearing the unsaved state closes an open leave question', () => {
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    act(() => nav().navigate('dashboard'));
    act(() => unsaved().setUnsavedWork(null));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('outside a provider it reports nothing unsaved instead of throwing', () => {
    let seen: Unsaved | null = null;
    function Bare() {
      const u = useUnsavedWork();
      useEffect(() => {
        seen = u;
      });
      return null;
    }
    render(<Bare />);
    expect(seen).not.toBeNull();
    expect((seen as Unsaved | null)?.unsavedWork).toBe(false);
  });
});
