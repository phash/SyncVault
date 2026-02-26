import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { ErrorState } from './ErrorState.js';

describe('ErrorState', () => {
  describe('rendering', () => {
    it('should render the error message', () => {
      render(<ErrorState message="Something went wrong" />);
      expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    });

    it('should render the warning icon', () => {
      const { container } = render(<ErrorState message="Error" />);
      const icon = container.querySelector('[aria-hidden="true"]');
      expect(icon).toBeInTheDocument();
      expect(icon?.textContent).toBe('\u26A0');
    });

    it('should render retry button when onRetry is provided', () => {
      render(<ErrorState message="Error" onRetry={vi.fn()} />);
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    it('should render custom retry label', () => {
      render(<ErrorState message="Error" onRetry={vi.fn()} retryLabel="Try again" />);
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    });

    it('should not render retry button when onRetry is not provided', () => {
      render(<ErrorState message="Error" />);
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should have role="alert"', () => {
      render(<ErrorState message="Error" />);
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });

    it('should have data-testid="error-state"', () => {
      render(<ErrorState message="Error" />);
      expect(screen.getByTestId('error-state')).toBeInTheDocument();
    });

    it('should mark icon as aria-hidden', () => {
      const { container } = render(<ErrorState message="Error" />);
      const icon = container.querySelector('[aria-hidden="true"]');
      expect(icon).toHaveAttribute('aria-hidden', 'true');
    });
  });

  describe('interaction', () => {
    it('should call onRetry when retry button is clicked', async () => {
      const user = userEvent.setup();
      const onRetry = vi.fn();
      render(<ErrorState message="Error" onRetry={onRetry} />);
      await user.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it('should activate retry button on Enter key', async () => {
      const user = userEvent.setup();
      const onRetry = vi.fn();
      render(<ErrorState message="Error" onRetry={onRetry} />);
      screen.getByRole('button', { name: 'Retry' }).focus();
      await user.keyboard('{Enter}');
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it('should activate retry button on Space key', async () => {
      const user = userEvent.setup();
      const onRetry = vi.fn();
      render(<ErrorState message="Error" onRetry={onRetry} />);
      screen.getByRole('button', { name: 'Retry' }).focus();
      await user.keyboard(' ');
      expect(onRetry).toHaveBeenCalledTimes(1);
    });

    it('should not crash when clicked multiple times in succession', async () => {
      const user = userEvent.setup();
      const onRetry = vi.fn();
      render(<ErrorState message="Error" onRetry={onRetry} />);
      const button = screen.getByRole('button', { name: 'Retry' });
      await user.click(button);
      await user.click(button);
      await user.click(button);
      expect(onRetry).toHaveBeenCalledTimes(3);
    });
  });
});
