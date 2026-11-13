// ---------------------------------------------------------------------------
// SyncVault — main-process string table tests (APP-29)
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import { MAIN_STRINGS, mt, resolveMainLocale, setMainLocaleProvider } from './main-i18n.js';

describe('resolveMainLocale', () => {
  it('prefers the persisted language setting', () => {
    expect(resolveMainLocale('fr', 'de-DE')).toBe('fr');
  });

  it('falls back to the OS locale, region stripped', () => {
    expect(resolveMainLocale(null, 'it-IT')).toBe('it');
    expect(resolveMainLocale(undefined, 'es')).toBe('es');
  });

  it('ignores an unsupported setting and an unsupported OS locale → German', () => {
    expect(resolveMainLocale('xx', 'ja-JP')).toBe('de');
  });
});

describe('mt', () => {
  afterEach(() => setMainLocaleProvider(() => 'de'));

  it('translates in the provider language and interpolates', () => {
    setMainLocaleProvider(() => 'en');
    expect(mt('tray.quit')).toBe('Quit');
    expect(mt('confirm.quitMessageMany', { count: 2 })).toContain('2');
  });

  it('uses German when the provider throws', () => {
    setMainLocaleProvider(() => {
      throw new Error('db closed');
    });
    expect(mt('tray.quit')).toBe('Beenden');
  });

  it('has every key in all five locales, non-empty', () => {
    const de = Object.keys(MAIN_STRINGS.de).sort();
    for (const lang of ['en', 'it', 'fr', 'es'] as const) {
      expect(Object.keys(MAIN_STRINGS[lang]).sort()).toEqual(de);
      for (const v of Object.values(MAIN_STRINGS[lang])) expect(v.length).toBeGreaterThan(0);
    }
  });

  // Review 2026-11-12 #133
  it('the install confirmation says a Sicherung in progress is discarded, like the quit one', () => {
    expect(MAIN_STRINGS.de['confirm.installDetail']).toContain('verworfen');
    expect(MAIN_STRINGS.en['confirm.installDetail']).toContain('discarded');
    for (const lang of ['de', 'en', 'it', 'fr', 'es'] as const) {
      const strings = MAIN_STRINGS[lang];
      expect(strings['confirm.installDetail']).toContain(strings['confirm.quitDetail']);
    }
  });

  it('uses no "(en)" / "(s)" / "/i" plural hacks in any locale', () => {
    for (const lang of ['de', 'en', 'it', 'fr', 'es'] as const) {
      for (const v of Object.values(MAIN_STRINGS[lang])) {
        expect(v).not.toMatch(/\((en|s|i|es)\)|\/i\b/);
      }
    }
  });
});
