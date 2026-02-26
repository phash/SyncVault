import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Input } from './Input.js';

describe('Input', () => {
  describe('label association', () => {
    it('should associate label with input via htmlFor/id', () => {
      render(<Input label="Username" />);
      const input = screen.getByLabelText('Username');
      expect(input).toBeInTheDocument();
      expect(input.tagName).toBe('INPUT');
    });

    it('should use external id when provided', () => {
      render(<Input label="Email" id="email-field" />);
      const input = screen.getByLabelText('Email');
      expect(input).toHaveAttribute('id', 'email-field');
    });
  });

  describe('error display', () => {
    it('should display error message', () => {
      render(<Input label="Name" error="Name is required" />);
      expect(screen.getByText('Name is required')).toBeInTheDocument();
    });

    it('should set aria-invalid when error is present', () => {
      render(<Input label="Name" error="Required" />);
      const input = screen.getByLabelText('Name');
      expect(input).toHaveAttribute('aria-invalid', 'true');
    });

    it('should not have aria-invalid when no error', () => {
      render(<Input label="Name" />);
      const input = screen.getByLabelText('Name');
      expect(input).not.toHaveAttribute('aria-invalid');
    });

    it('should have error message with role="alert"', () => {
      render(<Input label="Name" error="Invalid" />);
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('Invalid');
    });

    it('should link input to error via aria-describedby', () => {
      render(<Input label="Name" error="Too short" />);
      const input = screen.getByLabelText('Name');
      const describedBy = input.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      const ids = describedBy!.split(' ');
      // First ID should be the error element
      const errorEl = document.getElementById(ids[0]!);
      expect(errorEl).toHaveTextContent('Too short');
    });
  });

  describe('hint text', () => {
    it('should display hint text', () => {
      render(<Input label="Password" hint="Must be at least 8 characters" />);
      expect(screen.getByText('Must be at least 8 characters')).toBeInTheDocument();
    });

    it('should link input to hint via aria-describedby', () => {
      render(<Input label="Password" hint="Min 8 chars" />);
      const input = screen.getByLabelText('Password');
      const describedBy = input.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      const hintEl = document.getElementById(describedBy!);
      expect(hintEl).toHaveTextContent('Min 8 chars');
    });

    it('should include both error and hint in aria-describedby', () => {
      render(<Input label="Password" hint="Min 8 chars" error="Too short" />);
      const input = screen.getByLabelText('Password');
      const describedBy = input.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      const ids = describedBy!.split(' ');
      expect(ids).toHaveLength(2);
    });
  });

  describe('user interaction', () => {
    it('should accept user input', async () => {
      const user = userEvent.setup();
      render(<Input label="Search" />);
      const input = screen.getByLabelText('Search');
      await user.type(input, 'hello');
      expect(input).toHaveValue('hello');
    });

    it('should call onChange when typing', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<Input label="Field" onChange={onChange} />);
      await user.type(screen.getByLabelText('Field'), 'a');
      expect(onChange).toHaveBeenCalled();
    });
  });

  describe('pass-through props', () => {
    it('should forward placeholder', () => {
      render(<Input label="Search" placeholder="Type to search..." />);
      expect(screen.getByPlaceholderText('Type to search...')).toBeInTheDocument();
    });

    it('should forward disabled', () => {
      render(<Input label="Disabled" disabled />);
      expect(screen.getByLabelText('Disabled')).toBeDisabled();
    });

    it('should forward type attribute', () => {
      render(<Input label="Password" type="password" />);
      const input = screen.getByLabelText('Password');
      expect(input).toHaveAttribute('type', 'password');
    });
  });
});
