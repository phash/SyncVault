// ---------------------------------------------------------------------------
// ServicePairingNotice — one-time pairing with the Windows Service (SVC-6)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { ServicePairingNotice } from './ServicePairingNotice.js';

type Link = 'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable';

function stubBridge(link: Link, pair = vi.fn()): { pair: ReturnType<typeof vi.fn> } {
  vi.stubGlobal('syncvault', {
    service: { getLink: vi.fn().mockResolvedValue(link), pair },
  });
  return { pair };
}

describe('ServicePairingNotice', () => {
  const reload = vi.fn();
  beforeEach(() => {
    reload.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders nothing when the app runs its own embedded server', async () => {
    stubBridge('embedded');
    const { container } = render(<ServicePairingNotice onPaired={reload} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('renders nothing once paired', async () => {
    stubBridge('paired');
    const { container } = render(<ServicePairingNotice onPaired={reload} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('offers the pairing when the service runs and this user is not paired', async () => {
    stubBridge('needs-pairing');
    render(<ServicePairingNotice onPaired={reload} />);
    expect(await screen.findByRole('button', { name: /Mit Dienst verbinden/ })).toBeVisible();
    // Says WHY an administrator is involved, not just "error" — and that a
    // pairing delegates control of every job of the service.
    expect(screen.getByText(/Administrator/)).toBeVisible();
    expect(screen.getByText(/alle Jobs/)).toBeVisible();
  });

  it('pairs and reloads so every request and the live connection use the new token', async () => {
    const { pair } = stubBridge('needs-pairing', vi.fn().mockResolvedValue({ state: 'paired' }));
    render(<ServicePairingNotice onPaired={reload} />);
    await userEvent.click(await screen.findByRole('button', { name: /Mit Dienst verbinden/ }));
    expect(pair).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('says so when the administrator prompt was declined, and lets the user retry', async () => {
    stubBridge(
      'needs-pairing',
      vi.fn().mockResolvedValue({ state: 'needs-pairing', error: 'cancelled' }),
    );
    render(<ServicePairingNotice onPaired={reload} />);
    await userEvent.click(await screen.findByRole('button', { name: /Mit Dienst verbinden/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/abgebrochen/);
    expect(screen.getByRole('button', { name: /Mit Dienst verbinden/ })).toBeEnabled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('says the installed service is down instead of silently using another database', async () => {
    stubBridge('unreachable');
    render(<ServicePairingNotice onPaired={reload} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/syncvault service start/);
  });

  it('warns when another program holds the port instead of pretending all is well', async () => {
    stubBridge('foreign');
    render(<ServicePairingNotice onPaired={reload} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/7432/);
    expect(screen.queryByRole('button', { name: /Mit Dienst verbinden/ })).toBeNull();
  });
});

// SEC-6 / confused-deputy fix: folders are LISTED for the user to confirm,
// never granted silently.
describe('ServicePairingNotice — job folders the service cannot reach', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists them, preselects nothing, and grants only what the user ticks', async () => {
    const grant = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('syncvault', {
      service: {
        getLink: vi.fn().mockResolvedValue('paired'),
        getUnreachableFolders: vi.fn().mockResolvedValue(['C:\\Users\\m\\Fotos']),
        grant,
      },
    });
    render(<ServicePairingNotice onPaired={vi.fn()} />);
    expect(await screen.findByText('C:\\Users\\m\\Fotos')).toBeVisible();
    const button = screen.getByRole('button', { name: /freigeben/ });
    // Nothing is preselected: one click must not open everything.
    expect(button).toBeDisabled();
    expect(grant).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('checkbox', { name: /Fotos/ }));
    await userEvent.click(button);
    expect(grant).toHaveBeenCalledWith(['C:\\Users\\m\\Fotos']);
    await waitFor(() =>
      expect(screen.queryByTestId('service-unreachable-folders')).not.toBeInTheDocument(),
    );
  });

  it('shows nothing when the service reaches every folder', async () => {
    vi.stubGlobal('syncvault', {
      service: {
        getLink: vi.fn().mockResolvedValue('paired'),
        getUnreachableFolders: vi.fn().mockResolvedValue([]),
      },
    });
    const { container } = render(<ServicePairingNotice onPaired={vi.fn()} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

/** A bridge whose main process can push link and folder changes. */
function pushBridge(
  first: Link,
  extra: Record<string, unknown> = {},
): {
  pushLink: (l: Link) => void;
  pushFolders: (f: string[]) => void;
  foldersSubscribed: () => boolean;
} {
  let onLink: ((l: Link) => void) | null = null;
  let onFolders: ((f: string[]) => void) | null = null;
  vi.stubGlobal('syncvault', {
    service: {
      getLink: vi.fn().mockResolvedValue(first),
      getUnreachableFolders: vi.fn().mockResolvedValue([]),
      onLinkChanged: (cb: (l: Link) => void) => {
        onLink = cb;
        return () => (onLink = null);
      },
      onUnreachableFoldersChanged: (cb: (f: string[]) => void) => {
        onFolders = cb;
        return () => (onFolders = null);
      },
      ...extra,
    },
  });
  return {
    pushLink: (l) => onLink?.(l),
    pushFolders: (f) => onFolders?.(f),
    foldersSubscribed: () => onFolders !== null,
  };
}

// F4 / H-2: the link is not fixed at mount time.
describe('ServicePairingNotice — follows link changes after mount', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers the pairing once main reports it is needed, even after a first "embedded"', async () => {
    const bridge = pushBridge('embedded');
    const { container } = render(<ServicePairingNotice onPaired={vi.fn()} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    act(() => bridge.pushLink('needs-pairing'));
    expect(await screen.findByRole('button', { name: /Mit Dienst verbinden/ })).toBeVisible();
  });

  it('reloads when the service that was unreachable at start becomes usable', async () => {
    const reload = vi.fn();
    const bridge = pushBridge('unreachable');
    render(<ServicePairingNotice onPaired={reload} />);
    await screen.findByTestId('service-unreachable');
    act(() => bridge.pushLink('paired'));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('does not reload when the first answer already is "paired"', async () => {
    const reload = vi.fn();
    pushBridge('paired');
    const { container } = render(<ServicePairingNotice onPaired={reload} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(reload).not.toHaveBeenCalled();
  });
});

// F8: the scan can take far longer than the old 0 s / 5 s looks.
describe('ServicePairingNotice — a slow folder scan', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows folders reported by a scan that finishes long after mount', async () => {
    const bridge = pushBridge('paired');
    render(<ServicePairingNotice onPaired={vi.fn()} />);
    await waitFor(() => expect(bridge.foldersSubscribed()).toBe(true));
    act(() => bridge.pushFolders(['D:\\Fotos']));
    expect(await screen.findByText('D:\\Fotos')).toBeVisible();
  });
});

// F11: duplicates and network shares.
describe('ServicePairingNotice — folder list hygiene', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('lists a folder once and a network share without a checkbox, saying why', async () => {
    const bridge = pushBridge('paired');
    render(<ServicePairingNotice onPaired={vi.fn()} />);
    await waitFor(() => expect(bridge.foldersSubscribed()).toBe(true));
    act(() => bridge.pushFolders(['D:\\Fotos', 'd:\\fotos', '\\\\nas\\share']));
    expect(await screen.findAllByText('D:\\Fotos')).toHaveLength(1);
    expect(screen.queryByText('d:\\fotos')).toBeNull();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByText('\\\\nas\\share')).toBeVisible();
    expect(screen.getByText(/Netzwerkfreigabe/)).toBeVisible();
  });
});
