// ---------------------------------------------------------------------------
// SyncVault — PipelineToolbar tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { PipelineToolbar } from './PipelineToolbar.js';
import type { PipelineToolbarProps } from './PipelineToolbar.js';

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProps(overrides: Partial<PipelineToolbarProps> = {}): PipelineToolbarProps {
  return {
    name: 'My Job',
    onNameChange: vi.fn(),
    onSave: vi.fn(),
    onCancel: vi.fn(),
    isDirty: true, // show Save + "Cancel" label by default in tests
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PipelineToolbar', () => {
  it('renders a toolbar landmark', () => {
    render(<PipelineToolbar {...makeProps()} />, { wrapper: Wrapper });
    expect(screen.getByRole('toolbar')).toBeInTheDocument();
  });

  it('shows the job name in the input', () => {
    render(<PipelineToolbar {...makeProps({ name: 'Backup Job' })} />, { wrapper: Wrapper });
    const input = screen.getByRole('textbox');
    expect((input as HTMLInputElement).value).toBe('Backup Job');
  });

  it('calls onNameChange when the name input changes', () => {
    const onNameChange = vi.fn();
    render(<PipelineToolbar {...makeProps({ onNameChange })} />, { wrapper: Wrapper });
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'New Name' } });
    expect(onNameChange).toHaveBeenCalledWith('New Name');
  });

  it('calls onCancel when cancel button is clicked', () => {
    const onCancel = vi.fn();
    render(<PipelineToolbar {...makeProps({ onCancel })} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByRole('button', { name: /Abbrechen/i }));
    expect(onCancel).toHaveBeenCalled();
  });

  it('calls onSave when save button is clicked', () => {
    const onSave = vi.fn();
    render(<PipelineToolbar {...makeProps({ onSave })} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
    expect(onSave).toHaveBeenCalled();
  });

  it('shows Run button when isEditing=true and onRun is provided', () => {
    const onRun = vi.fn();
    render(<PipelineToolbar {...makeProps({ isEditing: true, onRun })} />, { wrapper: Wrapper });
    expect(screen.getByRole('button', { name: /Ausführen/i })).toBeInTheDocument();
  });

  it('does not show Run button when isEditing=false', () => {
    render(<PipelineToolbar {...makeProps({ isEditing: false, onRun: vi.fn() })} />, {
      wrapper: Wrapper,
    });
    expect(screen.queryByRole('button', { name: /Ausführen/i })).not.toBeInTheDocument();
  });

  it('calls onRun when Run button is clicked', () => {
    const onRun = vi.fn();
    render(<PipelineToolbar {...makeProps({ isEditing: true, onRun, isDirty: false })} />, {
      wrapper: Wrapper,
    });
    fireEvent.click(screen.getByRole('button', { name: /Ausführen/i }));
    expect(onRun).toHaveBeenCalled();
  });

  it('disables Run button when hasErrors=true', () => {
    const onRun = vi.fn();
    render(<PipelineToolbar {...makeProps({ isEditing: true, onRun, hasErrors: true })} />, {
      wrapper: Wrapper,
    });
    const runBtn = screen.getByRole('button', { name: /Ausführen/i });
    expect(runBtn).toBeDisabled();
  });

  it('disables Save button when isSaving=true', () => {
    render(<PipelineToolbar {...makeProps({ isSaving: true })} />, { wrapper: Wrapper });
    const saveBtn = screen.getByRole('button', { name: /Speichern/i });
    expect(saveBtn).toBeDisabled();
  });

  it('shows spinner when isSaving=true', () => {
    render(<PipelineToolbar {...makeProps({ isSaving: true })} />, { wrapper: Wrapper });
    expect(document.querySelector('.sv-spinner')).toBeInTheDocument();
  });

  it('save button remains enabled when hasErrors=true (validation shown on click)', () => {
    render(<PipelineToolbar {...makeProps({ hasErrors: true })} />, { wrapper: Wrapper });
    const saveBtn = screen.getByRole('button', { name: /Speichern/i });
    expect(saveBtn).not.toBeDisabled();
  });

  it('shows saveError message near save button', () => {
    render(<PipelineToolbar {...makeProps({ saveError: 'pipeline.errorNoName' })} />, {
      wrapper: Wrapper,
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/Job-Namen/i);
  });

  it('shows nameError styling and message when nameError=true', () => {
    render(<PipelineToolbar {...makeProps({ nameError: true })} />, { wrapper: Wrapper });
    const input = screen.getByRole('textbox');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(/Job-Namen/i);
  });

  it('does not show name error when nameError=false', () => {
    render(<PipelineToolbar {...makeProps({ nameError: false })} />, { wrapper: Wrapper });
    const input = screen.getByRole('textbox');
    expect(input).toHaveAttribute('aria-invalid', 'false');
  });

  it('shows Close label when isDirty=false', () => {
    render(<PipelineToolbar {...makeProps({ isDirty: false })} />, { wrapper: Wrapper });
    expect(screen.getByRole('button', { name: /Schlie/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Speichern/i })).not.toBeInTheDocument();
  });
});

// Review 2026-11-12 #40: Run starts the STORED version. With unsaved changes
// on screen it would run something other than what the user sees.
describe('PipelineToolbar — Run with unsaved changes (#40)', () => {
  it('disables Run and says why while there are unsaved changes', () => {
    const onRun = vi.fn();
    render(<PipelineToolbar {...makeProps({ isEditing: true, onRun, isDirty: true })} />, {
      wrapper: Wrapper,
    });
    const run = screen.getByRole('button', { name: /Ausführen/i });
    expect(run).toBeDisabled();
    const hint = screen.getByTestId('pipeline-run-hint');
    expect(hint).toHaveTextContent(/Erst speichern/i);
    expect(run.getAttribute('aria-describedby')).toBe(hint.id);
    fireEvent.click(run);
    expect(onRun).not.toHaveBeenCalled();
  });

  it('enables Run and shows no hint when everything is saved', () => {
    render(
      <PipelineToolbar {...makeProps({ isEditing: true, onRun: vi.fn(), isDirty: false })} />,
      { wrapper: Wrapper },
    );
    expect(screen.getByRole('button', { name: /Ausführen/i })).toBeEnabled();
    expect(screen.queryByTestId('pipeline-run-hint')).not.toBeInTheDocument();
  });
});
