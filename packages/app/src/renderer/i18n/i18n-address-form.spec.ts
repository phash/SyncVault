// ---------------------------------------------------------------------------
// German texts address the user as "Sie" (review 2026-11-12 #99)
// ---------------------------------------------------------------------------
// The first-run path switched between "Sie" (empty states, settings) and
// "du" (job builder, pairing, AI assistant). The app speaks "Sie".

import { describe, it, expect } from 'vitest';
import de from './locales/de.json';

function values(node: unknown, path = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[path, node]];
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) => values(v, path ? `${path}.${k}` : k));
}

const DU_FORM =
  /\b(du|dich|dir|dein|deine|deinen|deinem|deiner|deines)\b|\bBitte gib\b|\bversuche es\b|\bBeende\b|\bPrüfe\b|\bWähle\b|\bEntferne\b|\bErstelle\b/i;

describe('German address form', () => {
  it('uses "Sie", never "du"', () => {
    const offenders = values(de)
      // `{{dir}}` and the like are placeholders, not words.
      .map(([key, text]) => [key, text.replace(/\{\{[^}]*\}\}/g, '')] as const)
      .filter(([, text]) => DU_FORM.test(text))
      .map(([key]) => key);
    expect(offenders).toEqual([]);
  });
});
