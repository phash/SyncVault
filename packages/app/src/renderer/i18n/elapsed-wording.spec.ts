// ---------------------------------------------------------------------------
// SyncVault — the live card's run time reads as a duration (review 2026-11-12 #167)
// ---------------------------------------------------------------------------
// formatElapsed gives a stopwatch value ("02:14", "1:02:14"). Behind "Läuft
// seit" / "En cours depuis" that reads as a time of day: a 02:00 Sicherung
// said "Läuft seit 02:14" at 02:02. The label names a duration instead.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import de from './locales/de.json';
import en from './locales/en.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import itLocale from './locales/it.json';
import { formatElapsed } from '../components/WorkflowLiveStatus.js';

const elapsed = formatElapsed(134_000);

function fill(template: string): string {
  return template
    .replace('{{elapsed}}', elapsed)
    .replace('{{index}}', '3')
    .replace('{{total}}', '4')
    .replace('{{step}}', 'Archiv packen');
}

/** Words that, before a clock-shaped value, read as "since <time of day>". */
const POINT_IN_TIME = [
  ['de', de, /seit \d/],
  ['fr', fr, /depuis \d/],
  ['es', es, /desde (hace )?\d/],
  ['it', itLocale, /\bda \d/],
  ['en', en, /since \d/],
] as const;

describe('live card run time wording (#167)', () => {
  for (const [code, locale, pointInTime] of POINT_IN_TIME) {
    it(`${code}: the run time is not phrased as a point in time`, () => {
      const { elapsed: a, elapsedStep: b, elapsedStepNoIndex: c } = locale.liveCard;
      for (const text of [a, b, c]) {
        expect(fill(text)).toContain(elapsed);
        expect(fill(text)).not.toMatch(pointInTime);
      }
    });
  }

  it('de: says "Laufzeit 02:14"', () => {
    expect(fill(de.liveCard.elapsed)).toBe('Laufzeit 02:14');
  });
});
