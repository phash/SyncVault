import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { AppShell } from './AppShell.js';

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

describe('AppShell', () => {
  beforeEach(() => {
    mockMatchMedia(false);
  });

  // WP8: the embedded-mode notice leads to Settings › Dienst.
  describe('embedded-mode notice', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      window.sessionStorage.clear();
    });

    it('opens Settings on the Dienst tab', async () => {
      vi.stubGlobal('syncvault', {
        service: {
          getLink: vi.fn().mockResolvedValue('embedded'),
          getInstallOffer: vi.fn().mockResolvedValue({ available: true, cli: 'C:\\x.cmd' }),
        },
      });
      const onNavigate = vi.fn();
      render(<AppShell onNavigate={onNavigate}>Content</AppShell>);
      const main = screen.getByRole('main');
      await userEvent.click(
        await within(main).findByRole('button', { name: /Als Dienst einrichten/ }),
      );
      expect(onNavigate).toHaveBeenCalledWith('settings', { section: 'service' });
    });
  });

  describe('rendering', () => {
    it('should render with app-shell testid', () => {
      render(<AppShell>Content</AppShell>);
      expect(screen.getByTestId('app-shell')).toBeInTheDocument();
    });

    it('should render the Titlebar', () => {
      render(<AppShell>Content</AppShell>);
      expect(screen.getByTestId('titlebar')).toBeInTheDocument();
    });

    it('should render the Sidebar', () => {
      render(<AppShell>Content</AppShell>);
      expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    });

    it('should render the main content area', () => {
      render(<AppShell>Content</AppShell>);
      expect(screen.getByRole('main')).toBeInTheDocument();
    });

    it('should render children inside the main area', () => {
      render(
        <AppShell>
          <div data-testid="child">Hello</div>
        </AppShell>,
      );
      const main = screen.getByRole('main');
      expect(main).toContainElement(screen.getByTestId('child'));
    });

    it('should render the skip-to-content link', () => {
      render(<AppShell>Content</AppShell>);
      expect(screen.getByRole('link', { name: 'Zum Inhalt springen' })).toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should have main landmark with aria-label', () => {
      render(<AppShell>Content</AppShell>);
      expect(screen.getByRole('main', { name: 'Seiteninhalt' })).toBeInTheDocument();
    });

    it('should have id="sv-main-content" on the main element for skip link', () => {
      render(<AppShell>Content</AppShell>);
      expect(screen.getByRole('main')).toHaveAttribute('id', 'sv-main-content');
    });

    it('should have skip link pointing to main content', () => {
      render(<AppShell>Content</AppShell>);
      const skipLink = screen.getByRole('link', { name: 'Zum Inhalt springen' });
      expect(skipLink).toHaveAttribute('href', '#sv-main-content');
    });
  });

  describe('sidebar toggle', () => {
    it('should start with sidebar expanded', () => {
      render(<AppShell>Content</AppShell>);
      expect(screen.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'true');
    });

    it('should collapse sidebar when toggle is clicked', async () => {
      const user = userEvent.setup();
      render(<AppShell>Content</AppShell>);
      await user.click(screen.getByTestId('sidebar-toggle'));
      expect(screen.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'false');
    });

    it('should expand sidebar again when toggle is clicked twice', async () => {
      const user = userEvent.setup();
      render(<AppShell>Content</AppShell>);
      await user.click(screen.getByTestId('sidebar-toggle'));
      await user.click(screen.getByTestId('sidebar-toggle'));
      expect(screen.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'true');
    });
  });

  describe('navigation', () => {
    it('should call onNavigate when a sidebar nav item is clicked', async () => {
      const user = userEvent.setup();
      const onNavigate = vi.fn();
      render(<AppShell onNavigate={onNavigate}>Content</AppShell>);
      await user.click(screen.getByRole('button', { name: /Jobs/ }));
      expect(onNavigate).toHaveBeenCalledWith('jobs');
    });

    it('should pass activePage to the sidebar', () => {
      render(<AppShell activePage="settings">Content</AppShell>);
      const settingsBtn = screen.getByRole('button', { name: /Einstellungen/ });
      expect(settingsBtn).toHaveAttribute('aria-current', 'page');
    });

    it('should default activePage to dashboard', () => {
      render(<AppShell>Content</AppShell>);
      const dashboardBtn = screen.getByRole('button', { name: /Dashboard/ });
      expect(dashboardBtn).toHaveAttribute('aria-current', 'page');
    });
  });

  // APP-21: update events were only heard while the Update page was open,
  // and `update:backup-failed` had no listener at all.
  describe('app-level update notifications (APP-21)', () => {
    type Cb<T> = (info: T) => void;
    let onAvailable: Cb<{ version: string }> | null;
    let onBackupFailed: Cb<{ version?: string; message?: string }> | null;
    const unsubAvailable = vi.fn();
    const unsubBackup = vi.fn();

    beforeEach(() => {
      onAvailable = null;
      onBackupFailed = null;
      vi.stubGlobal('syncvault', {
        update: {
          onAvailable: (cb: Cb<{ version: string }>) => {
            onAvailable = cb;
            return unsubAvailable;
          },
          onBackupFailed: (cb: Cb<{ version?: string; message?: string }>) => {
            onBackupFailed = cb;
            return unsubBackup;
          },
        },
      });
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('badges the Update nav item when an update is available, on any page', () => {
      render(<AppShell activePage="dashboard">Content</AppShell>);
      expect(screen.queryByTestId('nav-update-badge')).toBeNull();
      act(() => onAvailable?.({ version: '0.11.0' }));
      const badge = screen.getByTestId('nav-update-badge');
      expect(badge).toBeInTheDocument();
      // Not colour-only: the nav item's name says it.
      expect(screen.getByTestId('nav-update')).toHaveAccessibleName(/0\.11\.0/);
    });

    it('announces a failed pre-update config backup and lets the user dismiss it', async () => {
      const user = userEvent.setup();
      render(<AppShell>Content</AppShell>);
      act(() => onBackupFailed?.({ version: '0.11.0', message: 'disk full' }));
      const alert = screen.getByTestId('update-backup-failed');
      expect(alert).toHaveTextContent('disk full');
      await user.click(within(alert).getByRole('button'));
      expect(screen.queryByTestId('update-backup-failed')).toBeNull();
    });

    it('unsubscribes only its own listeners on unmount', () => {
      const { unmount } = render(<AppShell>Content</AppShell>);
      unmount();
      expect(unsubAvailable).toHaveBeenCalled();
      expect(unsubBackup).toHaveBeenCalled();
    });
  });
});
