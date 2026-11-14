// ---------------------------------------------------------------------------
// SyncVault — SchedulePicker unit tests
// ---------------------------------------------------------------------------

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { axe } from 'jest-axe';
import { useState } from 'react';
import { SchedulePicker } from './SchedulePicker.js';

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

function renderPicker(cron: string, onChange = vi.fn()) {
  return {
    onChange,
    ...render(
      <I18nextProvider i18n={i18n}>
        <SchedulePicker cron={cron} onChange={onChange} />
      </I18nextProvider>,
    ),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SchedulePicker', () => {
  it('renders the visual picker for a simple daily cron', () => {
    renderPicker('0 2 * * *');
    expect(screen.getByTestId('schedule-picker')).toBeInTheDocument();
    expect(screen.getByTestId('schedule-frequency')).toBeInTheDocument();
    expect(screen.getByTestId('schedule-time')).toBeInTheDocument();
  });

  it('renders frequency select with correct value', () => {
    renderPicker('0 2 * * *');
    const select = screen.getByTestId<HTMLSelectElement>('schedule-frequency');
    expect(select.value).toBe('daily');
  });

  it('renders time input with correct value', () => {
    renderPicker('30 14 * * *');
    const input = screen.getByTestId<HTMLInputElement>('schedule-time');
    expect(input.value).toBe('14:30');
  });

  it('shows day-of-week buttons when frequency is weekly', () => {
    renderPicker('0 8 * * 1');
    // Should show day buttons
    expect(screen.getByTestId('schedule-dow-mon')).toBeInTheDocument();
    expect(screen.getByTestId('schedule-dow-sun')).toBeInTheDocument();
  });

  it('shows day-of-month input when frequency is monthly', () => {
    renderPicker('0 2 15 * *');
    const dom = screen.getByTestId<HTMLInputElement>('schedule-dom');
    expect(dom.value).toBe('15');
  });

  it('shows day buttons when changing frequency to weekly', () => {
    renderPicker('0 2 * * *');
    fireEvent.change(screen.getByTestId('schedule-frequency'), {
      target: { value: 'weekly' },
    });
    expect(screen.getByTestId('schedule-dow-mon')).toBeInTheDocument();
  });

  it('shows day-of-month input when changing frequency to monthly', () => {
    renderPicker('0 2 * * *');
    fireEvent.change(screen.getByTestId('schedule-frequency'), {
      target: { value: 'monthly' },
    });
    expect(screen.getByTestId('schedule-dom')).toBeInTheDocument();
  });

  it('calls onChange with a valid cron when frequency changes', () => {
    const onChange = vi.fn();
    renderPicker('0 2 * * *', onChange);
    fireEvent.change(screen.getByTestId('schedule-frequency'), {
      target: { value: 'weekly' },
    });
    expect(onChange).toHaveBeenCalledWith(expect.stringMatching(/^\d+ \d+ \* \* \d+$/));
  });

  it('calls onChange when time changes', () => {
    const onChange = vi.fn();
    renderPicker('0 2 * * *', onChange);
    fireEvent.change(screen.getByTestId('schedule-time'), {
      target: { value: '08:30' },
    });
    expect(onChange).toHaveBeenCalledWith('30 8 * * *');
  });

  it('shows raw input fallback for complex cron expressions', () => {
    renderPicker('5,10,15 * * * *');
    expect(screen.getByTestId('schedule-raw-input')).toBeInTheDocument();
    expect(screen.getByTestId('complex-cron-hint')).toBeInTheDocument();
  });

  it('renders summary line', () => {
    renderPicker('0 2 * * *');
    expect(screen.getByTestId('schedule-summary')).toBeInTheDocument();
  });

  it('renders advanced toggle button', () => {
    renderPicker('0 2 * * *');
    expect(screen.getByTestId('schedule-toggle-advanced')).toBeInTheDocument();
  });

  it('switches to raw input when toggle is clicked', () => {
    renderPicker('0 2 * * *');
    fireEvent.click(screen.getByTestId('schedule-toggle-advanced'));
    expect(screen.getByTestId('schedule-raw-input')).toBeInTheDocument();
  });

  it('calls onChange with raw cron value in advanced mode', () => {
    const onChange = vi.fn();
    renderPicker('5,10,15 * * * *', onChange);
    fireEvent.change(screen.getByTestId('schedule-raw-input'), {
      target: { value: '0 3 * * *' },
    });
    expect(onChange).toHaveBeenCalledWith('0 3 * * *');
  });

  it('highlights the active day-of-week button', () => {
    renderPicker('0 8 * * 3');
    const wedBtn = screen.getByTestId('schedule-dow-wed');
    expect(wedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('schedule-dow-mon')).toHaveAttribute('aria-pressed', 'false');
  });

  // ── Review 2026-11-12 #50 ────────────────────────────────────────────────
  // A schedule the scheduler cannot arm was saved and never fired.
  describe('a schedule that cannot run (review 2026-11-12 #50)', () => {
    it('does not turn a cleared time field into "NaN 0 * * *"', () => {
      const { onChange } = renderPicker('0 2 * * *');

      fireEvent.change(screen.getByTestId('schedule-time'), { target: { value: '' } });

      for (const call of onChange.mock.calls) expect(String(call[0])).not.toContain('NaN');
      expect(onChange).not.toHaveBeenCalled();
      // The next valid time is taken again.
      fireEvent.change(screen.getByTestId('schedule-time'), { target: { value: '03:30' } });
      expect(onChange).toHaveBeenLastCalledWith('30 3 * * *');
    });

    it('says so when the typed expression cannot run, as text and for screen readers', () => {
      renderPicker('0 2 * * *');
      fireEvent.click(screen.getByTestId('schedule-toggle-advanced'));
      const input = screen.getByTestId('schedule-raw-input');
      expect(input).toHaveAttribute('aria-invalid', 'false');
      expect(screen.queryByTestId('schedule-raw-error')).toBeNull();

      fireEvent.change(input, { target: { value: '0 2 * *' } });

      const error = screen.getByTestId('schedule-raw-error');
      expect(error).toHaveAttribute('role', 'alert');
      expect(error.textContent).toMatch(/\S/);
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input).toHaveAttribute('aria-describedby', error.id);
    });

    it('shows no error for an expression that can run', () => {
      renderPicker('0 2 * * *');
      fireEvent.click(screen.getByTestId('schedule-toggle-advanced'));

      fireEvent.change(screen.getByTestId('schedule-raw-input'), {
        target: { value: '30 18 * * 1-5' },
      });

      expect(screen.queryByTestId('schedule-raw-error')).toBeNull();
    });

    // (2) #158: only steps that divide the day — never one past 23.
    it('offers no "every N hours" step that only ever fires at midnight', () => {
      renderPicker('0 */2 * * *');
      const values = within(screen.getByTestId('schedule-interval'))
        .getAllByRole('option')
        .map((o) => Number(o.getAttribute('value') ?? ''));
      expect(Math.max(...values)).toBeLessThanOrEqual(23);
    });

    it('brings a large interval down when the frequency is switched to hourly', () => {
      const { onChange } = renderPicker('*/30 * * * *');

      fireEvent.change(screen.getByTestId('schedule-frequency'), { target: { value: 'hourly' } });

      expect(onChange).toHaveBeenLastCalledWith('0 */12 * * *');
    });

    it('still allows every 30 minutes', () => {
      const { onChange } = renderPicker('*/5 * * * *');

      fireEvent.change(screen.getByTestId('schedule-interval'), { target: { value: '30' } });

      expect(onChange).toHaveBeenLastCalledWith('*/30 * * * *');
    });
  });

  // ── Review 2026-11-12 (2) #52 ────────────────────────────────────────────
  describe('a day of the month that some months do not have (#52)', () => {
    it('says that months without the 31st get no run', () => {
      renderPicker('0 2 31 * *');
      expect(screen.getByTestId('schedule-dom-hint')).toHaveTextContent('31.');
      expect(screen.getByTestId('schedule-dom')).toHaveAccessibleDescription(/ohne einen 31\./);
    });

    it('says nothing for the 28th', () => {
      renderPicker('0 2 28 * *');
      expect(screen.queryByTestId('schedule-dom-hint')).not.toBeInTheDocument();
    });

    it('shows the hint once 30 is typed', () => {
      renderPicker('0 2 1 * *');
      fireEvent.change(screen.getByTestId('schedule-dom'), { target: { value: '30' } });
      expect(screen.getByTestId('schedule-dom-hint')).toHaveTextContent('30.');
    });

    it('has no axe violations with the hint shown', async () => {
      const { container } = renderPicker('0 2 31 * *');
      expect(await axe(container)).toHaveNoViolations();
    });
  });

  // ── Review 2026-11-12 (3) #123 ───────────────────────────────────────────
  describe('the day of the month (review 2026-11-12 #123)', () => {
    it('is a list of 1 to 31, so no keystroke can snap it to another day', () => {
      renderPicker('0 2 15 * *');
      const dom = screen.getByTestId('schedule-dom');
      expect(dom.tagName).toBe('SELECT');
      const values = within(dom)
        .getAllByRole('option')
        .map((o) => o.getAttribute('value'));
      expect(values).toEqual(Array.from({ length: 31 }, (_, i) => String(i + 1)));
      expect(dom).toHaveAccessibleName(i18n.t('schedule.dayOfMonth'));
    });

    it('takes the 5th as the 5th', () => {
      const { onChange } = renderPicker('0 2 15 * *');
      fireEvent.change(screen.getByTestId('schedule-dom'), { target: { value: '5' } });
      expect(onChange).toHaveBeenLastCalledWith('0 2 5 * *');
      expect(screen.getByTestId('schedule-dom')).toHaveValue('5');
    });

    it('emits nothing for an empty or out-of-range value', () => {
      const { onChange } = renderPicker('0 2 15 * *');
      fireEvent.change(screen.getByTestId('schedule-dom'), { target: { value: '' } });
      fireEvent.change(screen.getByTestId('schedule-dom'), { target: { value: '32' } });
      expect(onChange).not.toHaveBeenCalled();
    });
  });

  // ── Review 2026-11-12 (3) #34 ────────────────────────────────────────────
  describe('back to the simple view (review 2026-11-12 #34)', () => {
    it('leaves an expression that cannot run and takes the last simple schedule again', () => {
      const { onChange } = renderPicker('0 2 * * *');
      fireEvent.click(screen.getByTestId('schedule-toggle-advanced'));
      fireEvent.change(screen.getByTestId('schedule-raw-input'), { target: { value: '0 2 * *' } });

      fireEvent.click(screen.getByTestId('schedule-toggle-advanced'));

      expect(screen.getByTestId('schedule-frequency')).toBeInTheDocument();
      expect(screen.queryByTestId('schedule-raw-input')).toBeNull();
      expect(onChange).toHaveBeenLastCalledWith('0 2 * * *');
    });

    it('keeps a complex expression that runs, and says why it stays', () => {
      const { onChange } = renderPicker('5,10,15 * * * *');

      fireEvent.click(screen.getByTestId('schedule-toggle-advanced'));

      expect(screen.getByTestId('schedule-raw-input')).toHaveValue('5,10,15 * * * *');
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByRole('status')).toHaveTextContent(i18n.t('schedule.cannotSimplify'));
    });

    it('does not call an expression that cannot run "complex"', () => {
      // The builder feeds every change back as the `cron` prop.
      function Controlled() {
        const [cron, setCron] = useState('0 2 * * *');
        return <SchedulePicker cron={cron} onChange={setCron} />;
      }
      render(
        <I18nextProvider i18n={i18n}>
          <Controlled />
        </I18nextProvider>,
      );
      fireEvent.click(screen.getByTestId('schedule-toggle-advanced'));
      fireEvent.change(screen.getByTestId('schedule-raw-input'), { target: { value: '0 2 * *' } });

      expect(screen.getByTestId('schedule-raw-error')).toBeInTheDocument();
      expect(screen.queryByTestId('complex-cron-hint')).toBeNull();
    });

    // #144 (refuted half) guard: the invalid raw input names its own error.
    it('marks an invalid raw expression on the input itself', () => {
      renderPicker('0 2 * * *');
      fireEvent.click(screen.getByTestId('schedule-toggle-advanced'));
      const input = screen.getByTestId('schedule-raw-input');
      fireEvent.change(input, { target: { value: '61 * * * *' } });
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input).toHaveAccessibleDescription(
        expect.stringContaining(i18n.t('schedule.invalidCron')),
      );
    });
  });

  // ── Review 2026-11-12 (2) #158 ───────────────────────────────────────────
  describe('choices that fit a backup (#158)', () => {
    const optionValues = (): string[] =>
      within(screen.getByTestId('schedule-interval'))
        .getAllByRole('option')
        .map((o) => o.getAttribute('value') ?? '');

    it('does not offer "Sekündlich" for a new schedule', () => {
      renderPicker('0 2 * * *');
      const values = within(screen.getByTestId('schedule-frequency'))
        .getAllByRole('option')
        .map((o) => o.getAttribute('value') ?? '');
      expect(values).not.toContain('secondly');
    });

    it('keeps a stored every-N-seconds schedule as it is', () => {
      const { onChange } = renderPicker('*/10 * * * * *');
      expect(screen.getByTestId('schedule-frequency')).toHaveValue('secondly');
      expect(onChange).not.toHaveBeenCalled();
    });

    it('lets several weekdays be chosen', () => {
      const { onChange } = renderPicker('0 2 * * 1');
      fireEvent.click(screen.getByTestId('schedule-dow-fri'));
      expect(onChange).toHaveBeenLastCalledWith('0 2 * * 1,5');
      expect(screen.getByTestId('schedule-dow-mon')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByTestId('schedule-dow-fri')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('group', { name: i18n.t('schedule.dayOfWeek') })).toBeInTheDocument();
    });

    it('chooses Monday to Friday in one click', () => {
      const { onChange } = renderPicker('0 2 * * 1');
      fireEvent.click(screen.getByTestId('schedule-workdays'));
      expect(onChange).toHaveBeenLastCalledWith('0 2 * * 1-5');
      expect(screen.getByTestId('schedule-summary')).toHaveTextContent(/Montag bis Freitag/);
    });

    it('never leaves no weekday chosen', () => {
      const { onChange } = renderPicker('0 2 * * 3');
      fireEvent.click(screen.getByTestId('schedule-dow-wed'));
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByTestId('schedule-dow-wed')).toHaveAttribute('aria-pressed', 'true');
    });

    it('offers only steps that divide the hour or the day', () => {
      renderPicker('*/5 * * * *');
      expect(optionValues()).toEqual(['1', '2', '3', '4', '5', '6', '10', '12', '15', '20', '30']);
      fireEvent.change(screen.getByTestId('schedule-frequency'), { target: { value: 'hourly' } });
      expect(optionValues()).toEqual(['1', '2', '3', '4', '6', '8', '12']);
    });

    it('keeps a stored uneven step and says what it does', () => {
      const { onChange } = renderPicker('*/7 * * * *');
      expect(screen.getByTestId('schedule-interval')).toHaveValue('7');
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByTestId('schedule-summary')).toHaveTextContent(
        i18n.t('schedule.descMinutelyUneven', { interval: 7 }),
      );
    });
  });
});
