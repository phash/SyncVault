// ---------------------------------------------------------------------------
// Review 2026-11-12 #37: Settings › Allgemein › "Verlauf aufbewahren"
// ---------------------------------------------------------------------------
// Review 2026-11-12 #49: the card is a field of the General tab — the
// settings save bar stores it. Its own button had let the bar report
// "gespeichert" while the edited value was not.
// ---------------------------------------------------------------------------
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { axe } from 'jest-axe';
import i18n from '../i18n/index.js';
import { HistoryRetentionCard, isHistoryRetentionDays } from './HistoryRetentionCard.js';

function renderCard(props: Partial<React.ComponentProps<typeof HistoryRetentionCard>> = {}) {
  const onChange = props.onChange ?? vi.fn();
  const utils = render(
    <I18nextProvider i18n={i18n}>
      <HistoryRetentionCard
        value={props.value ?? '90'}
        onChange={onChange}
        disabled={props.disabled ?? false}
        invalid={props.invalid ?? false}
        inputRef={props.inputRef}
      />
    </I18nextProvider>,
  );
  return { ...utils, onChange };
}

describe('HistoryRetentionCard (#37, #49)', () => {
  it('shows the value it is given and reports edits', () => {
    const { onChange } = renderCard({ value: '30' });
    const input = screen.getByTestId('history-retention-days');
    expect(input).toHaveValue(30);
    fireEvent.change(input, { target: { value: '0' } });
    expect(onChange).toHaveBeenCalledWith('0');
  });

  it('has no save button of its own', () => {
    renderCard();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('is disabled until the stored value is known', () => {
    renderCard({ disabled: true });
    expect(screen.getByTestId('history-retention-days')).toBeDisabled();
  });

  it('marks an invalid value on the field and links the error to it (review 2026-11-12 #144)', () => {
    renderCard({ value: '4000', invalid: true });
    const input = screen.getByTestId('history-retention-days');
    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('settings.history.invalid'));
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription(
      expect.stringContaining(i18n.t('settings.history.invalid')),
    );
  });

  it('describes a valid field by its hint only', () => {
    renderCard({ value: '30' });
    const input = screen.getByTestId('history-retention-days');
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).toHaveAccessibleDescription(i18n.t('settings.history.hint'));
  });

  it.each([
    ['0', true],
    ['90', true],
    ['3650', true],
    ['3651', false],
    ['-1', false],
    ['1.5', false],
    ['abc', false],
    ['', false],
  ])('accepts %j as a number of days: %s', (value, ok) => {
    expect(isHistoryRetentionDays(value)).toBe(ok);
  });

  it('has no accessibility violations', async () => {
    const { container } = renderCard();
    expect(await axe(container)).toHaveNoViolations();
  });
});
