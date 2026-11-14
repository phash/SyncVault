// ---------------------------------------------------------------------------
// SyncVault — SchedulePicker
// ---------------------------------------------------------------------------
// User-friendly schedule editor that replaces raw cron input.
// Supports daily / weekly / monthly with time + day selection.
// Falls back to raw cron input for complex expressions.
// ---------------------------------------------------------------------------

import React, { useCallback, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  parseCron,
  toCron,
  describeSchedule,
  isRunnableCron,
  EVEN_HOUR_STEPS,
  EVEN_MINUTE_STEPS,
  WORKDAYS,
} from '../utils/cron-utils.js';
import type { Frequency, ScheduleConfig } from '../utils/cron-utils.js';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface SchedulePickerProps {
  cron: string;
  onChange: (cron: string) => void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Review 2026-11-12 (2) #158: no "Sekündlich" for a new schedule — a backup
// started every second writes a "läuft bereits" row per tick. A stored one
// still loads (and is shown) unchanged.
const FREQUENCIES: Frequency[] = ['minutely', 'hourly', 'daily', 'weekly', 'monthly'];

/** The steps offered: those that divide the hour (or the day) evenly. */
function intervalSteps(frequency: Frequency): readonly number[] {
  return frequency === 'hourly' ? EVEN_HOUR_STEPS : EVEN_MINUTE_STEPS;
}

/** The largest offered step that is not above `n` (#158). */
function snapInterval(frequency: Frequency, n: number): number {
  const steps = intervalSteps(frequency);
  return [...steps].reverse().find((s) => s <= n) ?? steps[0] ?? 1;
}

/** From this day of the month on, some months have no such day (#52). */
const FIRST_DAY_NOT_IN_EVERY_MONTH = 29;

/** The days a monthly schedule offers (#123: a list, not a number field). */
const DAYS_OF_MONTH: readonly number[] = Array.from({ length: 31 }, (_, i) => i + 1);

/** Day-of-week buttons: index = cron value (0=Sun) */
const DOW_KEYS = [
  { value: 1, key: 'mon' },
  { value: 2, key: 'tue' },
  { value: 3, key: 'wed' },
  { value: 4, key: 'thu' },
  { value: 5, key: 'fri' },
  { value: 6, key: 'sat' },
  { value: 0, key: 'sun' },
] as const;

/** A complete `HH:MM` from the time field. A cleared field gives `''`. */
const TIME_PATTERN = /^\d{1,2}:\d{2}$/;

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function SchedulePicker({ cron, onChange }: SchedulePickerProps): React.JSX.Element {
  const { t } = useTranslation();
  const rawErrorId = useId();
  const domHintId = useId();

  const parsed = useMemo(() => parseCron(cron), [cron]);
  const [advancedMode, setAdvancedMode] = useState(parsed === null);
  const [rawCron, setRawCron] = useState(cron);
  const [cannotSimplify, setCannotSimplify] = useState(false);

  // Local state for the visual picker — derived from parsed cron
  const [frequency, setFrequency] = useState<Frequency>(parsed?.frequency ?? 'daily');
  const [time, setTime] = useState(parsed?.time ?? '02:00');
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>(parsed?.daysOfWeek ?? [1]);
  const [dayOfMonth, setDayOfMonth] = useState(parsed?.dayOfMonth ?? 1);
  const [interval, setInterval_] = useState(parsed?.interval ?? 1);

  // Build config from local state and emit
  const emitChange = useCallback(
    (f: Frequency, t_: string, dow: number[], dom: number, intv: number) => {
      const config: ScheduleConfig = { frequency: f, time: t_ };
      if (f === 'weekly') config.daysOfWeek = dow;
      if (f === 'monthly') config.dayOfMonth = dom;
      if (f === 'secondly' || f === 'minutely' || f === 'hourly') config.interval = intv;
      const cronStr = toCron(config);
      setRawCron(cronStr);
      onChange(cronStr);
    },
    [onChange],
  );

  const handleFrequencyChange = (f: Frequency): void => {
    setFrequency(f);
    const clamped = f === 'secondly' ? interval : snapInterval(f, interval);
    if (clamped !== interval) setInterval_(clamped);
    emitChange(f, time, daysOfWeek, dayOfMonth, clamped);
  };

  const handleTimeChange = (t_: string): void => {
    // Review 2026-11-12 #50: a cleared time field gives '' — which became the
    // schedule "NaN 0 * * *", was saved, and never fired. An incomplete time
    // changes nothing; the last complete one stays in effect.
    if (!TIME_PATTERN.test(t_)) return;
    setTime(t_);
    emitChange(frequency, t_, daysOfWeek, dayOfMonth, interval);
  };

  /** Toggle one weekday; the last chosen day cannot be switched off (#158). */
  const toggleDayOfWeek = (dow: number): void => {
    const on = daysOfWeek.includes(dow);
    if (on && daysOfWeek.length === 1) return;
    const next = on
      ? daysOfWeek.filter((d) => d !== dow)
      : [...daysOfWeek, dow].sort((a, b) => a - b);
    setDaysOfWeek(next);
    emitChange(frequency, time, next, dayOfMonth, interval);
  };

  const chooseWorkdays = (): void => {
    const next = [...WORKDAYS];
    setDaysOfWeek(next);
    emitChange(frequency, time, next, dayOfMonth, interval);
  };

  const handleDayOfMonthChange = (dom: number): void => {
    // Review 2026-11-12 #123: no clamping. A cleared number field snapped to
    // 1, and typing 5 after it gave the 15th. The field is a list now; any
    // value outside 1..31 changes nothing.
    if (!Number.isInteger(dom) || dom < 1 || dom > 31) return;
    setDayOfMonth(dom);
    emitChange(frequency, time, daysOfWeek, dom, interval);
  };

  const handleIntervalChange = (n: number): void => {
    if (!Number.isInteger(n) || n < 1) return;
    setInterval_(n);
    emitChange(frequency, time, daysOfWeek, dayOfMonth, n);
  };

  const handleRawChange = (value: string): void => {
    setRawCron(value);
    setCannotSimplify(false);
    onChange(value);
  };

  const toggleAdvanced = (): void => {
    if (advancedMode) {
      // Switching back to simple mode — re-parse
      const p = parseCron(rawCron);
      if (p) {
        setFrequency(p.frequency);
        setTime(p.time);
        if (p.daysOfWeek !== undefined) setDaysOfWeek(p.daysOfWeek);
        if (p.dayOfMonth !== undefined) setDayOfMonth(p.dayOfMonth);
        if (p.interval !== undefined) setInterval_(p.interval);
        setAdvancedMode(false);
        return;
      }
      // Review 2026-11-12 #34: an expression that cannot run is dropped —
      // the simple view takes over with its last schedule. A valid complex
      // one is never rewritten silently: it stays, and the picker says why.
      if (!isRunnableCron(rawCron)) {
        setAdvancedMode(false);
        setCannotSimplify(false);
        emitChange(frequency, time, daysOfWeek, dayOfMonth, interval);
        return;
      }
      setCannotSimplify(true);
      return;
    }
    setAdvancedMode(true);
  };

  // Build current config for the summary
  const currentConfig: ScheduleConfig = { frequency, time };
  if (frequency === 'weekly') currentConfig.daysOfWeek = daysOfWeek;
  if (frequency === 'monthly') currentConfig.dayOfMonth = dayOfMonth;
  if (frequency === 'secondly' || frequency === 'minutely' || frequency === 'hourly')
    currentConfig.interval = interval;

  // Review 2026-11-12 #50: say at once that a typed expression cannot run.
  const rawInvalid = advancedMode && !isRunnableCron(rawCron);
  // A stored frequency or step the lists no longer offer is shown as it is,
  // never silently rewritten (#158).
  const frequencyChoices = FREQUENCIES.includes(frequency)
    ? FREQUENCIES
    : [frequency, ...FREQUENCIES];
  const steps = intervalSteps(frequency);
  const stepChoices = steps.includes(interval) ? steps : [...steps, interval].sort((a, b) => a - b);
  const domSkipsMonths = frequency === 'monthly' && dayOfMonth >= FIRST_DAY_NOT_IN_EVERY_MONTH;

  return (
    <div className="sv-schedule-picker" data-testid="schedule-picker">
      {advancedMode ? (
        /* ── Advanced / Raw Cron ─────────────────────────── */
        <div className="sv-schedule-picker__advanced">
          {!rawInvalid && parseCron(rawCron) === null && (
            <p className="sv-help-text" data-testid="complex-cron-hint">
              {t('schedule.complexCron')}
            </p>
          )}
          <input
            type="text"
            className="sv-input"
            value={rawCron}
            onChange={(e) => handleRawChange(e.target.value)}
            placeholder="0 2 * * *"
            aria-label={t('schedule.advanced')}
            aria-invalid={rawInvalid}
            aria-describedby={rawInvalid ? rawErrorId : undefined}
            data-testid="schedule-raw-input"
          />
          {rawInvalid && (
            <p
              id={rawErrorId}
              className="sv-error-text"
              role="alert"
              data-testid="schedule-raw-error"
            >
              <span aria-hidden="true">⚠</span> {t('schedule.invalidCron')}
            </p>
          )}
          {cannotSimplify && (
            <p className="sv-help-text" role="status" data-testid="schedule-cannot-simplify">
              <span aria-hidden="true">ⓘ</span> {t('schedule.cannotSimplify')}
            </p>
          )}
        </div>
      ) : (
        /* ── Visual Picker ───────────────────────────────── */
        <>
          {/* Frequency */}
          <div className="sv-schedule-picker__row">
            <label htmlFor="schedule-frequency" className="sv-label sv-label--sm">
              {t('schedule.frequency')}
            </label>
            <select
              id="schedule-frequency"
              className="sv-select"
              value={frequency}
              onChange={(e) => handleFrequencyChange(e.target.value as Frequency)}
              data-testid="schedule-frequency"
            >
              {frequencyChoices.map((f) => (
                <option key={f} value={f}>
                  {t(`schedule.${f}`)}
                </option>
              ))}
            </select>
          </div>

          {/* Interval (for secondly/minutely/hourly) */}
          {(frequency === 'secondly' || frequency === 'minutely' || frequency === 'hourly') && (
            <div className="sv-schedule-picker__row">
              <label htmlFor="schedule-interval" className="sv-label sv-label--sm">
                {t('schedule.interval')}
              </label>
              <select
                id="schedule-interval"
                className="sv-select"
                value={String(interval)}
                onChange={(e) => handleIntervalChange(Number(e.target.value))}
                data-testid="schedule-interval"
              >
                {stepChoices.map((n) => (
                  <option key={n} value={String(n)}>
                    {n}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Time (only for daily/weekly/monthly) */}
          {(frequency === 'daily' || frequency === 'weekly' || frequency === 'monthly') && (
            <div className="sv-schedule-picker__row">
              <label htmlFor="schedule-time" className="sv-label sv-label--sm">
                {t('schedule.time')}
              </label>
              <input
                id="schedule-time"
                type="time"
                className="sv-input"
                value={time}
                onChange={(e) => handleTimeChange(e.target.value)}
                data-testid="schedule-time"
              />
            </div>
          )}

          {/* Day-of-week buttons (weekly) */}
          {frequency === 'weekly' && (
            <div className="sv-schedule-picker__row">
              <span className="sv-label sv-label--sm">{t('schedule.dayOfWeek')}</span>
              {/* #158: toggle buttons — several days, at least one. */}
              <div
                className="sv-schedule-picker__day-btns"
                role="group"
                aria-label={t('schedule.dayOfWeek')}
              >
                {DOW_KEYS.map(({ value, key }) => {
                  const on = daysOfWeek.includes(value);
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={on}
                      className={`sv-schedule-picker__day-btn${on ? ' sv-schedule-picker__day-btn--active' : ''}`}
                      onClick={() => toggleDayOfWeek(value)}
                      data-testid={`schedule-dow-${key}`}
                    >
                      {t(`schedule.days.${key}`)}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="sv-schedule-picker__day-btn"
                  onClick={chooseWorkdays}
                  data-testid="schedule-workdays"
                >
                  {t('schedule.workdays')}
                </button>
              </div>
            </div>
          )}

          {/* Day-of-month input (monthly) */}
          {frequency === 'monthly' && (
            <div className="sv-schedule-picker__row">
              <label htmlFor="schedule-dom" className="sv-label sv-label--sm">
                {t('schedule.dayOfMonth')}
              </label>
              <select
                id="schedule-dom"
                className="sv-select"
                value={String(dayOfMonth)}
                onChange={(e) => handleDayOfMonthChange(Number(e.target.value))}
                style={{ width: 80 }}
                aria-describedby={domSkipsMonths ? domHintId : undefined}
                data-testid="schedule-dom"
              >
                {DAYS_OF_MONTH.map((d) => (
                  <option key={d} value={String(d)}>
                    {d}
                  </option>
                ))}
              </select>
              {/* Review 2026-11-12 (2) #52: the scheduler skips a month
                  without this day — no run, no row, no warning. */}
              {domSkipsMonths && (
                <p id={domHintId} className="sv-help-text" data-testid="schedule-dom-hint">
                  <span aria-hidden="true">ⓘ</span>{' '}
                  {t('schedule.domSkipsMonths', { day: dayOfMonth })}
                </p>
              )}
            </div>
          )}

          {/* Summary */}
          <div className="sv-schedule-picker__summary" data-testid="schedule-summary">
            {describeSchedule(currentConfig, t)}
          </div>
        </>
      )}

      {/* Toggle */}
      <button
        type="button"
        className="sv-schedule-picker__advanced-toggle"
        onClick={toggleAdvanced}
        data-testid="schedule-toggle-advanced"
      >
        {advancedMode ? t('schedule.simpleMode') : t('schedule.advanced')}
      </button>
    </div>
  );
}
