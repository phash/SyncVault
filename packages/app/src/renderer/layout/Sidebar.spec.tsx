import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Sidebar } from './Sidebar.js';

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

    it('should show "Dienst läuft" label when expanded', () => {
      render(<Sidebar collapsed={false} onToggle={vi.fn()} />);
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
  });
});
