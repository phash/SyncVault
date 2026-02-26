import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Checkbox } from './Checkbox.js';

describe('Checkbox', () => {
  describe('rendering', () => {
    it('should render a checkbox with label', () => {
      render(<Checkbox label="Accept terms" />);
      expect(screen.getByRole('checkbox')).toBeInTheDocument();
      expect(screen.getByLabelText('Accept terms')).toBeInTheDocument();
    });

    it('should render with external id', () => {
      render(<Checkbox label="My option" id="my-cb" />);
      expect(screen.getByRole('checkbox')).toHaveAttribute('id', 'my-cb');
    });

    it('should generate an id when none is provided', () => {
      render(<Checkbox label="Auto ID" />);
      const cb = screen.getByRole('checkbox');
      expect(cb.id).toBeTruthy();
    });

    it('should associate label with checkbox via htmlFor', () => {
      render(<Checkbox label="Remember me" />);
      const cb = screen.getByRole('checkbox');
      const label = screen.getByText('Remember me');
      expect(label.closest('label')).toHaveAttribute('for', cb.id);
    });
  });

  describe('error state', () => {
    it('should display error message when error prop is provided', () => {
      render(<Checkbox label="Accept" error="This field is required" />);
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByText('This field is required')).toBeInTheDocument();
    });

    it('should set aria-invalid when error is present', () => {
      render(<Checkbox label="Accept" error="Required" />);
      expect(screen.getByRole('checkbox')).toHaveAttribute('aria-invalid', 'true');
    });

    it('should not set aria-invalid when no error', () => {
      render(<Checkbox label="Accept" />);
      expect(screen.getByRole('checkbox')).not.toHaveAttribute('aria-invalid');
    });

    it('should set aria-describedby linking to error element', () => {
      render(<Checkbox label="Accept" error="Required" id="my-cb" />);
      expect(screen.getByRole('checkbox')).toHaveAttribute('aria-describedby', 'my-cb-error');
    });

    it('should not render error element when no error prop', () => {
      render(<Checkbox label="Accept" />);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('interaction', () => {
    it('should be checked when checked prop is true', () => {
      render(<Checkbox label="Accept" checked onChange={vi.fn()} />);
      expect(screen.getByRole('checkbox')).toBeChecked();
    });

    it('should be unchecked when checked prop is false', () => {
      render(<Checkbox label="Accept" checked={false} onChange={vi.fn()} />);
      expect(screen.getByRole('checkbox')).not.toBeChecked();
    });

    it('should call onChange when clicked', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<Checkbox label="Accept" onChange={onChange} />);
      await user.click(screen.getByRole('checkbox'));
      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('should be disabled when disabled prop is true', () => {
      render(<Checkbox label="Accept" disabled />);
      expect(screen.getByRole('checkbox')).toBeDisabled();
    });

    it('should not call onChange when disabled and clicked', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<Checkbox label="Accept" disabled onChange={onChange} />);
      await user.click(screen.getByRole('checkbox'));
      expect(onChange).not.toHaveBeenCalled();
    });
  });
});
