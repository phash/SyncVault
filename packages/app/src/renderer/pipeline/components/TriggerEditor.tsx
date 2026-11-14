// ---------------------------------------------------------------------------
// SyncVault — Trigger Editor
// ---------------------------------------------------------------------------
// Allows users to add/remove triggers (manual, schedule, file-watcher, etc.)
// and configure cron expressions for scheduled triggers.
// ---------------------------------------------------------------------------

import React from 'react';
import { useTranslation } from 'react-i18next';
import { TriggerType } from '@syncvault/core';
import type { PipelineMetadata } from '../types.js';
import { DEFAULT_SCHEDULE_CRON } from '../types.js';
import { SchedulePicker } from '../../components/SchedulePicker.js';
import { usePipelineSettings } from '../../hooks/usePipelineSettings.js';
import { getValidTriggerEvents } from '../node-registry.js';

type Trigger = PipelineMetadata['triggers'][number];

const TRIGGER_TYPES: TriggerType[] = [
  TriggerType.Manual,
  TriggerType.Schedule,
  TriggerType.FileWatcher,
  TriggerType.FileAdded,
  TriggerType.FileDeleted,
  // DriveConnect intentionally absent: the trigger never fired anything
  // (owner decision — dead features are removed from the UI).
  TriggerType.SystemStart,
];

/**
 * Review 2026-11-12 (3) #78: a trigger the editor does not offer (the
 * shutdown trigger, set over the API, the CLI or an import) still shows as
 * itself in its own row — never as the first option, which a save then
 * stored instead.
 */
function optionsForRow(visible: TriggerType[], current: string): TriggerType[] {
  if (visible.some((tt) => String(tt) === current)) return visible;
  const stored = Object.values(TriggerType).find((tt) => String(tt) === current);
  return stored === undefined ? visible : [...visible, stored];
}

const ADVANCED_TRIGGERS = new Set<TriggerType>([
  TriggerType.FileAdded,
  TriggerType.FileDeleted,
  TriggerType.SystemStart,
]);

export interface TriggerEditorProps {
  triggers: Trigger[];
  onChange: (triggers: Trigger[]) => void;
  /** Action types present in the pipeline, used to filter file-watcher sub-events. */
  actionTypes?: string[];
}

export function TriggerEditor({
  triggers,
  onChange,
  actionTypes,
}: TriggerEditorProps): React.JSX.Element {
  const { t } = useTranslation();
  const { showAdvancedTriggers } = usePipelineSettings();
  const validFileWatcherEvents = getValidTriggerEvents(actionTypes ?? []);

  // Map file-watcher trigger types to their event equivalents for filtering
  const FILE_WATCHER_EVENT_MAP: Partial<Record<TriggerType, string>> = {
    [TriggerType.FileWatcher]: 'on-change',
    [TriggerType.FileAdded]: 'on-create',
    [TriggerType.FileDeleted]: 'on-delete',
  };

  const visibleTriggers = (
    showAdvancedTriggers ? TRIGGER_TYPES : TRIGGER_TYPES.filter((tt) => !ADVANCED_TRIGGERS.has(tt))
  ).filter((tt) => {
    const eventKey = FILE_WATCHER_EVENT_MAP[tt];
    // Non-file-watcher triggers are always shown
    if (!eventKey) return true;
    // File-watcher triggers are only shown if the event is valid for current actions
    return validFileWatcherEvents.includes(eventKey);
  });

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
                  onChange={(e) =>
                    updateTrigger(
                      idx,
                      e.target.value === 'schedule'
                        ? { type: 'schedule', cron: trigger.cron ?? DEFAULT_SCHEDULE_CRON }
                        : { type: e.target.value },
                    )
                  }
                  data-testid={`trigger-type-${idx}`}
                >
                  {optionsForRow(visibleTriggers, trigger.type).map((type) => (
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
                  <SchedulePicker
                    cron={trigger.cron ?? DEFAULT_SCHEDULE_CRON}
                    onChange={(cron) => updateTrigger(idx, { ...trigger, cron })}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
