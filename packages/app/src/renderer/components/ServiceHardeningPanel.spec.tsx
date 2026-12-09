// ---------------------------------------------------------------------------
// ServiceHardeningPanel — opt-in switch to the virtual service account
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { ServiceHardeningPanel } from './ServiceHardeningPanel.js';
import {
  dismissHardening,
  HARDENING_CHANGED_EVENT,
  reopenHardeningPanel,
} from './hardening-dismissal.js';

type State =
  | 'granted'
  | 'needs-grant'
  | 'missing'
  | 'network'
  | 'network-share'
  | 'network-share-password'
  | 'mapped-drive';

function stub(
  folders: Array<{ path: string; state: State }>,
  over: Record<string, unknown> = {},
): Record<string, ReturnType<typeof vi.fn>> {
  const service = {
    getHardening: vi.fn().mockResolvedValue({ offer: true, folders }),
    grant: vi.fn().mockResolvedValue({ ok: true }),
    harden: vi.fn().mockResolvedValue({ result: 'done' }),
    ...over,
  };
  vi.stubGlobal('syncvault', { service });
  return service;
}

describe('ServiceHardeningPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders nothing once the service already runs as the virtual account', async () => {
    vi.stubGlobal('syncvault', {
      service: { getHardening: vi.fn().mockResolvedValue({ offer: false, folders: [] }) },
    });
    const { container } = render(<ServiceHardeningPanel />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('lists what still blocks the switch and offers the grant per folder', async () => {
    const service = stub([
      { path: 'C:\\Users\\m\\Docs', state: 'needs-grant' },
      { path: 'E:\\Backup', state: 'granted' },
      { path: '\\\\nas\\share', state: 'network' },
    ]);
    render(<ServiceHardeningPanel />);
    expect(await screen.findByText('C:\\Users\\m\\Docs')).toBeVisible();
    expect(screen.getByText('\\\\nas\\share')).toBeVisible();
    // Only the folder that needs a grant gets a checkbox; nothing preselected.
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).not.toBeChecked();
    await userEvent.click(boxes[0]!);
    await userEvent.click(screen.getByRole('button', { name: /freigeben/i }));
    expect(service.grant).toHaveBeenCalledWith(['C:\\Users\\m\\Docs']);
  });

  // Review 2026-11-12 #80
  it('shows a mapped drive without a checkbox and says why', async () => {
    stub([{ path: 'M:\\Backup', state: 'mapped-drive' }]);
    render(<ServiceHardeningPanel />);
    expect(await screen.findByText('M:\\Backup')).toBeVisible();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText(/Zugeordnetes Netzlaufwerk/)).toBeVisible();
  });

  // F10: the panel used to vanish without a word after the switch.
  it('switches through the elevated reconfigure and confirms it, then can be closed', async () => {
    const service = stub([{ path: 'E:\\Backup', state: 'granted' }]);
    service
      .getHardening!.mockResolvedValueOnce({
        offer: true,
        folders: [{ path: 'E:\\Backup', state: 'granted' }],
      })
      .mockResolvedValueOnce({ offer: false, folders: [] });
    const { container } = render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
    expect(service.harden).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('status')).toHaveTextContent(/eingeschränkten Dienstkonto/);
    expect(screen.queryByRole('button', { name: /jetzt härten/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /schließen/i }));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('explains a refusal instead of pretending the switch happened', async () => {
    stub([{ path: 'C:\\Users\\m\\Docs', state: 'needs-grant' }], {
      harden: vi.fn().mockResolvedValue({ result: 'not-ready' }),
    });
    render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/noch nicht/i);
  });

  // Follow-up of #93: only a subfolder with its own permissions blocks; the
  // folder list cannot show it, so the text says what and where to look.
  it('says that a subfolder blocks when only subfolders do', async () => {
    stub([], { harden: vi.fn().mockResolvedValue({ result: 'subfolders-not-ready' }) });
    render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unterordner/);
  });
});

// Review 2026-11-12 #58: "läuft unverändert" was shown for every failure,
// also when the rollback left the service stopped or on the new account.
describe('ServiceHardeningPanel — what a failed switch left behind (#58)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('says that the service is stopped and how to start it', async () => {
    stub([], { harden: vi.fn().mockResolvedValue({ result: 'left-stopped' }) });
    render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/syncvault service start/);
    expect(alert).not.toHaveTextContent(/unverändert/);
  });

  it('says that the service account could not be set back', async () => {
    stub([], { harden: vi.fn().mockResolvedValue({ result: 'account-unknown' }) });
    render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
    const alert = await screen.findByRole('alert');
    // Review of fix run 4: reconfigure is no diagnosis — it switches again.
    // A read-only look at the account comes first, and the retry says so.
    expect(alert).toHaveTextContent(/sc\.exe qc syncvault\.exe/);
    expect(alert).toHaveTextContent(/syncvault service reconfigure.*wiederholt/);
    expect(alert).not.toHaveTextContent(/unverändert/);
  });

  // Review 2026-11-12 #59
  it('says that a switch is still running instead of starting a second one', async () => {
    stub([], { harden: vi.fn().mockResolvedValue({ result: 'busy' }) });
    render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/läuft noch/);
    expect(alert).not.toHaveTextContent(/fehlgeschlagen/);
  });

  it('no longer promises an unchanged service on a plain failure', async () => {
    stub([], { harden: vi.fn().mockResolvedValue({ result: 'failed' }) });
    render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
    expect(await screen.findByRole('alert')).not.toHaveTextContent(/läuft unverändert/);
  });
});

describe('ServiceHardeningPanel — review 2026-10-04', () => {
  afterEach(() => vi.unstubAllGlobals());

  // F9: a rejected grant was an unhandled rejection with no feedback.
  it('reports a grant that throws and lets the user try again', async () => {
    const service = stub([{ path: 'C:\\Users\\m\\Docs', state: 'needs-grant' }], {
      grant: vi.fn().mockRejectedValue(new Error('ipc gone')),
    });
    render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: /freigeben/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/nicht freigegeben werden/);
    expect(service.grant).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /jetzt härten/i })).toBeEnabled();
  });

  // F11: one row per folder, whatever the letter case.
  it('lists a folder once even when two jobs spell it differently', async () => {
    stub([
      { path: 'C:\\Users\\m\\Docs', state: 'needs-grant' },
      { path: 'c:\\users\\M\\docs', state: 'needs-grant' },
    ]);
    render(<ServiceHardeningPanel />);
    expect(await screen.findByText('C:\\Users\\m\\Docs')).toBeVisible();
    expect(screen.queryByText('c:\\users\\M\\docs')).toBeNull();
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  });

  // F4 / F10: the offer depends on the link (only a paired app gets one), and
  // the link can change after mount.
  it('asks again when the link changes', async () => {
    let onLink: ((l: string) => void) | null = null;
    const service = stub([], {
      getHardening: vi.fn().mockResolvedValueOnce({ offer: false, folders: [] }),
      getLink: vi.fn().mockResolvedValue('needs-pairing'),
      onLinkChanged: (cb: (l: string) => void) => {
        onLink = cb;
        return () => (onLink = null);
      },
    });
    service.getHardening!.mockResolvedValueOnce({
      offer: true,
      folders: [{ path: 'E:\\Backup', state: 'granted' }],
    });
    render(<ServiceHardeningPanel />);
    await waitFor(() => expect(onLink).not.toBeNull());
    act(() => onLink?.('paired'));
    expect(await screen.findByText('E:\\Backup')).toBeVisible();
  });
});

// Review 2026-11-12 #79
describe('ServiceHardeningPanel — review 2026-11-12 #79', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it.each(['missing', 'network', 'mapped-drive'] as const)(
    'does not ask for UAC while a folder is %s, and says what to fix first',
    async (state) => {
      const service = stub([
        { path: 'E:\\Backup', state: 'granted' },
        { path: 'F:\\Ziel', state },
      ]);
      render(<ServiceHardeningPanel />);
      const button = await screen.findByRole('button', { name: /jetzt härten/i });
      expect(button).toBeDisabled();
      expect(screen.getByTestId('service-hardening-blocked')).toHaveTextContent(/Zuerst/);
      await userEvent.click(button);
      expect(service.harden).not.toHaveBeenCalled();
    },
  );

  it('keeps the switch open for folders that only need a grant (the elevated step grants them)', async () => {
    const service = stub([{ path: 'D:\\Praxisdaten', state: 'needs-grant' }]);
    render(<ServiceHardeningPanel />);
    const button = await screen.findByRole('button', { name: /jetzt härten/i });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    expect(service.harden).toHaveBeenCalledTimes(1);
  });

  // WP10 10d: a share registered with user and password does not block.
  it('keeps the switch open for a folder on a registered share, and says how to check it', async () => {
    const service = stub([{ path: '\\\\nas\\backup\\praxis', state: 'network-share' }]);
    render(<ServiceHardeningPanel />);
    const button = await screen.findByRole('button', { name: /jetzt härten/i });
    expect(button).toBeEnabled();
    expect(screen.queryByTestId('service-hardening-blocked')).toBeNull();
    expect(screen.getByText(/Netzwerkfreigabe mit Zugangsdaten/)).toBeVisible();
    await userEvent.click(button);
    expect(service.harden).toHaveBeenCalledTimes(1);
  });

  // Review A4: the password is named for re-entry, the switch stays open.
  it('names a share whose password must be entered again after hardening, without blocking', async () => {
    const service = stub([{ path: '\\\\nas\\backup\\praxis', state: 'network-share-password' }]);
    render(<ServiceHardeningPanel />);
    const button = await screen.findByRole('button', { name: /jetzt härten/i });
    expect(button).toBeEnabled();
    expect(screen.queryByTestId('service-hardening-blocked')).toBeNull();
    expect(screen.getByText(/Passwort nach dem Härten neu eingeben/)).toBeVisible();
    await userEvent.click(button);
    expect(service.harden).toHaveBeenCalledTimes(1);
  });

  it('says that a network path blocks the switch', async () => {
    stub([{ path: '\\\\nas\\share', state: 'network' }]);
    render(<ServiceHardeningPanel />);
    expect(await screen.findByText(/verhindert die Umstellung/)).toBeVisible();
  });

  it.each([
    ['cancelled', /abgebrochen/],
    ['refused', /Wiederholung hilft nicht/],
  ])('names a grant that ended as %s', async (error, text) => {
    stub([{ path: 'C:\\Users\\m\\Docs', state: 'needs-grant' }], {
      grant: vi.fn().mockResolvedValue({ ok: false, error }),
    });
    render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: /freigeben/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
  });

  it('"Später" holds across a restart, and the settings can bring it back', async () => {
    stub([{ path: 'E:\\Backup', state: 'granted' }]);
    const first = render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /später/i }));
    expect(screen.queryByTestId('service-hardening')).toBeNull();
    first.unmount();

    render(<ServiceHardeningPanel />);
    await act(async () => {});
    expect(screen.queryByTestId('service-hardening')).toBeNull();

    act(() => reopenHardeningPanel());
    expect(await screen.findByTestId('service-hardening')).toBeVisible();
  });

  it('shows the panel when the browser storage cannot be read', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    stub([{ path: 'E:\\Backup', state: 'granted' }]);
    render(<ServiceHardeningPanel />);
    expect(await screen.findByTestId('service-hardening')).toBeVisible();
  });
});

// Review 2026-11-12 #15: after "Später" the full status (a PowerShell probe
// per job folder) ran on every start and every link change for nothing.
describe('ServiceHardeningPanel — no probes while dismissed (#15)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('asks nothing while "Später" holds, and asks once when reopened', async () => {
    dismissHardening();
    const service = stub([{ path: 'E:\\Backup', state: 'granted' }]);
    render(<ServiceHardeningPanel />);
    await act(async () => {});
    expect(service.getHardening).not.toHaveBeenCalled();
    act(() => reopenHardeningPanel());
    expect(await screen.findByTestId('service-hardening')).toBeVisible();
    expect(service.getHardening).toHaveBeenCalledTimes(1);
  });

  it('asks nothing on link changes while "Später" holds', async () => {
    dismissHardening();
    let onLink: ((l: string) => void) | null = null;
    const service = stub([], {
      getLink: vi.fn().mockResolvedValue('paired'),
      onLinkChanged: (cb: (l: string) => void) => {
        onLink = cb;
        return () => (onLink = null);
      },
    });
    render(<ServiceHardeningPanel />);
    await waitFor(() => expect(onLink).not.toBeNull());
    act(() => onLink?.('unreachable'));
    act(() => onLink?.('paired'));
    await act(async () => {});
    expect(service.getHardening).not.toHaveBeenCalled();
  });
});

// Review 2026-11-12 #155: Settings kept offering "Dienst härten …" after the
// switch — it is told when the state changed.
describe('ServiceHardeningPanel — tells the page about a change (#155)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it('announces a finished switch on window', async () => {
    const heard = vi.fn();
    window.addEventListener(HARDENING_CHANGED_EVENT, heard);
    try {
      stub([{ path: 'E:\\Backup', state: 'granted' }]);
      render(<ServiceHardeningPanel />);
      await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
      await waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
    } finally {
      window.removeEventListener(HARDENING_CHANGED_EVENT, heard);
    }
  });
});
