// The step names on the live card run against the REAL locale files through
// a real i18next instance, so a missing key shows up as the key path.
import { beforeAll, describe, expect, it } from 'vitest';
import i18next, { type TFunction } from 'i18next';
import type { WorkflowStep } from '@syncvault/core';
import de from '../i18n/locales/de.json';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import fr from '../i18n/locales/fr.json';
import itLocale from '../i18n/locales/it.json';
import { isSevenZipStep, stepLabel } from './step-label.js';

const LOCALES = { de, en, it: itLocale, fr, es } as const;
type Lang = keyof typeof LOCALES;
const LANGS: Lang[] = ['de', 'en', 'it', 'fr', 'es'];

async function realT(lng: Lang): Promise<TFunction> {
  const instance = i18next.createInstance();
  await instance.init({
    lng,
    fallbackLng: false,
    resources: { [lng]: { translation: LOCALES[lng] } },
    interpolation: { escapeValue: false },
  });
  return instance.getFixedT(lng);
}

function step(type: WorkflowStep['type'], config: Record<string, unknown> = {}): WorkflowStep {
  return { id: `${type}-1`, type, config, retryCount: 0, retryDelayMs: 0 };
}

const ALL_TYPES: Array<WorkflowStep['type']> = [
  'source',
  'copy',
  'move',
  'delete',
  'delete-condition',
  'pack',
  'filter',
  'wait',
  'destination',
  'backup',
  'retention',
];

describe('stepLabel — German', () => {
  let t: TFunction;
  beforeAll(async () => {
    t = await realT('de');
  });

  it('names a packed 7z Sicherung step with its format', () => {
    expect(stepLabel(t, step('backup', { packed: true, format: '7z' }), 'backup')).toBe(
      'Archiv packen (7z)',
    );
  });
  it('follows the executor defaults: packed unless false, 7z unless given', () => {
    expect(stepLabel(t, step('backup'), 'backup')).toBe('Archiv packen (7z)');
  });
  it('names the format the step really uses', () => {
    expect(stepLabel(t, step('backup', { format: 'zip' }), 'backup')).toBe('Archiv packen (zip)');
  });
  it('names an unpacked Sicherung', () => {
    expect(stepLabel(t, step('backup', { packed: false }), 'backup')).toBe(
      'Dateien in den Sicherungsordner kopieren',
    );
  });
  it('names a backup step generically when the workflow definition is not loaded', () => {
    expect(stepLabel(t, undefined, 'backup')).toBe('Sicherung schreiben');
  });
  it('names retention in words, not as its type', () => {
    expect(stepLabel(t, step('retention'), 'retention')).toBe('Alte Sicherungen aufräumen');
  });
  it('shows an unknown type as written rather than as a key path', () => {
    expect(stepLabel(t, undefined, 'teleport')).toBe('teleport');
  });
});

describe.each(LANGS)('stepLabel — %s', (lng) => {
  it('has a real translation for every step type', async () => {
    const t = await realT(lng);
    for (const type of ALL_TYPES) {
      const label = stepLabel(t, step(type), type);
      expect(label, type).not.toMatch(/^liveCard\./);
      expect(label, type).not.toBe('');
    }
  });
});

describe('isSevenZipStep', () => {
  it('is true only for a packed 7z backup', () => {
    expect(isSevenZipStep(step('backup', { packed: true, format: '7z' }))).toBe(true);
    expect(isSevenZipStep(step('backup'))).toBe(true);
    expect(isSevenZipStep(step('backup', { format: 'zip' }))).toBe(false);
    expect(isSevenZipStep(step('backup', { packed: false }))).toBe(false);
    expect(isSevenZipStep(step('pack', { format: '7z' }))).toBe(false);
    expect(isSevenZipStep(undefined)).toBe(false);
  });
});
