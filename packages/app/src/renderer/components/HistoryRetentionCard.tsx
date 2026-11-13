// ---------------------------------------------------------------------------
// SyncVault — how long the run history is kept (review 2026-11-12 #37)
// ---------------------------------------------------------------------------
// Every run writes one log row per copied file; nothing ever removed them.
// The service prunes finished runs older than this many days (default 90,
// 0 = keep for ever) at start and once a day. Saves on its own, like the AI
// card: the settings save bar does not write it.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_HISTORY_RETENTION_DAYS,
  HISTORY_RETENTION_DAYS_KEY,
  MAX_HISTORY_RETENTION_DAYS,
  MIN_HISTORY_RETENTION_DAYS,
} from '@syncvault/core';

export interface HistoryRetentionCardProps {
  load: () => Promise<Record<string, string>>;
  save: (entries: Record<string, string>) => Promise<unknown>;
}

type Status = { kind: 'saved' } | { kind: 'error'; key: string } | null;

function isWholeDays(value: string): boolean {
  if (!/^\d+$/.test(value)) return false;
  const n = Number(value);
  return n >= MIN_HISTORY_RETENTION_DAYS && n <= MAX_HISTORY_RETENTION_DAYS;
}

export function HistoryRetentionCard({ load, save }: HistoryRetentionCardProps): React.JSX.Element {
  const { t } = useTranslation();
  const [days, setDays] = useState(String(DEFAULT_HISTORY_RETENTION_DAYS));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<Status>(null);

  useEffect(() => {
    let alive = true;
    load()
      .then((settings) => {
        const stored = settings[HISTORY_RETENTION_DAYS_KEY];
        if (alive && stored !== undefined && isWholeDays(stored.trim())) setDays(stored.trim());
      })
      .catch(() => {
        // The default stays shown; saving still works.
      });
    return () => {
      alive = false;
    };
  }, [load]);

  const handleSave = useCallback(async () => {
    const value = days.trim();
    if (!isWholeDays(value)) {
      setStatus({ kind: 'error', key: 'settings.history.invalid' });
      return;
    }
    setSaving(true);
    try {
      await save({ [HISTORY_RETENTION_DAYS_KEY]: value });
      setStatus({ kind: 'saved' });
    } catch {
      setStatus({ kind: 'error', key: 'settings.history.saveError' });
    } finally {
      setSaving(false);
    }
  }, [days, save]);

  return (
    <div className="sv-section-card" data-testid="settings-history-retention">
      <h3 className="sv-section-card__title">{t('settings.history.title')}</h3>
      <div className="sv-form-group">
        <label htmlFor="settings-history-days" className="sv-label">
          {t('settings.history.days')}
        </label>
        <input
          id="settings-history-days"
          data-testid="history-retention-days"
          type="number"
          inputMode="numeric"
          className="sv-input sv-input--narrow"
          min={MIN_HISTORY_RETENTION_DAYS}
          max={MAX_HISTORY_RETENTION_DAYS}
          step={1}
          value={days}
          aria-describedby="settings-history-hint"
          onChange={(e) => {
            setDays(e.target.value);
            setStatus(null);
          }}
        />
        <p id="settings-history-hint" className="sv-help-text">
          {t('settings.history.hint')}
        </p>
      </div>
      <div className="sv-btn-group">
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          data-testid="history-retention-save"
          onClick={() => void handleSave()}
          disabled={saving}
          aria-busy={saving}
        >
          {saving ? (
            <>
              <span className="sv-spinner" aria-hidden="true" />
              {t('common.loading')}
            </>
          ) : (
            t('settings.history.save')
          )}
        </button>
      </div>
      {status?.kind === 'saved' && (
        <p className="sv-help-text" role="status">
          <span aria-hidden="true">{'✓'} </span>
          {t('settings.history.saved')}
        </p>
      )}
      {status?.kind === 'error' && (
        <p className="sv-error-text" role="alert">
          <span aria-hidden="true">{'⚠'} </span>
          {t(status.key)}
        </p>
      )}
    </div>
  );
}
