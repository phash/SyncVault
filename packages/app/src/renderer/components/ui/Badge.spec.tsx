import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Badge } from './Badge.js';

describe('Badge', () => {
  describe('rendering variants', () => {
    it('should render success variant with text', () => {
      render(<Badge variant="success">Completed</Badge>);
      expect(screen.getByText('Completed')).toBeInTheDocument();
    });

    it('should render error variant with text', () => {
      render(<Badge variant="error">Failed</Badge>);
      expect(screen.getByText('Failed')).toBeInTheDocument();
    });

    it('should render warning variant with text', () => {
      render(<Badge variant="warning">Attention</Badge>);
      expect(screen.getByText('Attention')).toBeInTheDocument();
    });

    it('should render info variant with text', () => {
      render(<Badge variant="info">Notice</Badge>);
      expect(screen.getByText('Notice')).toBeInTheDocument();
    });

    it('should render neutral variant with text', () => {
      render(<Badge variant="neutral">Idle</Badge>);
      expect(screen.getByText('Idle')).toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should have role="status"', () => {
      render(<Badge variant="success">Done</Badge>);
      const badges = screen.getAllByRole('status');
      expect(badges.length).toBeGreaterThanOrEqual(1);
    });

    it('should have an aria-label matching the variant', () => {
      render(<Badge variant="error">Error occurred</Badge>);
      const badge = screen.getByLabelText('Error');
      expect(badge).toBeInTheDocument();
    });

    it('should have icon with aria-hidden="true"', () => {
      const { container } = render(<Badge variant="success">Pass</Badge>);
      const icon = container.querySelector('[aria-hidden="true"]');
      expect(icon).toBeInTheDocument();
    });

    it('should always display text alongside icon (not color alone)', () => {
      render(<Badge variant="warning">Check required</Badge>);
      expect(screen.getByText('Check required')).toBeVisible();
    });
  });
});
