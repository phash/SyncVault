// ---------------------------------------------------------------------------
// useServiceLink — first answer plus pushed changes (F4 / H-2)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useServiceLink, type ServiceLink } from './useServiceLink.js';

function Probe(): React.JSX.Element {
  return <span data-testid="link">{useServiceLink() ?? 'null'}</span>;
}

function stub(first: Promise<ServiceLink>): { push: (s: ServiceLink) => void; off: () => void } {
  let listener: ((s: ServiceLink) => void) | null = null;
  const off = vi.fn(() => {
    listener = null;
  });
  vi.stubGlobal('syncvault', {
    service: {
      getLink: vi.fn(() => first),
      onLinkChanged: vi.fn((cb: (s: ServiceLink) => void) => {
        listener = cb;
        return off;
      }),
    },
  });
  return { push: (s) => listener?.(s), off };
}

describe('useServiceLink', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('starts with the first answer and follows every pushed change', async () => {
    const bridge = stub(Promise.resolve('unreachable'));
    render(<Probe />);
    expect(await screen.findByText('unreachable')).toBeInTheDocument();
    act(() => bridge.push('paired'));
    expect(screen.getByTestId('link')).toHaveTextContent('paired');
  });

  it('a late first answer never overwrites a newer push', async () => {
    let answer!: (s: ServiceLink) => void;
    const bridge = stub(new Promise<ServiceLink>((r) => (answer = r)));
    render(<Probe />);
    act(() => bridge.push('paired'));
    await act(async () => answer('embedded'));
    expect(screen.getByTestId('link')).toHaveTextContent('paired');
  });

  it('unsubscribes on unmount', async () => {
    const bridge = stub(Promise.resolve('embedded'));
    const { unmount } = render(<Probe />);
    await screen.findByText('embedded');
    unmount();
    expect(bridge.off).toHaveBeenCalledTimes(1);
  });
});
