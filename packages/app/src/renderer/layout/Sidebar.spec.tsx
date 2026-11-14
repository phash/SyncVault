import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Sidebar } from './Sidebar.js';
import { createFakeWebSocket, FakeWebSocketProvider } from '../test-utils/fake-web-socket.js';

function mockMatchMedia(matches = false) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

/** Like mockMatchMedia, but hands out the registered `change` listener. */
function mockMatchMediaWithListener(initial: boolean): {
  fire: (matches: boolean) => void;
} {
  const listeners: Array<(e: { matches: boolean }) => void> = [];
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: initial,
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: (e: { matches: boolean }) => void) => {
        listeners.push(cb);
      },
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  return {
    fire: (matches) => {
      act(() => {
        for (const cb of listeners) cb({ matches });
      });
    },
  };
}

/** The parent's real state, so a click really changes `collapsed`. */
function Harness({ initial = false }: { initial?: boolean }): React.JSX.Element {
  const [collapsed, setCollapsed] = useState(initial);
  return <Sidebar collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} />;
}

describe('Sidebar', () => {
  beforeEach(() => {
    mockMatchMedia(false); // wide screen by default, no auto-collapse
  });

  describe('rendering', () => {
    it('should render the navigation landmark', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      const navElements = screen.getAllByRole('navigation', { name: 'Hauptnavigation' });
      expect(navElements.length).toBeGreaterThanOrEqual(1);
    });

    it('should render with data-testid', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    });

    it('should render all navigation items when expanded', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      expect(screen.getByText('Dashboard')).toBeInTheDocument();
      expect(screen.getByText('Jobs')).toBeInTheDocument();
      expect(screen.getByText('Verlauf')).toBeInTheDocument();
      expect(screen.getByText('Einstellungen')).toBeInTheDocument();
      expect(screen.getByText('Wiederherstellen')).toBeInTheDocument();
    });

    it('should render service status region', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      expect(screen.getByRole('status', { name: 'Dienststatus' })).toBeInTheDocument();
    });

    it('should show "Dienst läuft" label when expanded and connected', () => {
      render(
        <FakeWebSocketProvider socket={createFakeWebSocket({ isConnected: true })}>
          <Sidebar collapsed={false} onToggle={vi.fn()} />
        </FakeWebSocketProvider>,
      );
      expect(screen.getByText('Dienst läuft')).toBeInTheDocument();
    });

    it('should render the toggle button', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      expect(screen.getByTestId('sidebar-toggle')).toBeInTheDocument();
    });
  });

  describe('collapsed state', () => {
    it('should set aria-expanded="false" on toggle button when collapsed', () => {
      render(<Sidebar collapsed={true} onToggle={vi.fn()} />);
      expect(screen.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'false');
    });

    it('should set aria-expanded="true" on toggle button when expanded', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      expect(screen.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'true');
    });

    it('should show "Navigationsleiste aufklappen" label when collapsed', () => {
      render(<Sidebar collapsed={true} onToggle={vi.fn()} />);
      expect(
        screen.getByRole('button', { name: 'Navigationsleiste aufklappen' }),
      ).toBeInTheDocument();
    });

    it('should show "Navigationsleiste einklappen" label when expanded', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      expect(
        screen.getByRole('button', { name: 'Navigationsleiste einklappen' }),
      ).toBeInTheDocument();
    });

    it('should still include nav item labels in DOM when collapsed (for screen readers)', () => {
      render(<Sidebar collapsed={true} onToggle={vi.fn()} />);
      // Labels are present via sr-only spans even when visually hidden
      const dashboardItems = screen.getAllByText('Dashboard');
      expect(dashboardItems.length).toBeGreaterThan(0);
    });
  });

  // Review 2026-11-12 #98: below 1100 px the expand button did nothing — an
  // internal "auto collapsed" flag and a CSS !important width pinned it.
  describe('narrow window (auto-collapse)', () => {
    it('collapses on a narrow window and still expands on a click', async () => {
      mockMatchMediaWithListener(true);
      render(<Harness />);
      const toggle = screen.getByTestId('sidebar-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByTestId('sidebar')).toHaveClass('sv-sidebar--collapsed');

      await userEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(toggle).toHaveAccessibleName('Navigationsleiste einklappen');
      expect(screen.getByTestId('sidebar')).not.toHaveClass('sv-sidebar--collapsed');

      await userEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    });

    it('collapses when the window becomes narrow; the user may expand again', async () => {
      const mq = mockMatchMediaWithListener(false);
      render(<Harness />);
      const toggle = screen.getByTestId('sidebar-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'true');

      mq.fire(true);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      await userEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');
    });

    it('expands again on widening only when the collapse was automatic', async () => {
      const mq = mockMatchMediaWithListener(false);
      render(<Harness />);
      const toggle = screen.getByTestId('sidebar-toggle');
      mq.fire(true);
      mq.fire(false);
      expect(toggle).toHaveAttribute('aria-expanded', 'true');

      // A collapse the user chose stays when the window widens.
      await userEvent.click(toggle);
      mq.fire(true);
      mq.fire(false);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
    });
  });

  describe('active page', () => {
    it('should mark the active page button with aria-current="page"', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} activePage="jobs" />);
      const jobsButton = screen.getByRole('button', { name: /Jobs/ });
      expect(jobsButton).toHaveAttribute('aria-current', 'page');
    });

    it('should not set aria-current on inactive nav items', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} activePage="jobs" />);
      const dashboardButton = screen.getByRole('button', { name: /Dashboard/ });
      expect(dashboardButton).not.toHaveAttribute('aria-current');
    });

    it('should default activePage to dashboard', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      const dashboardButton = screen.getByRole('button', { name: /Dashboard/ });
      expect(dashboardButton).toHaveAttribute('aria-current', 'page');
    });
  });

  describe('navigation', () => {
    it('should call onNavigate when a nav item is clicked', async () => {
      const user = userEvent.setup();
      const onNavigate = vi.fn();
      render(<Sidebar collapsed={false} onToggle={vi.fn()} onNavigate={onNavigate} />);
      await user.click(screen.getByRole('button', { name: /Jobs/ }));
      expect(onNavigate).toHaveBeenCalledWith('jobs');
    });

    it('should call onNavigate with correct page id for each nav item', async () => {
      const user = userEvent.setup();
      const onNavigate = vi.fn();
      render(<Sidebar collapsed={false} onToggle={vi.fn()} onNavigate={onNavigate} />);
      await user.click(screen.getByRole('button', { name: /Verlauf/ }));
      expect(onNavigate).toHaveBeenCalledWith('logs');
    });

    it('should call onToggle when toggle button is clicked', async () => {
      const user = userEvent.setup();
      const onToggle = vi.fn();
      render(<Sidebar collapsed={false} onToggle={onToggle} />);
      await user.click(screen.getByTestId('sidebar-toggle'));
      expect(onToggle).toHaveBeenCalledTimes(1);
    });
  });

  describe('keyboard shortcuts', () => {
    it('should call onNavigate with "dashboard" on Ctrl+1', async () => {
      const user = userEvent.setup();
      const onNavigate = vi.fn();
      render(<Sidebar collapsed={false} onToggle={vi.fn()} onNavigate={onNavigate} />);
      await user.keyboard('{Control>}1{/Control}');
      expect(onNavigate).toHaveBeenCalledWith('dashboard');
    });

    it('should call onNavigate with "jobs" on Ctrl+2', async () => {
      const user = userEvent.setup();
      const onNavigate = vi.fn();
      render(<Sidebar collapsed={false} onToggle={vi.fn()} onNavigate={onNavigate} />);
      await user.keyboard('{Control>}2{/Control}');
      expect(onNavigate).toHaveBeenCalledWith('jobs');
    });

    it('should call onNavigate with "logs" on Ctrl+3', async () => {
      const user = userEvent.setup();
      const onNavigate = vi.fn();
      render(<Sidebar collapsed={false} onToggle={vi.fn()} onNavigate={onNavigate} />);
      await user.keyboard('{Control>}3{/Control}');
      expect(onNavigate).toHaveBeenCalledWith('logs');
    });

    it('should not call onNavigate without Ctrl key', async () => {
      const user = userEvent.setup();
      const onNavigate = vi.fn();
      render(<Sidebar collapsed={false} onToggle={vi.fn()} onNavigate={onNavigate} />);
      await user.keyboard('1');
      expect(onNavigate).not.toHaveBeenCalled();
    });
    // Review 2026-11-12 #143: the tooltip said "Ctrl+3" on a German keyboard.
    it('names the shortcut with the German key label in the tooltip', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      expect(screen.getByTestId('nav-dashboard')).toHaveAttribute('title', 'Strg+1');
    });

    it('adds the shortcut to the label when collapsed', () => {
      render(<Sidebar collapsed onToggle={vi.fn()} />);
      expect(screen.getByTestId('nav-dashboard')).toHaveAttribute('title', 'Dashboard (Strg+1)');
    });
  });

  // APP-8: the status used to be the hard-coded string "Service läuft",
  // even with the service gone.
  describe('service status (APP-8)', () => {
    function renderWith(isConnected: boolean, collapsed = false): void {
      render(
        <FakeWebSocketProvider socket={createFakeWebSocket({ isConnected })}>
          <Sidebar collapsed={collapsed} onToggle={vi.fn()} />
        </FakeWebSocketProvider>,
      );
    }

    it('says the service runs while the WebSocket is connected', () => {
      renderWith(true);
      const status = screen.getByRole('status', { name: 'Dienststatus' });
      expect(status).toHaveTextContent('Dienst läuft');
      expect(status.querySelector('.sv-sidebar__status-dot--running')).not.toBeNull();
    });

    it('says it is NOT reachable when disconnected — icon + text, not colour only', () => {
      renderWith(false);
      const status = screen.getByRole('status', { name: 'Dienststatus' });
      expect(status).toHaveTextContent('Dienst nicht erreichbar');
      expect(status).not.toHaveTextContent('Dienst läuft');
      const icon = status.querySelector('.sv-sidebar__status-dot--stopped');
      expect(icon?.textContent?.trim()).not.toBe('');
    });

    it('keeps the state for screen readers when collapsed', () => {
      renderWith(false, true);
      expect(screen.getByRole('status', { name: 'Dienststatus' })).toHaveTextContent(
        'Dienst nicht erreichbar',
      );
    });
  });

  // Review 2026-11-12 #180: aria-label on a plain div is never announced.
  // The version is real text — visible when expanded, sr-only when collapsed.
  describe('version (review 2026-11-12 #180)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function stubVersion(): void {
      vi.stubGlobal('syncvault', { app: { getVersion: vi.fn().mockResolvedValue('0.10.8') } });
    }

    it('reads "Version 0.10.8" when collapsed', async () => {
      stubVersion();
      render(<Sidebar collapsed={true} onToggle={vi.fn()} />);
      expect(await screen.findByText('Version 0.10.8')).toHaveClass('sv-sr-only');
    });

    it('shows the version and reads it with its prefix when expanded', async () => {
      stubVersion();
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
      const visible = await screen.findByText('v0.10.8');
      expect(visible).toBeVisible();
      expect(visible.closest('.sv-sidebar__version')).toHaveTextContent('Version');
      expect(visible.closest('.sv-sidebar__version')).not.toHaveAttribute('aria-label');
    });
  });
});
