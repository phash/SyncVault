// ---------------------------------------------------------------------------
// SyncVault — step names in words (0.10.4 §B.2)
// ---------------------------------------------------------------------------
// The live card used to name a step by its raw type ("backup"). These are the
// words a person reads instead: "Archiv packen (7z)", "Alte Sicherungen
// aufräumen". The backup step's defaults mirror the executor's: packed unless
// `packed: false`, format 7z unless given.
// ---------------------------------------------------------------------------

import type { TFunction } from 'i18next';
import type { WorkflowStep } from '@syncvault/core';

const STEP_KEYS: Record<string, string> = {
  source: 'liveCard.step.source',
  copy: 'liveCard.step.copy',
  move: 'liveCard.step.move',
  delete: 'liveCard.step.delete',
  'delete-condition': 'liveCard.step.deleteCondition',
  pack: 'liveCard.step.pack',
  filter: 'liveCard.step.filter',
  wait: 'liveCard.step.wait',
  destination: 'liveCard.step.destination',
  retention: 'liveCard.step.retention',
};

function formatOf(step: WorkflowStep): string {
  const format = step.config['format'];
  return typeof format === 'string' ? format : '7z';
}

/** True for the step that packs with 7-Zip — the one that can go quiet on one huge file while working. */
export function isSevenZipStep(step: WorkflowStep | undefined): boolean {
  return step?.type === 'backup' && step.config['packed'] !== false && formatOf(step) === '7z';
}

/**
 * The step's name in the user's language. `step` is the workflow definition
 * when the card has it; without it a backup step gets a generic name rather
 * than a guessed format.
 */
export function stepLabel(t: TFunction, step: WorkflowStep | undefined, stepType: string): string {
  const type = step?.type ?? stepType;
  if (type === 'backup' && step !== undefined) {
    return stepLabelOf(t, type, {
      packed: step.config['packed'] !== false,
      format: formatOf(step),
    });
  }
  return stepLabelOf(t, type, {});
}

/**
 * Review 2026-11-12 #58: the same words from the values a run log row
 * stores — the step type and, for a backup, whether it packs and how.
 */
export function stepLabelOf(
  t: TFunction,
  type: string,
  backup: { packed?: boolean; format?: string },
): string {
  if (type === 'backup') {
    if (backup.packed === undefined) return t('liveCard.step.backup');
    return backup.packed
      ? t('liveCard.step.backupPacked', { format: backup.format ?? '7z' })
      : t('liveCard.step.backupUnpacked');
  }
  const key = STEP_KEYS[type];
  // A type this app does not know (a newer service) shows as written, not as a key path.
  return key === undefined ? type : t(key);
}
