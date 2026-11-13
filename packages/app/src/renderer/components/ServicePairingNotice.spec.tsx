// ---------------------------------------------------------------------------
// ServicePairingNotice — one-time pairing with the Windows Service (SVC-6)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { useEffect } from 'react';
import { ServicePairingNotice } from './ServicePairingNotice.js';
import { NavigationProvider, useUnsavedWork } from '../context/NavigationContext.js';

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

  // Review 2026-11-12 #81: the administrator approved, the pairing failed in
  // the service — saying "abgebrochen" sent them round the same prompt.
  it('says the approved pairing failed in the service and how to see why', async () => {
    stubBridge(
      'needs-pairing',
      vi.fn().mockResolvedValue({ state: 'needs-pairing', error: 'refused' }),
    );
    render(<ServicePairingNotice onPaired={reload} />);
    await userEvent.click(await screen.findByRole('button', { name: /Mit Dienst verbinden/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).not.toHaveTextContent(/abgebrochen/);
    expect(alert).toHaveTextContent(/syncvault service pair/);
  });

  // Review 2026-11-12 #1: a LocalSystem service is not paired — the notice
  // says why and offers the hardening right there (no pairing needed for it).
  it('offers "Dienst härten" when pairing is refused because of LocalSystem', async () => {
    const harden = vi.fn().mockResolvedValue({ result: 'done' });
    vi.stubGlobal('syncvault', {
      service: {
        getLink: vi.fn().mockResolvedValue('needs-pairing'),
        pair: vi.fn().mockResolvedValue({ state: 'needs-pairing', error: 'harden-first' }),
        harden,
      },
    });
    render(<ServicePairingNotice onPaired={reload} />);
    await userEvent.click(await screen.findByRole('button', { name: /Mit Dienst verbinden/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/LocalSystem/);
    await userEvent.click(screen.getByRole('button', { name: /Jetzt härten/ }));
    expect(harden).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('status')).toHaveTextContent(/gehärtet/);
    expect(screen.queryByRole('button', { name: /Jetzt härten/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Mit Dienst verbinden/ })).toBeEnabled();
  });

  it('names the reconfigure console when the hardening is not ready yet', async () => {
    vi.stubGlobal('syncvault', {
      service: {
        getLink: vi.fn().mockResolvedValue('needs-pairing'),
        pair: vi.fn().mockResolvedValue({ state: 'needs-pairing', error: 'harden-first' }),
        harden: vi.fn().mockResolvedValue({ result: 'not-ready' }),
      },
    });
    render(<ServicePairingNotice onPaired={reload} />);
    await userEvent.click(await screen.findByRole('button', { name: /Mit Dienst verbinden/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Jetzt härten/ }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/syncvault service reconfigure/),
    );
  });

  // Review 2026-11-12 #163: a pairing folder another user created first.
  it('names the pairing folder and the remedy when another user owns it', async () => {
    stubBridge(
      'needs-pairing',
      vi.fn().mockResolvedValue({ state: 'needs-pairing', error: 'dir-foreign' }),
    );
    render(<ServicePairingNotice onPaired={reload} />);
    await userEvent.click(await screen.findByRole('button', { name: /Mit Dienst verbinden/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/SyncVault-pairing/);
    expect(alert).toHaveTextContent(/rmdir/);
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

  // Review 2026-11-12 #77: an elevated grant that ran and refused is not
  // "abgebrochen" — retrying the prompt cannot help.
  it('says a refused grant was refused, not cancelled, and names the manual route', async () => {
    vi.stubGlobal('syncvault', {
      service: {
        getLink: vi.fn().mockResolvedValue('paired'),
        getUnreachableFolders: vi.fn().mockResolvedValue(['C:\\Users\\m\\Fotos']),
        grant: vi.fn().mockResolvedValue({ ok: false, error: 'refused' }),
      },
    });
    render(<ServicePairingNotice onPaired={vi.fn()} />);
    await userEvent.click(await screen.findByRole('checkbox', { name: /Fotos/ }));
    await userEvent.click(screen.getByRole('button', { name: /freigeben/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).not.toHaveTextContent(/wurde abgebrochen/);
    expect(alert).toHaveTextContent(/verweigert/);
    expect(alert).toHaveTextContent(/syncvault service grant/);
  });

  // Review 2026-11-12 #149: the notice could not be hidden, also for folders
  // that can never be granted.
  describe('Ausblenden (#149)', () => {
    afterEach(() => window.localStorage.clear());

    function stubFolders(folders: string[]): { push: (f: string[]) => void } {
      let listener: ((f: string[]) => void) | null = null;
      vi.stubGlobal('syncvault', {
        service: {
          getLink: vi.fn().mockResolvedValue('paired'),
          getUnreachableFolders: vi.fn().mockResolvedValue(folders),
          onUnreachableFoldersChanged: vi.fn((cb: (f: string[]) => void) => {
            listener = cb;
            return () => undefined;
          }),
          grant: vi.fn().mockResolvedValue({ ok: false, error: 'refused' }),
        },
      });
      return { push: (f) => act(() => listener?.(f)) };
    }

    it('hides the list for that set of folders, also after a new mount', async () => {
      stubFolders(['D:\\x']);
      const first = render(<ServicePairingNotice onPaired={vi.fn()} />);
      await userEvent.click(await screen.findByRole('button', { name: /Ausblenden/ }));
      expect(screen.queryByTestId('service-unreachable-folders')).not.toBeInTheDocument();
      first.unmount();
      render(<ServicePairingNotice onPaired={vi.fn()} />);
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByTestId('service-unreachable-folders')).not.toBeInTheDocument();
    });

    it('shows it again when the set of folders changes', async () => {
      const bridge = stubFolders(['D:\\x']);
      render(<ServicePairingNotice onPaired={vi.fn()} />);
      await userEvent.click(await screen.findByRole('button', { name: /Ausblenden/ }));
      bridge.push(['D:\\x', 'D:\\y']);
      expect(await screen.findByTestId('service-unreachable-folders')).toBeVisible();
    });

    it('can still be hidden after a refused grant', async () => {
      stubFolders(['D:\\x']);
      render(<ServicePairingNotice onPaired={vi.fn()} />);
      await userEvent.click(await screen.findByRole('checkbox', { name: /D:/ }));
      await userEvent.click(screen.getByRole('button', { name: /freigeben/ }));
      await screen.findByRole('alert');
      await userEvent.click(screen.getByRole('button', { name: /Ausblenden/ }));
      expect(screen.queryByTestId('service-unreachable-folders')).not.toBeInTheDocument();
    });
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

// Review 2026-11-12 #79: becoming 'paired' reloaded the window, and a job the
// user was building while the service started (or before pairing) was gone.
describe('ServicePairingNotice — unsaved input survives the connection', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Stands in for a page with (or without) unsaved input. */
  function DirtyProbe({ dirty }: { dirty: boolean }): null {
    const { setUnsavedWork } = useUnsavedWork();
    useEffect(() => setUnsavedWork(dirty ? 'Verwerfen?' : null), [dirty, setUnsavedWork]);
    return null;
  }

  /** Inline tree, so a rerender is a prop change on the same instances. */
  const tree = (dirty: boolean, reload: () => void): React.JSX.Element => (
    <NavigationProvider initialPage="job-editor">
      <DirtyProbe dirty={dirty} />
      <ServicePairingNotice onPaired={reload} />
    </NavigationProvider>
  );

  it('does not reload while a form has unsaved input when the link turns paired', async () => {
    const reload = vi.fn();
    const bridge = pushBridge('unreachable');
    render(tree(true, reload));
    await screen.findByTestId('service-unreachable');
    act(() => bridge.pushLink('paired'));
    expect(await screen.findByTestId('service-reload-deferred')).toHaveTextContent(/verbunden/i);
    expect(screen.getByTestId('service-reload-deferred')).toHaveAttribute('role', 'status');
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads once the unsaved input is gone', async () => {
    const reload = vi.fn();
    const bridge = pushBridge('unreachable');
    const { rerender } = render(tree(true, reload));
    await screen.findByTestId('service-unreachable');
    act(() => bridge.pushLink('paired'));
    await screen.findByTestId('service-reload-deferred');
    rerender(tree(false, reload));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('pairing from the banner with unsaved input waits, and "reload now" reloads', async () => {
    const reload = vi.fn();
    pushBridge('needs-pairing', { pair: vi.fn().mockResolvedValue({ state: 'paired' }) });
    render(tree(true, reload));
    await userEvent.click(await screen.findByRole('button', { name: /Mit Dienst verbinden/ }));
    expect(await screen.findByTestId('service-reload-deferred')).toBeVisible();
    expect(reload).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: /Jetzt neu laden/ }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
