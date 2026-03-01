// ---------------------------------------------------------------------------
// SyncVault — Trigger Editor
// ---------------------------------------------------------------------------
// Allows users to add/remove triggers (manual, schedule, file-watcher, etc.)
// and configure cron expressions for scheduled triggers.
// ---------------------------------------------------------------------------

import React from 'react';
import { useTranslation } from 'react-i18next';
import type { PipelineMetadata } from '../types.js';

type Trigger = PipelineMetadata['triggers'][number];

const CRON_REGEX =
  /^(\*|[0-9,\-*/]+)\s+(\*|[0-9,\-*/]+)\s+(\*|[0-9,\-*/]+)\s+(\*|[0-9,\-*/]+)\s+(\*|[0-9,\-*/]+)$/;

const TRIGGER_TYPES = ['manual', 'schedule', 'fileWatcher', 'driveConnect', 'systemStart'] as const;

export interface TriggerEditorProps {
  triggers: Trigger[];
  onChange: (triggers: Trigger[]) => void;
}

export function TriggerEditor({ triggers, onChange }: TriggerEditorProps): React.JSX.Element {
  const { t } = useTranslation();

  const addTrigger = (): void => {
    onChange([...triggers, { type: 'manual' }]);
  };

  const removeTrigger = (idx: number): void => {
    onChange(triggers.filter((_, i) => i !== idx));
  };

  const updateTrigger = (idx: number, updated: Trigger): void => {
    onChange(triggers.map((tr, i) => (i === idx ? updated : tr)));
  };

  return (
    <div className="sv-trigger-editor" data-testid="trigger-editor">
      <div className="sv-trigger-editor__header">
        <span className="sv-label">{t('trigger.title', 'Triggers')}</span>
        <button
          type="button"
          className="sv-btn sv-btn--ghost sv-trigger-editor__add-btn"
          onClick={addTrigger}
          data-testid="trigger-add-btn"
        >
          + {t('trigger.addTrigger')}
        </button>
      </div>

      {triggers.length === 0 && (
        <p className="sv-trigger-editor__empty sv-text-muted">
          {t('trigger.noTriggers', 'No triggers configured. Job can only be run manually.')}
        </p>
      )}

      <ul className="sv-trigger-editor__list">
        {triggers.map((trigger, idx) => {
          const isSchedule = trigger.type === 'schedule';
          const cronInvalid = isSchedule && trigger.cron ? !CRON_REGEX.test(trigger.cron) : false;

          return (
            <li key={idx} className="sv-trigger-editor__item">
              <div className="sv-trigger-editor__row">
                <label htmlFor={`trigger-type-${idx}`} className="sv-sr-only">
                  {t('trigger.type', 'Trigger type')}
                </label>
                <select
                  id={`trigger-type-${idx}`}
                  className="sv-select sv-trigger-editor__type-select"
                  value={trigger.type}
                  onChange={(e) => updateTrigger(idx, { type: e.target.value })}
                  data-testid={`trigger-type-${idx}`}
                >
                  {TRIGGER_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {t(`trigger.${type}`)}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  className="sv-btn sv-btn--icon sv-btn--danger"
                  onClick={() => removeTrigger(idx)}
                  aria-label={t('trigger.removeTrigger')}
                  data-testid={`trigger-remove-${idx}`}
                >
                  ×
                </button>
              </div>

              {isSchedule && (
                <div className="sv-trigger-editor__cron-row">
                  <label htmlFor={`trigger-cron-${idx}`} className="sv-label sv-label--sm">
                    {t('jobEditor.step3.cronExpression')}
                  </label>
                  <input
                    id={`trigger-cron-${idx}`}
                    type="text"
                    className={`sv-input sv-trigger-editor__cron-input${cronInvalid ? ' sv-input--error' : ''}`}
                    value={trigger.cron ?? ''}
                    onChange={(e) => updateTrigger(idx, { ...trigger, cron: e.target.value })}
                    placeholder={t('jobEditor.step3.cronHelp')}
                    aria-describedby={cronInvalid ? `cron-error-${idx}` : undefined}
                    data-testid={`trigger-cron-${idx}`}
                  />
                  {cronInvalid && (
                    <span id={`cron-error-${idx}`} className="sv-field-error" role="alert">
                      {t('jobEditor.validation.invalidCron')}
                    </span>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
