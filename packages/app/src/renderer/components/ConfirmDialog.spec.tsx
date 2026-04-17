// ---------------------------------------------------------------------------
// SyncVault — ConfirmDialog tests (K4 audit v0.4.2)
// ---------------------------------------------------------------------------
// The K4 fix changed the initial-focus behaviour: destructive
// (variant='danger') prompts focus Cancel, not Confirm. These tests lock in
// that choice so a future "simplification" that moves focus back to Confirm
// by default is caught in CI.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog } from './ConfirmDialog.js';

function noop(): void {
  /* noop */
}

describe('ConfirmDialog', () => {
  it('renders title, message, and both buttons', () => {
    render(
      <ConfirmDialog
        title="Really delete?"
        message="This cannot be undone."
        confirmLabel="Delete"
        cancelLabel="Cancel"
        variant="danger"
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    expect(screen.getByText('Really delete?')).toBeInTheDocument();
    expect(screen.getByText('This cannot be undone.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  // K4 (audit v0.4.2): destructive prompts focus Cancel on mount
  it('focuses Cancel by default for variant="danger"', () => {
    render(
      <ConfirmDialog
        title="Delete"
        message="Really?"
        confirmLabel="Delete"
        cancelLabel="Cancel"
        variant="danger"
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(document.activeElement).toBe(cancel);
  });

  it('focuses Confirm by default for variant="default"', () => {
    render(
      <ConfirmDialog
        title="Info"
        message="Continue?"
        confirmLabel="OK"
        cancelLabel="Cancel"
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    const confirm = screen.getByRole('button', { name: 'OK' });
    expect(document.activeElement).toBe(confirm);
  });

  it('focuses Confirm even for danger prompts if cancel button is absent', () => {
    // Single-button danger alert (no cancel path) — focusing "Confirm" is
    // the only option. This guards against the K4 fix assuming a cancelRef
    // always exists.
    render(
      <ConfirmDialog
        title="Fatal error"
        message="Click to dismiss."
        confirmLabel="Dismiss"
        variant="danger"
        onConfirm={noop}
        onCancel={noop}
      />,
    );
    const confirm = screen.getByRole('button', { name: 'Dismiss' });
    expect(document.activeElement).toBe(confirm);
  });

  it('calls onConfirm when the confirm button is clicked', async () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        title="t"
        message="m"
        confirmLabel="OK"
        cancelLabel="Cancel"
        onConfirm={onConfirm}
        onCancel={noop}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('calls onCancel on Escape key', () => {
    const onCancel = vi.fn();
    render(
      <ConfirmDialog
        title="t"
        message="m"
        confirmLabel="OK"
        cancelLabel="Cancel"
        onConfirm={noop}
        onCancel={onCancel}
      />,
    );
    const evt = new KeyboardEvent('keydown', { key: 'Escape' });
    document.dispatchEvent(evt);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
