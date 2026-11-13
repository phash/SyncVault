// ---------------------------------------------------------------------------
// SyncVault — plural forms (review 2026-11-12 #173)
// ---------------------------------------------------------------------------
// "1 Jobs gefunden", "Alle 1 Stunden", "1 Dateien erfolgreich
// wiederhergestellt": every counted string had one fixed plural. i18next
// picks `key_one` / `key_other` from `count` (Intl.PluralRules) — so a
// string with `{{count}}` needs both forms, and the caller must pass the
// number as `count`, not under another name.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import i18next from 'i18next';
import type { TFunction } from 'i18next';
import de from './locales/de.json';
import en from './locales/en.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import itLocale from './locales/it.json';
import { describeSchedule } from '../utils/cron-utils.js';

type Tree = { [key: string]: string | Tree };

const LOCALES: Record<string, Tree> = { de, en, it: itLocale, fr, es };

function leaves(tree: Tree, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.push([path, value]);
    else out.push(...leaves(value, path));
  }
  return out;
}

/**
 * `{{count}}` strings that read right for every number: a count in
 * brackets or after a colon, a constant (the 500-run window), or a form
 * that already spells both ("Datei(en)").
 */
const INVARIANT = new Set([
  'dashboard.runningAnnounce',
  'logs.latestNotice',
  'logs.latestNoticeAll',
  'runLog.onlyProblems',
  'undo.selectedCount',
  'undo.reasonCount',
  'servicePairing.grantAction',
  'serviceHardening.grant',
  'photoSync.execute',
  'photoSync.failedNotice',
]);

function translator(lng: string): TFunction {
  const instance = i18next.createInstance();
  void instance.init({
    lng,
    fallbackLng: false,
    resources: { [lng]: { translation: LOCALES[lng] ?? {} } },
    interpolation: { escapeValue: false },
    initAsync: false,
  });
  return instance.t;
}

describe('every counted string has a singular and a plural form', () => {
  const deLeaves = new Map(leaves(de));
  const counted = [...deLeaves]
    .filter(([key, value]) => value.includes('{{count}}') && !/_(one|other|many)$/.test(key))
    .map(([key]) => key)
    .filter((key) => !INVARIANT.has(key));

  it('finds no counted key without _one/_other in German', () => {
    expect(counted).toEqual([]);
  });

  it.each(Object.keys(LOCALES))('%s has both forms wherever German has them', (lng) => {
    const keys = new Set(leaves(LOCALES[lng] ?? {}).map(([k]) => k));
    for (const key of deLeaves.keys()) {
      if (!key.endsWith('_one')) continue;
      const base = key.slice(0, -'_one'.length);
      expect(keys.has(`${base}_one`), `${lng}: ${base}_one`).toBe(true);
      expect(keys.has(`${base}_other`), `${lng}: ${base}_other`).toBe(true);
    }
  });
});

describe('German and English read right for one', () => {
  const tDe = translator('de');
  const tEn = translator('en');

  it.each([
    ['jobs.subtitle', '1 Job gefunden', '1 job found'],
    ['schedule.jobCount', '1 Job', '1 job'],
    ['logs.subtitle', '1 Eintrag', '1 entry'],
    [
      'undo.batchRestoreSuccess',
      '1 Datei erfolgreich wiederhergestellt.',
      '1 file restored successfully.',
    ],
  ])('%s', (key, expectedDe, expectedEn) => {
    expect(tDe(key, { count: 1 })).toBe(expectedDe);
    expect(tEn(key, { count: 1 })).toBe(expectedEn);
  });

  it('the batch confirmation counts files', () => {
    expect(tDe('undo.confirmBatchMessage', { count: 1 })).toMatch(/^1 Datei /);
    expect(tDe('undo.confirmBatchMessage', { count: 3 })).toMatch(/^3 Dateien /);
    expect(tDe('undo.confirmBatchOverwrites', { count: 1 })).toMatch(/1 vorhandene Datei /);
    expect(tDe('undo.confirmBatchOverwrites', { count: 2 })).toMatch(/2 vorhandene Dateien /);
  });

  it('the unreachable-folder notice says "1 folder" in English', () => {
    expect(tEn('servicePairing.unreachableTitle', { count: 1 })).toContain('1 folder ');
    expect(tEn('servicePairing.unreachableTitle', { count: 2 })).toContain('2 folders ');
  });

  it('a finished job reports "1 Datei"', () => {
    expect(tDe('dashboard.jobFinished', { name: 'A', duration: '3 Sek', count: 1 })).toBe(
      '"A" abgeschlossen (3 Sek, 1 Datei)',
    );
  });
});

describe('schedules with interval 1 (describeSchedule)', () => {
  const tDe = translator('de');
  const tEn = translator('en');

  it.each([
    ['hourly', 1, 'Stündlich', 'Every hour'],
    ['hourly', 3, 'Alle 3 Stunden', 'Every 3 hours'],
    ['minutely', 1, 'Jede Minute', 'Every minute'],
    ['minutely', 15, 'Alle 15 Minuten', 'Every 15 minutes'],
    ['secondly', 1, 'Jede Sekunde', 'Every second'],
  ] as const)('%s every %d', (frequency, interval, expectedDe, expectedEn) => {
    const config = { frequency, interval, time: '00:00' };
    expect(describeSchedule(config, tDe)).toBe(expectedDe);
    expect(describeSchedule(config, tEn)).toBe(expectedEn);
  });
});

// Review 2026-11-12 #139: Italian, French and Spanish have a CLDR „many“
// category (exact multiples of a million: 1 000 000, 2 000 000 …). i18next
// looks up `key_many` there, found nothing and fell back to GERMAN —
// "„Praxis“ abgeschlossen (…, 2000000 Dateien)" in a French UI.
describe('locales with a „many“ plural category', () => {
  const MANY = Object.keys(LOCALES).filter((lng) =>
    new Intl.PluralRules(lng).resolvedOptions().pluralCategories.includes('many'),
  );

  it('are Italian, French and Spanish', () => {
    expect(MANY.sort()).toEqual(['es', 'fr', 'it']);
  });

  it.each(MANY)('%s has a _many form next to every _other form', (lng) => {
    const keys = new Set(leaves(LOCALES[lng] ?? {}).map(([k]) => k));
    const missing = [...keys]
      .filter((k) => k.endsWith('_other'))
      .map((k) => `${k.slice(0, -'_other'.length)}_many`)
      .filter((k) => !keys.has(k));
    expect(missing).toEqual([]);
  });

  it.each(MANY)('%s never shows German for a count of one million', (lng) => {
    const instance = i18next.createInstance();
    void instance.init({
      lng,
      fallbackLng: 'de',
      resources: { [lng]: { translation: LOCALES[lng] ?? {} }, de: { translation: de } },
      interpolation: { escapeValue: false },
      initAsync: false,
    });
    const tDe = translator('de');
    const vars = { name: 'X', duration: '1 s', count: 2_000_000 };
    const bases = leaves(LOCALES[lng] ?? {})
      .map(([k]) => k)
      .filter((k) => k.endsWith('_other'))
      .map((k) => k.slice(0, -'_other'.length));
    expect(bases.length).toBeGreaterThan(10);
    const german = bases.filter((base) => instance.t(base, vars) === tDe(base, vars));
    expect(german).toEqual([]);
  });
});
