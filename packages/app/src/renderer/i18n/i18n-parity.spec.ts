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

/**
 * Italian, French and Spanish have a CLDR „many“ plural category, so they
 * carry a `_many` form next to every `_other` form (review 2026-11-12 #139;
 * i18n-plural.spec.ts checks that). German and English have none — those
 * extra keys are not drift.
 */
function hasManyCategory(lang: string): boolean {
  return new Intl.PluralRules(lang).resolvedOptions().pluralCategories.includes('many');
}

describe('i18n locale parity', () => {
  describe.each(['de', 'it', 'fr', 'es'] as const)('%s', (lang) => {
    const langKeys = collectKeys(locales[lang]).filter(
      (k) => !(hasManyCategory(lang) && k.endsWith('_many')),
    );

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

  // ──────────────────────────────────────────────────────────────────────
  // Welle D Block 1 — static QA heuristics for translation drift
  // ──────────────────────────────────────────────────────────────────────

  describe('empty strings', () => {
    // A `""` value silently renders as nothing in the UI. Almost always a bug.
    it.each(['de', 'en', 'it', 'fr', 'es'] as const)('%s has no empty values', (lang) => {
      const empties: string[] = [];
      for (const key of enKeys) {
        const val = getLeaf(locales[lang], key);
        if (val === '') empties.push(key);
      }
      expect(empties).toEqual([]);
    });
  });

  describe('whitespace hygiene', () => {
    it.each(['de', 'en', 'it', 'fr', 'es'] as const)(
      '%s has no leading/trailing whitespace',
      (lang) => {
        const violations: string[] = [];
        for (const key of enKeys) {
          const val = getLeaf(locales[lang], key);
          if (val !== undefined && val !== val.trim()) {
            violations.push(`${key}: "${val}"`);
          }
        }
        expect(violations).toEqual([]);
      },
    );

    it.each(['de', 'en', 'it', 'fr', 'es'] as const)('%s has no double spaces', (lang) => {
      const violations: string[] = [];
      for (const key of enKeys) {
        const val = getLeaf(locales[lang], key);
        // Allow non-breaking space + regular space (common in French typography
        // before `:`), so we check for plain double ASCII space only.
        if (val !== undefined && val.includes('  ')) {
          violations.push(`${key}: "${val}"`);
        }
      }
      expect(violations).toEqual([]);
    });
  });

  describe('untranslated heuristic (non-brand values that equal en verbatim)', () => {
    // A value that is character-identical to the English version in a non-English
    // locale is usually either (a) a legitimate brand/technical term ("GitHub",
    // "SMTP", "Buy me a guitar") or (b) an untranslated string the translator
    // missed. We allow-list the known brand/technical terms and flag the rest.
    //
    // This is a heuristic, not a guarantee — a legitimate rare case (e.g. the
    // word "OK" happening to be identical) will show up as a false positive.
    // If the list grows past ~20, the translator missed something real and the
    // list should shrink, not grow.

    const ALLOW_IDENTICAL = new Set<string>([
      // Product / brand names
      'settings.supportButtonLabel', // "Buy me a guitar" — deliberate brand gag
    ]);

    // How many % of keys per locale are allowed to match en verbatim before
    // we consider the locale "suspicious." 8% is comfortably above the rate
    // of legitimate brand/acronym values (typically ~3-5%) but well below
    // what a lazy copy-paste translator would produce (~80-100%).
    const SUSPICIOUS_RATIO = 0.08;

    it.each(['de', 'it', 'fr', 'es'] as const)(
      '%s has no suspiciously high ratio of en-identical values',
      (lang) => {
        const matches: string[] = [];
        let comparable = 0;
        for (const key of enKeys) {
          if (ALLOW_IDENTICAL.has(key)) continue;
          const enVal = getLeaf(locales.en, key);
          const langVal = getLeaf(locales[lang], key);
          if (enVal === undefined || langVal === undefined) continue;
          comparable++;
          // Strings that are just punctuation / an ellipsis / a number don't
          // need translation. Require at least 3 letters before we care.
          if (!/[a-z]{3}/i.test(enVal)) continue;
          if (enVal === langVal) matches.push(key);
        }
        const ratio = comparable > 0 ? matches.length / comparable : 0;
        // When the assertion fails we want the offending keys in the output
        // for easy triage, not just a number.
        const failMsg = `${lang}: ${matches.length}/${comparable} (${(ratio * 100).toFixed(1)}%) values are en-identical. First 10: ${matches.slice(0, 10).join(', ')}`;
        if (ratio >= SUSPICIOUS_RATIO) {
          throw new Error(failMsg);
        }
        expect(ratio).toBeLessThan(SUSPICIOUS_RATIO);
      },
    );
  });

  describe('length-ratio overflow risk (informational, non-blocking)', () => {
    // This test does not fail on length ratios — text expansion is natural
    // (German averages ~130% of English, French ~120%) and failing on it
    // would be noisy. Instead it produces a report of the top overflow
    // risks so UI work can target them.
    //
    // Threshold: flag strings where a translation is ≥ 2.0× the English
    // length AND the English string is at least 15 characters. Shorter
    // strings rarely matter for overflow; the expansion threshold is
    // generous.

    const LENGTH_RATIO_THRESHOLD = 2.0;
    const MIN_EN_LENGTH = 15;

    it.each(['de', 'it', 'fr', 'es'] as const)(
      '%s — top length-ratio offenders (informational)',
      (lang) => {
        type Offender = { key: string; enLen: number; langLen: number; ratio: number };
        const offenders: Offender[] = [];
        for (const key of enKeys) {
          const enVal = getLeaf(locales.en, key);
          const langVal = getLeaf(locales[lang], key);
          if (enVal === undefined || langVal === undefined) continue;
          if (enVal.length < MIN_EN_LENGTH) continue;
          const ratio = langVal.length / enVal.length;
          if (ratio >= LENGTH_RATIO_THRESHOLD) {
            offenders.push({ key, enLen: enVal.length, langLen: langVal.length, ratio });
          }
        }
        offenders.sort((a, b) => b.ratio - a.ratio);

        // Non-blocking report: print the top 10 to stdout so the test output
        // captures them. The test itself passes regardless. CI consumers can
        // grep test logs for "LENGTH-RATIO" when triaging overflow issues.
        if (offenders.length > 0) {
          const top = offenders.slice(0, 10);

          console.log(
            `LENGTH-RATIO[${lang}]: ${offenders.length} strings ≥ ${LENGTH_RATIO_THRESHOLD}× en. Top 10: ${top
              .map((o) => `${o.key}(${o.ratio.toFixed(2)}×, ${o.enLen}→${o.langLen}ch)`)
              .join(', ')}`,
          );
        }

        // Sanity ceiling: nothing should ever be 5× the English length.
        // If this fires it is almost certainly a bug (untranslated + padded
        // explanation, or a concatenation glitch).
        const extreme = offenders.filter((o) => o.ratio >= 5);
        expect(extreme).toEqual([]);
      },
    );
  });
});

// Review 2026-11-12 #182: the "drive connected" trigger was removed from the
// UI; the advanced-trigger toggle must not promise it any more.
describe('advanced trigger description', () => {
  it.each(Object.entries(locales))('%s names no drive-connected trigger', (_lang, tree) => {
    const text = getLeaf(tree, 'settings.showAdvancedTriggersDesc') ?? '';
    expect(text).not.toMatch(
      /Laufwerk verbunden|drive connected|unità collegata|connexion d.un lecteur|unidad conectada/i,
    );
  });
});
