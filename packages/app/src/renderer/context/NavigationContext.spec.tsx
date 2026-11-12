// ---------------------------------------------------------------------------
// SyncVault — NavigationContext: unsaved input is asked about before leaving
// ---------------------------------------------------------------------------
// Review 2026-11-12 #31: Cancel, a sidebar entry or a deep link unmounted the
// job builder at once and the user's input was gone without a question.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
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
      <div data-testid="unsaved">{String(unsaved.unsavedWork)}</div>
    </>
  );
}

function setup(): { nav: () => Nav; unsaved: () => Unsaved } {
  let nav: Nav | null = null;
  let unsaved: Unsaved | null = null;
  render(
    <NavigationProvider initialPage="job-editor">
      <Probe
        onReady={(n, u) => {
          nav = n;
          unsaved = u;
        }}
      />
    </NavigationProvider>,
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

describe('NavigationContext — unsaved work', () => {
  afterEach(() => vi.restoreAllMocks());

  it('navigates without asking while nothing is unsaved', () => {
    const confirm = vi.spyOn(window, 'confirm');
    const { nav } = setup();
    act(() => nav().navigate('jobs'));
    expect(screen.getByTestId('page')).toHaveTextContent('jobs');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('stays when the user declines to drop unsaved input', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    expect(screen.getByTestId('unsaved')).toHaveTextContent('true');
    act(() => nav().navigate('dashboard'));
    expect(confirm).toHaveBeenCalledWith('Verwerfen?');
    expect(screen.getByTestId('page')).toHaveTextContent('job-editor');
  });

  it('leaves, and forgets the unsaved state, when the user agrees', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    act(() => nav().navigate('dashboard'));
    expect(screen.getByTestId('page')).toHaveTextContent('dashboard');
    expect(screen.getByTestId('unsaved')).toHaveTextContent('false');
  });

  it('asks nothing once the unsaved state was cleared', () => {
    const confirm = vi.spyOn(window, 'confirm');
    const { nav, unsaved } = setup();
    act(() => unsaved().setUnsavedWork('Verwerfen?'));
    act(() => unsaved().setUnsavedWork(null));
    act(() => nav().navigate('jobs'));
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByTestId('page')).toHaveTextContent('jobs');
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
