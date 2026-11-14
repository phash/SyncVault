// ---------------------------------------------------------------------------
// retryableLazy — a chunk that failed once loads on the next try
// ---------------------------------------------------------------------------

import React, { Component, Suspense, useState, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { retryableLazy, retryFailedChunks } from './lazy-retry.js';

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  render(): ReactNode {
    return this.state.failed ? (
      <button
        type="button"
        onClick={() => {
          retryFailedChunks();
          this.setState({ failed: false });
        }}
      >
        retry
      </button>
    ) : (
      this.props.children
    );
  }
}

describe('retryableLazy', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks for the chunk again after a failed load, and renders it then', async () => {
    let calls = 0;
    const Page = retryableLazy(() => {
      calls++;
      return calls === 1
        ? Promise.reject(new Error('Failed to fetch dynamically imported module'))
        : Promise.resolve((): React.JSX.Element => <p>Seite</p>);
    });
    function Host(): React.JSX.Element {
      const [n] = useState(0);
      return (
        <Boundary key={n}>
          <Suspense fallback={<p>lädt</p>}>
            <Page />
          </Suspense>
        </Boundary>
      );
    }
    render(<Host />);
    const retry = await screen.findByRole('button', { name: 'retry' });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(await screen.findByText('Seite')).toBeInTheDocument();
    expect(calls).toBe(2);
  });

  it('does not load a failed chunk again on its own', async () => {
    const load = vi.fn(() => Promise.reject(new Error('Failed to fetch')));
    const Page = retryableLazy(load);
    render(
      <Boundary>
        <Suspense fallback={null}>
          <Page />
        </Suspense>
      </Boundary>,
    );
    await screen.findByRole('button', { name: 'retry' });
    await new Promise((r) => setTimeout(r, 30));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('loads a working chunk once', async () => {
    const load = vi.fn(() => Promise.resolve((): React.JSX.Element => <p>ok</p>));
    const Page = retryableLazy(load);
    const { rerender } = render(
      <Suspense fallback={null}>
        <Page />
      </Suspense>,
    );
    await screen.findByText('ok');
    rerender(
      <Suspense fallback={null}>
        <Page />
      </Suspense>,
    );
    expect(load).toHaveBeenCalledTimes(1);
  });

  // Review 2026-11-12 #14: a preloaded page renders at once — no fallback is
  // committed, so React's 300 ms reveal throttle never applies.
  it('a preloaded page renders without suspending', async () => {
    const load = vi.fn(() => Promise.resolve((): React.JSX.Element => <p>sofort</p>));
    const Page = retryableLazy(load);
    await Page.preload();
    let fallbackMounted = false;
    function Fallback(): null {
      fallbackMounted = true;
      return null;
    }
    render(
      <Suspense fallback={<Fallback />}>
        <Page />
      </Suspense>,
    );
    expect(screen.getByText('sofort')).toBeInTheDocument();
    expect(fallbackMounted).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a preload and the first render share one load', async () => {
    const load = vi.fn(() => Promise.resolve((): React.JSX.Element => <p>einmal</p>));
    const Page = retryableLazy(load);
    const preload = Page.preload();
    render(
      <Suspense fallback={null}>
        <Page />
      </Suspense>,
    );
    await preload;
    expect(await screen.findByText('einmal')).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a failed preload leaves the page loadable, and the retry still works', async () => {
    let calls = 0;
    const Page = retryableLazy(() => {
      calls++;
      return calls <= 2
        ? Promise.reject(new Error('Failed to fetch'))
        : Promise.resolve((): React.JSX.Element => <p>doch</p>);
    });
    await expect(Page.preload()).rejects.toThrow('Failed to fetch');
    render(
      <Boundary>
        <Suspense fallback={null}>
          <Page />
        </Suspense>
      </Boundary>,
    );
    const retry = await screen.findByRole('button', { name: 'retry' });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(await screen.findByText('doch')).toBeInTheDocument();
    expect(calls).toBe(3);
  });
});
