import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { Select } from './Select.js';

const options = [
  { value: 'opt1', label: 'Option 1' },
  { value: 'opt2', label: 'Option 2' },
  { value: 'opt3', label: 'Option 3' },
];

describe('Select', () => {
  describe('rendering', () => {
    it('should render a select element with label', () => {
      render(<Select label="Choose option" options={options} />);
      expect(screen.getByRole('combobox')).toBeInTheDocument();
      expect(screen.getByLabelText('Choose option')).toBeInTheDocument();
    });

    it('should render all options', () => {
      render(<Select label="Choose" options={options} />);
      expect(screen.getByRole('option', { name: 'Option 1' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Option 2' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Option 3' })).toBeInTheDocument();
    });

    it('should render with external id', () => {
      render(<Select label="Pick" options={options} id="my-select" />);
      expect(screen.getByRole('combobox')).toHaveAttribute('id', 'my-select');
    });

    it('should render hint text when provided', () => {
      render(<Select label="Pick" options={options} hint="Choose from the list" />);
      expect(screen.getByText('Choose from the list')).toBeInTheDocument();
    });

    it('should not render hint element when hint is not provided', () => {
      render(<Select label="Pick" options={options} />);
      expect(screen.queryByText('Choose from the list')).not.toBeInTheDocument();
    });
  });

  describe('error state', () => {
    it('should display error when error prop is provided', () => {
      render(<Select label="Pick" options={options} error="Selection required" />);
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByText('Selection required')).toBeInTheDocument();
    });

    it('should set aria-invalid when error is present', () => {
      render(<Select label="Pick" options={options} error="Required" />);
      expect(screen.getByRole('combobox')).toHaveAttribute('aria-invalid', 'true');
    });

    it('should not set aria-invalid when no error', () => {
      render(<Select label="Pick" options={options} />);
      expect(screen.getByRole('combobox')).not.toHaveAttribute('aria-invalid');
    });

    it('should not render error element when no error', () => {
      render(<Select label="Pick" options={options} />);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should link select to error via aria-describedby', () => {
      render(<Select label="Pick" options={options} error="Required" id="sel" />);
      const describedBy = screen.getByRole('combobox').getAttribute('aria-describedby') ?? '';
      expect(describedBy).toContain('sel-error');
    });

    it('should link select to hint via aria-describedby', () => {
      render(<Select label="Pick" options={options} hint="Some hint" id="sel2" />);
      const describedBy = screen.getByRole('combobox').getAttribute('aria-describedby') ?? '';
      expect(describedBy).toContain('sel2-hint');
    });

    it('should include both error and hint in aria-describedby when both are present', () => {
      render(<Select label="Pick" options={options} error="Err" hint="Hint" id="sel3" />);
      const describedBy = screen.getByRole('combobox').getAttribute('aria-describedby') ?? '';
      expect(describedBy).toContain('sel3-error');
      expect(describedBy).toContain('sel3-hint');
    });
  });

  describe('interaction', () => {
    it('should call onChange when selection changes', async () => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<Select label="Pick" options={options} onChange={onChange} />);
      await user.selectOptions(screen.getByRole('combobox'), 'opt2');
      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('should be disabled when disabled prop is true', () => {
      render(<Select label="Pick" options={options} disabled />);
      expect(screen.getByRole('combobox')).toBeDisabled();
    });

    it('should reflect the selected value', () => {
      render(<Select label="Pick" options={options} value="opt3" onChange={vi.fn()} />);
      expect(screen.getByRole('combobox')).toHaveValue('opt3');
    });
  });
});
