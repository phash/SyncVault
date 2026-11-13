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
        : Promise.resolve({ default: (): React.JSX.Element => <p>Seite</p> });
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
    const load = vi.fn(() => Promise.resolve({ default: (): React.JSX.Element => <p>ok</p> }));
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
});
