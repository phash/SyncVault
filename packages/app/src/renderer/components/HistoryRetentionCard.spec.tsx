// ---------------------------------------------------------------------------
// Review 2026-11-12 #37: Settings › Allgemein › "Verlauf aufbewahren"
// ---------------------------------------------------------------------------
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { axe } from 'jest-axe';
import i18n from '../i18n/index.js';
import { HistoryRetentionCard } from './HistoryRetentionCard.js';

function renderCard(
  load: () => Promise<Record<string, string>>,
  save: (entries: Record<string, string>) => Promise<unknown>,
) {
  return render(
    <I18nextProvider i18n={i18n}>
      <HistoryRetentionCard load={load} save={save} />
    </I18nextProvider>,
  );
}

describe('HistoryRetentionCard (#37)', () => {
  it('shows the stored number of days, 90 when none is stored', async () => {
    renderCard(() => Promise.resolve({ historyRetentionDays: '30' }), vi.fn());
    const input = await screen.findByTestId('history-retention-days');
    await waitFor(() => expect(input).toHaveValue(30));

    renderCard(() => Promise.resolve({}), vi.fn());
    expect(screen.getAllByTestId('history-retention-days')[1]).toHaveValue(90);
  });

  it('saves a whole number of days, 0 included, and says so', async () => {
    const save = vi.fn(() => Promise.resolve({}));
    renderCard(() => Promise.resolve({}), save);
    const input = screen.getByTestId('history-retention-days');
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('history-retention-save'));

    await waitFor(() => expect(save).toHaveBeenCalledWith({ historyRetentionDays: '0' }));
    expect(await screen.findByRole('status')).toHaveTextContent(i18n.t('settings.history.saved'));
  });

  it('refuses a value the service would refuse, without saving', async () => {
    const save = vi.fn(() => Promise.resolve({}));
    renderCard(() => Promise.resolve({}), save);
    fireEvent.change(screen.getByTestId('history-retention-days'), { target: { value: '5000' } });
    fireEvent.click(screen.getByTestId('history-retention-save'));

    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('settings.history.invalid'));
    expect(save).not.toHaveBeenCalled();
  });

  it('a failed save is shown as an error', async () => {
    renderCard(
      () => Promise.resolve({}),
      () => Promise.reject(new Error('500')),
    );
    fireEvent.click(screen.getByTestId('history-retention-save'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      i18n.t('settings.history.saveError'),
    );
    // A failed save is not a field error: the input stays valid.
    expect(screen.getByTestId('history-retention-days')).not.toHaveAttribute('aria-invalid');
  });

  it('marks an invalid value on the field and links the error to it (review 2026-11-12 #144)', async () => {
    const save = vi.fn(() => Promise.resolve({}));
    renderCard(() => Promise.resolve({}), save);
    const input = screen.getByTestId('history-retention-days');
    fireEvent.change(input, { target: { value: '4000' } });
    fireEvent.click(screen.getByTestId('history-retention-save'));

    await screen.findByRole('alert');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription(
      expect.stringContaining(i18n.t('settings.history.invalid')),
    );
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: '30' } });
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).toHaveAccessibleDescription(i18n.t('settings.history.hint'));
  });

  it('has no accessibility violations', async () => {
    const { container } = renderCard(() => Promise.resolve({}), vi.fn());
    await screen.findByTestId('history-retention-days');
    expect(await axe(container)).toHaveNoViolations();
  });
});
