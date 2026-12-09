import { describe, it, expect, vi } from 'vitest';
import { useEffect, useRef, type JSX } from 'react';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Modal } from './Modal.js';

describe('Modal', () => {
  describe('rendering', () => {
    it('should render children when open', () => {
      render(
        <Modal open onClose={vi.fn()} title="Test Modal">
          <p>Modal content</p>
        </Modal>,
      );
      expect(screen.getByText('Modal content')).toBeInTheDocument();
    });

    it('should not render when closed', () => {
      render(
        <Modal open={false} onClose={vi.fn()} title="Test Modal">
          <p>Modal content</p>
        </Modal>,
      );
      expect(screen.queryByText('Modal content')).not.toBeInTheDocument();
    });

    it('should render the title', () => {
      render(
        <Modal open onClose={vi.fn()} title="My Dialog">
          <p>Content</p>
        </Modal>,
      );
      expect(screen.getByText('My Dialog')).toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should have role="dialog"', () => {
      render(
        <Modal open onClose={vi.fn()} title="Dialog">
          <p>Content</p>
        </Modal>,
      );
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('should have aria-modal="true"', () => {
      render(
        <Modal open onClose={vi.fn()} title="Dialog">
          <p>Content</p>
        </Modal>,
      );
      expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
    });

    it('should have aria-labelledby pointing to the title', () => {
      render(
        <Modal open onClose={vi.fn()} title="Dialog Title">
          <p>Content</p>
        </Modal>,
      );
      const dialog = screen.getByRole('dialog');
      const labelledBy = dialog.getAttribute('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      const titleEl = document.getElementById(labelledBy!);
      expect(titleEl).toHaveTextContent('Dialog Title');
    });

    it('should have a close button with aria-label', () => {
      render(
        <Modal open onClose={vi.fn()} title="Dialog">
          <p>Content</p>
        </Modal>,
      );
      // APP-29: translated, not a hard-coded English "Close".
      expect(screen.getByRole('button', { name: 'Schließen' })).toBeInTheDocument();
    });
  });

  describe('close behavior', () => {
    it('should call onClose when close button is clicked', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(
        <Modal open onClose={onClose} title="Dialog">
          <p>Content</p>
        </Modal>,
      );
      await user.click(screen.getByRole('button', { name: 'Schließen' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('should call onClose when Escape key is pressed', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(
        <Modal open onClose={onClose} title="Dialog">
          <p>Content</p>
        </Modal>,
      );
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('should call onClose when clicking overlay', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(
        <Modal open onClose={onClose} title="Dialog">
          <p>Content</p>
        </Modal>,
      );
      await user.click(screen.getByTestId('modal-overlay'));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('dismissOnOverlay={false}: an overlay click keeps it open, Escape still closes', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(
        <Modal open onClose={onClose} title="Dialog" dismissOnOverlay={false}>
          <p>Content</p>
        </Modal>,
      );
      await user.click(screen.getByTestId('modal-overlay'));
      expect(onClose).not.toHaveBeenCalled();
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('should not call onClose when clicking inside dialog', async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(
        <Modal open onClose={onClose} title="Dialog">
          <p>Content</p>
        </Modal>,
      );
      await user.click(screen.getByText('Content'));
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe('focus management', () => {
    it('should focus first focusable element when opened', async () => {
      render(
        <Modal open onClose={vi.fn()} title="Dialog">
          <p>Content</p>
        </Modal>,
      );
      // Wait for requestAnimationFrame focus
      await vi.waitFor(() => {
        const closeBtn = screen.getByRole('button', { name: 'Schließen' });
        expect(closeBtn).toHaveFocus();
      });
    });

    // Review C6: a child that focuses its own field on mount (the share
    // form's user name) lost it to the frame-delayed "first focusable" — the
    // close button — and typed text went nowhere.
    it('keeps focus that a child already moved inside the dialog', async () => {
      const user = userEvent.setup();
      function Field(): JSX.Element {
        const ref = useRef<HTMLInputElement>(null);
        useEffect(() => ref.current?.focus(), []);
        return <input ref={ref} aria-label="Benutzer" />;
      }
      render(
        <Modal open onClose={vi.fn()} title="Dialog">
          <button type="button">Vorher</button>
          <Field />
        </Modal>,
      );
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      const field = screen.getByLabelText('Benutzer');
      expect(field).toHaveFocus();
      await user.keyboard('admin');
      expect(field).toHaveValue('admin');
    });

    it('should trap focus within the modal', async () => {
      const user = userEvent.setup();
      render(
        <Modal open onClose={vi.fn()} title="Dialog">
          <button type="button">First</button>
          <button type="button">Second</button>
        </Modal>,
      );
      // Wait for initial focus on close button
      await vi.waitFor(() => {
        expect(document.activeElement?.tagName).toBe('BUTTON');
      });
      // Tab through: Close -> First -> Second -> wraps to Close
      await user.tab(); // First
      await user.tab(); // Second
      await user.tab(); // Should wrap to Close
      const closeBtn = screen.getByRole('button', { name: 'Schließen' });
      expect(closeBtn).toHaveFocus();
    });
  });
});
