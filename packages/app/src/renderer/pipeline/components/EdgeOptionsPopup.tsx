// ---------------------------------------------------------------------------
// SyncVault — EdgeOptionsPopup
// ---------------------------------------------------------------------------
// Condition and trigger of one pipeline edge. Review 2026-11-12 (2) #171: a
// modal dialog — the focus moves in, Tab stays inside, Escape closes — and
// the current choices are pressed buttons, not a colour.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useDialogFocus } from '../../components/ui/useDialogFocus.js';
import type { EdgeCondition, EdgeTrigger } from '../types.js';

/** The trigger types an edge can carry; '' is "no trigger". */
export type EdgeTriggerChoice = '' | 'manual' | 'schedule' | 'file-watcher';

export interface EdgeOptionsPopupProps {
  condition: EdgeCondition;
  trigger: EdgeTrigger | undefined;
  onConditionChange: (condition: EdgeCondition) => void;
  onTriggerChange: (type: EdgeTriggerChoice) => void;
  onClose: () => void;
}

const CONDITIONS: readonly EdgeCondition[] = ['always', 'on-success', 'on-failure'];

export function EdgeOptionsPopup({
  condition,
  trigger,
  onConditionChange,
  onTriggerChange,
  onClose,
}: EdgeOptionsPopupProps): React.JSX.Element {
  const { t } = useTranslation();
  const popupRef = useRef<HTMLDivElement>(null);
  useDialogFocus(popupRef, { active: true, onEscape: onClose });
  useEffect(() => {
    popupRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
  }, []);

  const triggerChoices: ReadonlyArray<{ type: EdgeTriggerChoice; label: string }> = [
    { type: '', label: t('trigger.noTriggerOnEdge', 'Kein Trigger') },
    { type: 'manual', label: t('trigger.manual') },
    { type: 'schedule', label: t('trigger.schedule') },
    { type: 'file-watcher', label: t('trigger.file-watcher') },
  ];
  const currentTrigger = trigger?.type ?? '';

  return (
    <div
      className="sv-edge-condition-selector"
      role="dialog"
      aria-modal="true"
      aria-label={t('pipeline.config.edgeCondition')}
    >
      <div className="sv-edge-condition-selector__backdrop" onClick={onClose} aria-hidden="true" />
      <div className="sv-edge-condition-selector__popup" ref={popupRef}>
        <p className="sv-edge-condition-selector__title">{t('pipeline.config.edgeCondition')}</p>
        {CONDITIONS.map((cond) => (
          <button
            key={cond}
            type="button"
            aria-pressed={condition === cond}
            className={`sv-btn sv-btn--ghost sv-edge-condition-selector__option sv-edge-condition-selector__option--${cond}${condition === cond ? ' sv-edge-condition-selector__option--active' : ''}`}
            onClick={() => onConditionChange(cond)}
          >
            {cond === 'always' && t('pipeline.config.edgeConditionAlways')}
            {cond === 'on-success' && `✓ ${t('pipeline.config.edgeConditionOnSuccess')}`}
            {cond === 'on-failure' && `✗ ${t('pipeline.config.edgeConditionOnFailure')}`}
          </button>
        ))}

        <hr
          style={{
            border: 'none',
            borderTop: '1px solid var(--sv-border-subtle)',
            margin: '8px 0',
          }}
        />
        <p className="sv-edge-condition-selector__title">{t('trigger.title')}</p>
        {triggerChoices.map((opt) => (
          <button
            key={opt.type}
            type="button"
            aria-pressed={currentTrigger === opt.type}
            className={`sv-btn sv-btn--ghost sv-edge-condition-selector__option${currentTrigger === opt.type ? ' sv-edge-condition-selector__option--active' : ''}`}
            onClick={() => onTriggerChange(opt.type)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}
