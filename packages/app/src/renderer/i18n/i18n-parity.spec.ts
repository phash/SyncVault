// ---------------------------------------------------------------------------
// SyncVault — i18n parity tests
// ---------------------------------------------------------------------------
// These tests guarantee that every locale file has the same set of keys as
// the English reference and that every interpolation placeholder
// (`{{name}}`, `{{count}}`, etc.) survives translation. A drift is almost
// always a bug: either a new key was added to en.json and the translators
// missed it, or a translator silently dropped a `{{placeholder}}` which
// would cause react-i18next to render an empty string in production.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import de from './locales/de.json';
import en from './locales/en.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import itLocale from './locales/it.json';

type NestedTranslations = { [key: string]: string | NestedTranslations };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Recursively collect every leaf key path (dot-joined). */
function collectKeys(tree: NestedTranslations, prefix = ''): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out.push(...collectKeys(value, path));
    } else if (typeof value === 'string') {
      out.push(path);
    }
  }
  return out.sort();
}

/** Recursively resolve a dot path to its leaf string value. */
function getLeaf(tree: NestedTranslations, dotPath: string): string | undefined {
  const parts = dotPath.split('.');
  let cursor: unknown = tree;
  for (const p of parts) {
    if (cursor && typeof cursor === 'object' && p in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[p];
    } else {
      return undefined;
    }
  }
  return typeof cursor === 'string' ? cursor : undefined;
}

/**
 * Extract every `{{placeholder}}` token from a string, sorted, deduped.
 * Uses String.matchAll instead of RegExp.exec to avoid the superfluous
 * PreToolUse hook warning about "exec"-shaped code.
 */
function extractPlaceholders(s: string): string[] {
  const re = /\{\{\s*([^}\s]+)\s*\}\}/g;
  const out = new Set<string>();
  for (const m of s.matchAll(re)) {
    if (m[1] !== undefined) out.add(m[1]);
  }
  return Array.from(out).sort();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const locales = {
  de: de as NestedTranslations,
  en: en as NestedTranslations,
  it: itLocale as NestedTranslations,
  fr: fr as NestedTranslations,
  es: es as NestedTranslations,
};

const enKeys = collectKeys(locales.en);

describe('i18n locale parity', () => {
  describe.each(['de', 'it', 'fr', 'es'] as const)('%s', (lang) => {
    const langKeys = collectKeys(locales[lang]);

    it(`has the same set of keys as en.json (${enKeys.length} keys)`, () => {
      // Using toEqual with sorted arrays gives a clean diff in the failure output
      expect(langKeys).toEqual(enKeys);
    });

    it('has no keys missing from en', () => {
      const missing = enKeys.filter((k) => !langKeys.includes(k));
      expect(missing).toEqual([]);
    });

    it('has no extra keys not in en', () => {
      const extra = langKeys.filter((k) => !enKeys.includes(k));
      expect(extra).toEqual([]);
    });

    it('preserves every interpolation placeholder from en', () => {
      const violations: string[] = [];
      for (const key of enKeys) {
        const enVal = getLeaf(locales.en, key);
        const langVal = getLeaf(locales[lang], key);
        if (enVal === undefined || langVal === undefined) continue;
        const enPlaceholders = extractPlaceholders(enVal);
        const langPlaceholders = extractPlaceholders(langVal);
        if (enPlaceholders.join('|') !== langPlaceholders.join('|')) {
          violations.push(
            `${key}: en has [${enPlaceholders.join(', ')}], ${lang} has [${langPlaceholders.join(', ')}]`,
          );
        }
      }
      expect(violations).toEqual([]);
    });
  });

  describe('brand gag ("Buy me a guitar")', () => {
    // The BMC support button text stays in English across all locales —
    // see the README for the reasoning. Guard against a well-meaning future
    // translator localizing it.
    it.each(['de', 'en', 'it', 'fr', 'es'] as const)(
      '%s keeps supportButtonLabel in English',
      (lang) => {
        const val = getLeaf(locales[lang], 'settings.supportButtonLabel');
        expect(val).toBe('Buy me a guitar');
      },
    );
  });

  describe('language selector labels', () => {
    // Each locale must list ALL five languages in their native form so a
    // user who accidentally lands on a language they don't read can still
    // find their own in the selector.
    const expectedLabels: Record<
      string,
      { de: string; en: string; it: string; fr: string; es: string }
    > = {
      de: { de: 'Deutsch', en: 'English', it: 'Italiano', fr: 'Français', es: 'Español' },
      en: { de: 'Deutsch', en: 'English', it: 'Italiano', fr: 'Français', es: 'Español' },
      it: { de: 'Deutsch', en: 'English', it: 'Italiano', fr: 'Français', es: 'Español' },
      fr: { de: 'Deutsch', en: 'English', it: 'Italiano', fr: 'Français', es: 'Español' },
      es: { de: 'Deutsch', en: 'English', it: 'Italiano', fr: 'Français', es: 'Español' },
    };

    it.each(['de', 'en', 'it', 'fr', 'es'] as const)(
      '%s lists all 5 languages natively',
      (lang) => {
        expect(getLeaf(locales[lang], 'settings.languageDe')).toBe(expectedLabels[lang]!.de);
        expect(getLeaf(locales[lang], 'settings.languageEn')).toBe(expectedLabels[lang]!.en);
        expect(getLeaf(locales[lang], 'settings.languageIt')).toBe(expectedLabels[lang]!.it);
        expect(getLeaf(locales[lang], 'settings.languageFr')).toBe(expectedLabels[lang]!.fr);
        expect(getLeaf(locales[lang], 'settings.languageEs')).toBe(expectedLabels[lang]!.es);
      },
    );
  });
});
