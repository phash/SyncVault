// ---------------------------------------------------------------------------
// SyncVault — EdgeOptionsPopup
// ---------------------------------------------------------------------------
// Condition of one pipeline edge. Review 2026-11-12 (2) #171: a modal
// dialog — the focus moves in, Tab stays inside, Escape closes — and the
// current choice is a pressed button, not a colour. Review 2026-11-12 (3)
// #79: no trigger here — the engine has none per edge, and one set here was
// folded into a whole-workflow schedule.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useDialogFocus } from '../../components/ui/useDialogFocus.js';
import type { EdgeCondition } from '../types.js';

export interface EdgeOptionsPopupProps {
  condition: EdgeCondition;
  onConditionChange: (condition: EdgeCondition) => void;
  onClose: () => void;
}

const CONDITIONS: readonly EdgeCondition[] = ['always', 'on-success', 'on-failure'];

export function EdgeOptionsPopup({
  condition,
  onConditionChange,
  onClose,
}: EdgeOptionsPopupProps): React.JSX.Element {
  const { t } = useTranslation();
  const popupRef = useRef<HTMLDivElement>(null);
  useDialogFocus(popupRef, { active: true, onEscape: onClose });
  useEffect(() => {
    popupRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
  }, []);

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
      </div>
    </div>
  );
}
