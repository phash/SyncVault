import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { EmptyState } from './EmptyState.js';

// Mock react-i18next — EmptyState imports useTranslation internally
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', changeLanguage: vi.fn() },
  }),
}));

describe('EmptyState', () => {
  describe('rendering', () => {
    it('should render the title', () => {
      render(<EmptyState title="No items" />);
      expect(screen.getByText('No items')).toBeInTheDocument();
    });

    it('should render the default icon', () => {
      const { container } = render(<EmptyState title="Empty" />);
      const icon = container.querySelector('[aria-hidden="true"]');
      expect(icon).toBeInTheDocument();
    });

    it('should render a custom icon', () => {
      const star = String.fromCharCode(0x2605);
      const { container } = render(<EmptyState title="Empty" icon={star} />);
      const icon = container.querySelector('[aria-hidden="true"]');
      expect(icon).toBeInTheDocument();
      expect(icon?.textContent?.trim()).toContain(star);
    });

    it('should render description when provided', () => {
      render(<EmptyState title="Empty" description="Nothing to show here." />);
      expect(screen.getByText('Nothing to show here.')).toBeInTheDocument();
    });

    it('should not render description when not provided', () => {
      const { container } = render(<EmptyState title="Empty" />);
      const paragraphs = container.querySelectorAll('p');
      expect(paragraphs).toHaveLength(0);
    });

    it('should render action button when actionLabel and onAction are provided', () => {
      const onAction = vi.fn();
      render(<EmptyState title="Empty" actionLabel="Create" onAction={onAction} />);
      expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument();
    });

    it('should not render action button when actionLabel is missing', () => {
      render(<EmptyState title="Empty" onAction={vi.fn()} />);
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('should not render action button when onAction is missing', () => {
      render(<EmptyState title="Empty" actionLabel="Create" />);
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should have role="status"', () => {
      render(<EmptyState title="Empty" />);
      expect(screen.getByRole('status')).toBeInTheDocument();
    });

    it('should have data-testid="empty-state"', () => {
      render(<EmptyState title="Empty" />);
      expect(screen.getByTestId('empty-state')).toBeInTheDocument();
    });

    it('should mark icon as aria-hidden', () => {
      const { container } = render(<EmptyState title="Empty" icon="\u2605" />);
      const icon = container.querySelector('[aria-hidden="true"]');
      expect(icon).toBeInTheDocument();
      expect(icon).toHaveAttribute('aria-hidden', 'true');
    });
  });

  describe('interaction', () => {
    it('should call onAction when action button is clicked', async () => {
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<EmptyState title="Empty" actionLabel="Create" onAction={onAction} />);
      await user.click(screen.getByRole('button', { name: 'Create' }));
      expect(onAction).toHaveBeenCalledTimes(1);
    });

    it('should activate action button on Enter key', async () => {
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<EmptyState title="Empty" actionLabel="Create" onAction={onAction} />);
      screen.getByRole('button', { name: 'Create' }).focus();
      await user.keyboard('{Enter}');
      expect(onAction).toHaveBeenCalledTimes(1);
    });

    it('should activate action button on Space key', async () => {
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<EmptyState title="Empty" actionLabel="Create" onAction={onAction} />);
      screen.getByRole('button', { name: 'Create' }).focus();
      await user.keyboard(' ');
      expect(onAction).toHaveBeenCalledTimes(1);
    });
  });
});
