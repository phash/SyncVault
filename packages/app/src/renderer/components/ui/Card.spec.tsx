import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Card } from './Card.js';

describe('Card', () => {
  describe('rendering', () => {
    it('should render children', () => {
      render(
        <Card>
          <p>Card content</p>
        </Card>,
      );
      expect(screen.getByText('Card content')).toBeInTheDocument();
    });

    it('should apply className when provided', () => {
      const { container } = render(<Card className="custom-card">Content</Card>);
      expect(container.firstElementChild).toHaveClass('custom-card');
    });

    it('should use gradient card background style', () => {
      const { container } = render(<Card>Styled card</Card>);
      const card = container.firstElementChild as HTMLElement;
      expect(card.style.background).toBeTruthy();
    });
  });

  describe('hoverable', () => {
    it('should set data-hoverable attribute when hoverable', () => {
      const { container } = render(<Card hoverable>Hover me</Card>);
      expect(container.firstElementChild).toHaveAttribute('data-hoverable', 'true');
    });

    it('should not set data-hoverable when not hoverable', () => {
      const { container } = render(<Card>Static card</Card>);
      expect(container.firstElementChild).not.toHaveAttribute('data-hoverable');
    });
  });

  describe('content', () => {
    it('should render complex children', () => {
      render(
        <Card>
          <h3>Title</h3>
          <p>Description</p>
        </Card>,
      );
      expect(screen.getByText('Title')).toBeInTheDocument();
      expect(screen.getByText('Description')).toBeInTheDocument();
    });
  });
});
