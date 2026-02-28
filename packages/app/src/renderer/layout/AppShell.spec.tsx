import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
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
});
