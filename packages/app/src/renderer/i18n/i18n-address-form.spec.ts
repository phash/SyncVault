// ---------------------------------------------------------------------------
// German texts address the user as "Sie" (review 2026-11-12 #99)
// ---------------------------------------------------------------------------
// The first-run path switched between "Sie" (empty states, settings) and
// "du" (job builder, pairing, AI assistant). The app speaks "Sie".

import { describe, it, expect } from 'vitest';
import de from './locales/de.json';
import { MAIN_STRINGS } from '../../main/main-i18n';
import { SERVICE_FAILURE_TEXT } from '../service-failure-text';

function values(node: unknown, path = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[path, node]];
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => values(v, path ? `${path}.${k}` : k));
}

const DU_FORM =
  /\b(du|dich|dir|dein|deine|deinen|deinem|deiner|deines)\b|\bBitte gib\b|\bversuche es\b|\bBeende\b|\bPrüfe\b|\bWähle\b|\bEntferne\b|\bErstelle\b/i;

// Review 2026-11-12 #174: imperatives of the error paths. Case-sensitive,
// so a first-person "wenn ich es manuell starte" is not one of them.
const DU_IMPERATIVE =
  /\bStarte\b|\bstarte (SyncVault|den|die|das)\b|\bMelde\b|\b[Rr]ichte (den|die|das)\b|\bWarte\b|\bbrich\b|\bStelle die\b|\bAktualisiere\b/;

function isDuForm(text: string): boolean {
  return DU_FORM.test(text) || DU_IMPERATIVE.test(text);
}

describe('German address form', () => {
  it('uses "Sie", never "du"', () => {
    const offenders = values(de)
      // `{{dir}}` and the like are placeholders, not words.
      .map(([key, text]) => [key, text.replace(/\{\{[^}]*\}\}/g, '')] as const)
      .filter(([, text]) => isDuForm(text))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });

  // Review 2026-11-12 #174: the error paths — native message boxes of the
  // main process and the fatal start screen — still said "du".
  it.each([
    ['the main-process texts', MAIN_STRINGS.de],
    ['the service failure screen', SERVICE_FAILURE_TEXT.de],
  ])('%s use "Sie", never "du"', (_label, table) => {
    const offenders = values(table)
      .map(([key, text]) => [key, text.replace(/\{[^}]*\}/g, '')] as const)
      .filter(([, text]) => isDuForm(text))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });
});
