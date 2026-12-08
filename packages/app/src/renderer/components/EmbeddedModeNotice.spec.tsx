// ---------------------------------------------------------------------------
// EmbeddedModeNotice — "backups only run while this app is open" (WP8)
// ---------------------------------------------------------------------------
// Field feedback 2026-12 #3: after a plain install only the desktop app ran;
// jobs ran only while someone was logged in with the app open, and nobody
// noticed until a backup was missing.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { EmbeddedModeNotice, EMBEDDED_NOTICE_DISMISS_KEY } from './EmbeddedModeNotice.js';

type Link = 'embedded' | 'paired' | 'needs-pairing' | 'foreign' | 'unreachable';

function stubBridge(link: Link, available: boolean): void {
  vi.stubGlobal('syncvault', {
    service: {
      getLink: vi.fn().mockResolvedValue(link),
      getInstallOffer: vi
        .fn()
        .mockResolvedValue({ available, cli: available ? 'C:\\SV\\syncvault.cmd' : null }),
    },
  });
}

describe('EmbeddedModeNotice', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says that backups only run while the app is open, with the way out', async () => {
    stubBridge('embedded', true);
    const onSetUp = vi.fn();
    const { container } = render(<EmbeddedModeNotice onSetUpService={onSetUp} />);
    const region = await screen.findByRole('status');
    expect(region).toHaveTextContent('Sicherungen laufen nur, solange SyncVault geöffnet ist.');
    // Icon + text, never colour alone; the icon is decoration.
    expect(region.querySelector('[aria-hidden="true"]')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Als Dienst einrichten/ }));
    expect(onSetUp).toHaveBeenCalledTimes(1);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('the action is reachable with the keyboard', async () => {
    stubBridge('embedded', true);
    const onSetUp = vi.fn();
    render(<EmbeddedModeNotice onSetUpService={onSetUp} />);
    await screen.findByRole('status');
    await userEvent.tab();
    expect(screen.getByRole('button', { name: /Als Dienst einrichten/ })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onSetUp).toHaveBeenCalledTimes(1);
  });

  it.each<Link>(['paired', 'needs-pairing', 'unreachable', 'foreign'])(
    'is never shown in service mode (%s)',
    async (link) => {
      stubBridge(link, true);
      const { container } = render(<EmbeddedModeNotice onSetUpService={vi.fn()} />);
      await waitFor(() => expect(window.syncvault?.service?.getLink).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(container).toBeEmptyDOMElement();
    },
  );

  it('is not shown where no Windows service exists (Linux, macOS)', async () => {
    stubBridge('embedded', false);
    const { container } = render(<EmbeddedModeNotice onSetUpService={vi.fn()} />);
    await waitFor(() =>
      expect(window.syncvault?.service?.getInstallOffer).toHaveBeenCalledTimes(1),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it('is not shown by an older main process without the offer', async () => {
    vi.stubGlobal('syncvault', {
      service: { getLink: vi.fn().mockResolvedValue('embedded') },
    });
    const { container } = render(<EmbeddedModeNotice onSetUpService={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it('hides for this session only — never in the persistent storage', async () => {
    stubBridge('embedded', true);
    const first = render(<EmbeddedModeNotice onSetUpService={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: /Ausblenden/ }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(window.sessionStorage.getItem(EMBEDDED_NOTICE_DISMISS_KEY)).not.toBeNull();
    expect(window.localStorage.length).toBe(0);
    first.unmount();

    // Same session (a reload, another page): stays hidden.
    const second = render(<EmbeddedModeNotice onSetUpService={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 0));
    expect(second.container).toBeEmptyDOMElement();
    second.unmount();

    // Next start: the session storage is gone, the notice is back.
    window.sessionStorage.clear();
    render(<EmbeddedModeNotice onSetUpService={vi.fn()} />);
    expect(await screen.findByRole('status')).toBeVisible();
  });
});
