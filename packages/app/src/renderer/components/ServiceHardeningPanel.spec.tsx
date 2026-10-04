// ---------------------------------------------------------------------------
// ServiceHardeningPanel — opt-in switch to the virtual service account
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { ServiceHardeningPanel } from './ServiceHardeningPanel.js';

type State = 'granted' | 'needs-grant' | 'missing' | 'network';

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

  it('switches through the elevated reconfigure and disappears when done', async () => {
    const service = stub([{ path: 'E:\\Backup', state: 'granted' }]);
    service.getHardening
      .mockResolvedValueOnce({ offer: true, folders: [{ path: 'E:\\Backup', state: 'granted' }] })
      .mockResolvedValueOnce({ offer: false, folders: [] });
    const { container } = render(<ServiceHardeningPanel />);
    await userEvent.click(await screen.findByRole('button', { name: /jetzt härten/i }));
    expect(service.harden).toHaveBeenCalledTimes(1);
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
