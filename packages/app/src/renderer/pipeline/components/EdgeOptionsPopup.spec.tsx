// ---------------------------------------------------------------------------
// SyncVault — EdgeOptionsPopup (review 2026-11-12 (2) #171)
// ---------------------------------------------------------------------------
// The edge popup had no focus move, no Escape and no trap; the current
// condition was not shown at all and the current trigger only by colour.

import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { axe } from 'jest-axe';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { EdgeOptionsPopup } from './EdgeOptionsPopup.js';

function renderPopup(
  props: Partial<React.ComponentProps<typeof EdgeOptionsPopup>> = {},
): ReturnType<typeof vi.fn> {
  const onClose = vi.fn();
  render(
    <I18nextProvider i18n={i18n}>
      <button type="button">canvas</button>
      <EdgeOptionsPopup
        condition="on-failure"
        onConditionChange={vi.fn()}
        onClose={onClose}
        {...props}
      />
    </I18nextProvider>,
  );
  return onClose;
}

describe('EdgeOptionsPopup', () => {
  it('is a modal dialog that takes the focus', async () => {
    renderPopup();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });

  it('shows the current condition as pressed', () => {
    renderPopup({ condition: 'on-failure' });
    const pressed = screen
      .getAllByRole('button')
      .filter((b) => b.getAttribute('aria-pressed') === 'true')
      .map((b) => b.textContent);
    expect(pressed).toHaveLength(1);
    expect(pressed[0]).toContain(i18n.t('pipeline.config.edgeConditionOnFailure'));
    expect(
      screen.getByRole('button', { name: i18n.t('pipeline.config.edgeConditionAlways') }),
    ).toHaveAttribute('aria-pressed', 'false');
  });

  // Review 2026-11-12 (3) #79: the engine has no per-edge trigger. One set
  // here was folded into a whole-workflow 02:00 schedule and never shown again.
  it('offers no trigger on an edge', () => {
    renderPopup();
    const labels = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    for (const key of ['trigger.schedule', 'trigger.file-watcher', 'trigger.manual']) {
      expect(labels.some((l) => l.includes(i18n.t(key)))).toBe(false);
    }
    expect(screen.getByRole('dialog').querySelectorAll('button')).toHaveLength(3);
  });

  it('closes on Escape', () => {
    const onClose = renderPopup();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps Tab inside', async () => {
    renderPopup();
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    const buttons = dialog.querySelectorAll('button');
    buttons[buttons.length - 1]?.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('has no axe violations', async () => {
    renderPopup();
    expect(await axe(document.body)).toHaveNoViolations();
  });
});
