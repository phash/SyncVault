// ---------------------------------------------------------------------------
// SyncVault — SchedulePicker
// ---------------------------------------------------------------------------
// User-friendly schedule editor that replaces raw cron input.
// Supports daily / weekly / monthly with time + day selection.
// Falls back to raw cron input for complex expressions.
// ---------------------------------------------------------------------------

import React, { useCallback, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseCron, toCron, describeSchedule, isRunnableCron } from '../utils/cron-utils.js';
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

const FREQUENCIES: Frequency[] = ['secondly', 'minutely', 'hourly', 'daily', 'weekly', 'monthly'];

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

// The largest sensible step per frequency (review 2026-11-12 #50). "Every 30
// hours" is a step of 30 in the cron hour field, which matches hour 0 and
// nothing else — a schedule that says 30 hours and runs at midnight.
function maxInterval(frequency: Frequency): number {
  return frequency === 'hourly' ? 23 : 59;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function SchedulePicker({ cron, onChange }: SchedulePickerProps): React.JSX.Element {
  const { t } = useTranslation();
  const rawErrorId = useId();

  const parsed = useMemo(() => parseCron(cron), [cron]);
  const [advancedMode, setAdvancedMode] = useState(parsed === null);
  const [rawCron, setRawCron] = useState(cron);

  // Local state for the visual picker — derived from parsed cron
  const [frequency, setFrequency] = useState<Frequency>(parsed?.frequency ?? 'daily');
  const [time, setTime] = useState(parsed?.time ?? '02:00');
  const [dayOfWeek, setDayOfWeek] = useState(parsed?.dayOfWeek ?? 1);
  const [dayOfMonth, setDayOfMonth] = useState(parsed?.dayOfMonth ?? 1);
  const [interval, setInterval_] = useState(parsed?.interval ?? 1);

  // Build config from local state and emit
  const emitChange = useCallback(
    (f: Frequency, t_: string, dow: number, dom: number, intv: number) => {
      const config: ScheduleConfig = { frequency: f, time: t_ };
      if (f === 'weekly') config.dayOfWeek = dow;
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
    const clamped = Math.min(interval, maxInterval(f));
    if (clamped !== interval) setInterval_(clamped);
    emitChange(f, time, dayOfWeek, dayOfMonth, clamped);
  };

  const handleTimeChange = (t_: string): void => {
    // Review 2026-11-12 #50: a cleared time field gives '' — which became the
    // schedule "NaN 0 * * *", was saved, and never fired. An incomplete time
    // changes nothing; the last complete one stays in effect.
    if (!TIME_PATTERN.test(t_)) return;
    setTime(t_);
    emitChange(frequency, t_, dayOfWeek, dayOfMonth, interval);
  };

  const handleDayOfWeekChange = (dow: number): void => {
    setDayOfWeek(dow);
    emitChange(frequency, time, dow, dayOfMonth, interval);
  };

  const handleDayOfMonthChange = (dom: number): void => {
    const clamped = Math.max(1, Math.min(31, dom));
    setDayOfMonth(clamped);
    emitChange(frequency, time, dayOfWeek, clamped, interval);
  };

  const handleIntervalChange = (n: number): void => {
    const clamped = Math.max(1, Math.min(maxInterval(frequency), n));
    setInterval_(clamped);
    emitChange(frequency, time, dayOfWeek, dayOfMonth, clamped);
  };

  const handleRawChange = (value: string): void => {
    setRawCron(value);
    onChange(value);
  };

  const toggleAdvanced = (): void => {
    if (advancedMode) {
      // Switching back to simple mode — re-parse
      const p = parseCron(rawCron);
      if (p) {
        setFrequency(p.frequency);
        setTime(p.time);
        if (p.dayOfWeek !== undefined) setDayOfWeek(p.dayOfWeek);
        if (p.dayOfMonth !== undefined) setDayOfMonth(p.dayOfMonth);
        if (p.interval !== undefined) setInterval_(p.interval);
        setAdvancedMode(false);
      }
      // If parsing fails, stay in advanced mode
      return;
    }
    setAdvancedMode(true);
  };

  // Build current config for the summary
  const currentConfig: ScheduleConfig = { frequency, time };
  if (frequency === 'weekly') currentConfig.dayOfWeek = dayOfWeek;
  if (frequency === 'monthly') currentConfig.dayOfMonth = dayOfMonth;
  if (frequency === 'secondly' || frequency === 'minutely' || frequency === 'hourly')
    currentConfig.interval = interval;

  // Review 2026-11-12 #50: say at once that a typed expression cannot run.
  const rawInvalid = advancedMode && !isRunnableCron(rawCron);

  return (
    <div className="sv-schedule-picker" data-testid="schedule-picker">
      {advancedMode ? (
        /* ── Advanced / Raw Cron ─────────────────────────── */
        <div className="sv-schedule-picker__advanced">
          {parsed === null && (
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
              {FREQUENCIES.map((f) => (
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
              <input
                id="schedule-interval"
                type="number"
                className="sv-input"
                min={1}
                max={maxInterval(frequency)}
                value={interval}
                onChange={(e) => handleIntervalChange(Number(e.target.value))}
                style={{ width: 80 }}
                data-testid="schedule-interval"
              />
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
              <div
                className="sv-schedule-picker__day-btns"
                role="radiogroup"
                aria-label={t('schedule.dayOfWeek')}
              >
                {DOW_KEYS.map(({ value, key }) => (
                  <button
                    key={key}
                    type="button"
                    role="radio"
                    aria-checked={dayOfWeek === value}
                    className={`sv-schedule-picker__day-btn${dayOfWeek === value ? ' sv-schedule-picker__day-btn--active' : ''}`}
                    onClick={() => handleDayOfWeekChange(value)}
                    data-testid={`schedule-dow-${key}`}
                  >
                    {t(`schedule.days.${key}`)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Day-of-month input (monthly) */}
          {frequency === 'monthly' && (
            <div className="sv-schedule-picker__row">
              <label htmlFor="schedule-dom" className="sv-label sv-label--sm">
                {t('schedule.dayOfMonth')}
              </label>
              <input
                id="schedule-dom"
                type="number"
                className="sv-input"
                min={1}
                max={31}
                value={dayOfMonth}
                onChange={(e) => handleDayOfMonthChange(Number(e.target.value))}
                style={{ width: 80 }}
                data-testid="schedule-dom"
              />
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
