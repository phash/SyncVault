// ---------------------------------------------------------------------------
// ServiceHardeningPanel — opt-in switch to the virtual service account
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { ServiceHardeningPanel } from './ServiceHardeningPanel.js';

type State = 'granted' | 'needs-grant' | 'missing' | 'network' | 'mapped-drive';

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
    expect(screen.getByText(/Netzwerkpfad/)).toBeVisible();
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
