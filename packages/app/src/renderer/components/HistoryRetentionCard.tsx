// ---------------------------------------------------------------------------
// SyncVault — how long the run history is kept (review 2026-11-12 #37)
// ---------------------------------------------------------------------------
// Every run writes one log row per copied file; nothing ever removed them.
// The service prunes finished runs older than this many days (default 90,
// 0 = keep for ever) at start and once a day.
//
// Review 2026-11-12 #49: a field of the General tab, stored by the settings
// save bar. With a button of its own, the bar reported "gespeichert" while
// an edited value was not, and leaving the page dropped it unasked.
// ---------------------------------------------------------------------------

import type { Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_HISTORY_RETENTION_DAYS, MIN_HISTORY_RETENTION_DAYS } from '@syncvault/core';

/** A whole number of days the service accepts (0 = keep for ever). */
export function isHistoryRetentionDays(value: string): boolean {
  if (!/^\d+$/.test(value)) return false;
  const n = Number(value);
  return n >= MIN_HISTORY_RETENTION_DAYS && n <= MAX_HISTORY_RETENTION_DAYS;
}

export interface HistoryRetentionCardProps {
  value: string;
  onChange: (value: string) => void;
  /** True until the stored value is known. */
  disabled: boolean;
  /** The last save was refused for this value. */
  invalid: boolean;
  inputRef?: Ref<HTMLInputElement>;
}

export function HistoryRetentionCard({
  value,
  onChange,
  disabled,
  invalid,
  inputRef,
}: HistoryRetentionCardProps): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="sv-section-card" data-testid="settings-history-retention">
      <h3 className="sv-section-card__title">{t('settings.history.title')}</h3>
      <div className="sv-form-group">
        <label htmlFor="settings-history-days" className="sv-label">
          {t('settings.history.days')}
        </label>
        <input
          ref={inputRef}
          id="settings-history-days"
          data-testid="history-retention-days"
          type="number"
          inputMode="numeric"
          className="sv-input sv-input--narrow"
          min={MIN_HISTORY_RETENTION_DAYS}
          max={MAX_HISTORY_RETENTION_DAYS}
          step={1}
          value={value}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={
            invalid ? 'settings-history-hint settings-history-error' : 'settings-history-hint'
          }
          onChange={(e) => onChange(e.target.value)}
        />
        <p id="settings-history-hint" className="sv-help-text">
          {t('settings.history.hint')}
        </p>
      </div>
      {invalid && (
        <p id="settings-history-error" className="sv-error-text" role="alert">
          <span aria-hidden="true">{'⚠'} </span>
          {t('settings.history.invalid')}
        </p>
      )}
    </div>
  );
}
