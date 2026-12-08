// Review 2026-11-12 #39: the mail tells a run's reason with the same words
// the app shows for its code — in every language, for every code the
// service writes on a run row.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EMAIL_LANGUAGES } from './email-strings.js';
import { EMAIL_REASONS, emailReason } from './email-reasons.js';
import { RUN_REASON_CODES } from './sync-engine-service.js';

const LOCALES = join(__dirname, '../../../app/src/renderer/i18n/locales');

function leafStrings(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string') into.add(value);
  else if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) leafStrings(v, into);
  }
  return into;
}

describe('email reasons (#39)', () => {
  it('has the same codes in every language', () => {
    const keys = Object.keys(EMAIL_REASONS.de).sort();
    for (const lang of EMAIL_LANGUAGES) {
      expect(Object.keys(EMAIL_REASONS[lang]).sort(), lang).toEqual(keys);
    }
  });

  it('covers every reason code the service writes on a run row', () => {
    for (const code of Object.values(RUN_REASON_CODES)) {
      expect(EMAIL_REASONS.de[code], code).toBeDefined();
    }
    expect(EMAIL_REASONS.de['root-unreachable']).toBeDefined();
    // Review C1/D1: written by the scheduler, not a RUN_REASON_CODES member.
    expect(EMAIL_REASONS.de['WATCH_ON_NETWORK_SHARE']).toBeDefined();
  });

  it('uses the app’s own sentences, word for word', () => {
    for (const lang of EMAIL_LANGUAGES) {
      const texts = leafStrings(JSON.parse(readFileSync(join(LOCALES, `${lang}.json`), 'utf8')));
      for (const [code, sentence] of Object.entries(EMAIL_REASONS[lang])) {
        expect(texts.has(sentence), `${lang} ${code}`).toBe(true);
      }
    }
  });

  it('knows nothing of an unknown or missing code', () => {
    expect(emailReason('de', 'SOMETHING_NEW')).toBeUndefined();
    expect(emailReason('de', null)).toBeUndefined();
    expect(emailReason('de', 'toString')).toBeUndefined();
  });
});
