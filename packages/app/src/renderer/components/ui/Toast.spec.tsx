import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Toast } from './Toast.js';

describe('Toast', () => {
  describe('rendering', () => {
    it('should render the message', () => {
      render(<Toast message="File saved" type="success" onClose={vi.fn()} />);
      expect(screen.getByText('File saved')).toBeInTheDocument();
    });

    it('should render success type with alert role', () => {
      render(<Toast message="Done" type="success" onClose={vi.fn()} />);
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });

    it('should render error type', () => {
      render(<Toast message="Failed" type="error" onClose={vi.fn()} />);
      expect(screen.getByText('Failed')).toBeInTheDocument();
    });

    it('should render warning type', () => {
      render(<Toast message="Careful" type="warning" onClose={vi.fn()} />);
      expect(screen.getByText('Careful')).toBeInTheDocument();
    });

    it('should render info type', () => {
      render(<Toast message="Note" type="info" onClose={vi.fn()} />);
      expect(screen.getByText('Note')).toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should have role="alert"', () => {
      render(<Toast message="Alert" type="error" onClose={vi.fn()} />);
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });

    it('should have aria-live="assertive"', () => {
      render(<Toast message="Alert" type="error" onClose={vi.fn()} />);
      expect(screen.getByRole('alert')).toHaveAttribute('aria-live', 'assertive');
    });

    it('should have a close button with aria-label', () => {
      render(<Toast message="Alert" type="error" onClose={vi.fn()} />);
      expect(screen.getByRole('button', { name: 'Close notification' })).toBeInTheDocument();
    });

    it('should display icon with aria-hidden="true"', () => {
      const { container } = render(<Toast message="Done" type="success" onClose={vi.fn()} />);
      const icon = container.querySelector('[aria-hidden="true"]');
      expect(icon).toBeInTheDocument();
    });
  });

  describe('close handler', () => {
    it('should call onClose when close button is clicked', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(<Toast message="Dismissible" type="info" onClose={onClose} />);
      await user.click(screen.getByRole('button', { name: 'Close notification' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
  // Review 2026-11-12 #43: the Dashboard / Jobs start-error toast is sticky
  // and floats over the page once it scrolls. Its status tint is 8–10 %
  // opaque, so card titles showed through behind the message: the tint is
  // laid over an opaque elevated surface.
  describe('background', () => {
    it.each(['success', 'error', 'warning', 'info'] as const)(
      'lays the %s tint over an opaque surface',
      (type) => {
        render(<Toast message="m" type={type} onClose={vi.fn()} />);
        const style = screen.getByRole('alert').style;
        expect(style.backgroundColor).toBe('var(--sv-surface-card)');
        expect(style.backgroundImage).toContain(`var(--sv-status-${type}-bg)`);
      },
    );
  });
});
