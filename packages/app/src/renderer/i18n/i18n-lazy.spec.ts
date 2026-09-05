// ---------------------------------------------------------------------------
// SyncVault — lazy-locale loading guard
// ---------------------------------------------------------------------------
// German is bundled into the renderer entry chunk; en/it/fr/es are fetched on
// demand (see the header of ./index.ts for the why — bundle budget). These
// tests pin the two properties the split has to keep:
//
//   1. Only `de` is in the store before anyone switches language — if a
//      static import for another locale creeps back in, the entry chunk
//      silently grows again and `npm run check:bundle-size` goes red.
//   2. `await i18n.changeLanguage(x)` resolves only once `x` is fully in the
//      store, and the previous language stays active until then. A caller
//      that awaits therefore never renders a half-populated store — the
//      failure mode that shows raw keys like `simpleJob.fieldFormat` on
//      screen.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterAll } from 'vitest';
import i18n, { DEFAULT_LANGUAGE } from './index.js';
import fr from './locales/fr.json';
import es from './locales/es.json';

const NS = 'translation';

describe('i18n lazy locale loading', () => {
  afterAll(async () => {
    await i18n.changeLanguage(DEFAULT_LANGUAGE);
  });

  it('starts with only the default language in the store', () => {
    expect(i18n.language).toBe(DEFAULT_LANGUAGE);
    expect(i18n.hasResourceBundle(DEFAULT_LANGUAGE, NS)).toBe(true);
    for (const lang of ['en', 'it', 'fr', 'es']) {
      expect(i18n.hasResourceBundle(lang, NS)).toBe(false);
    }
  });

  it('keeps the previous language active until the chunk has loaded', async () => {
    expect(i18n.language).toBe(DEFAULT_LANGUAGE);
    const pending = i18n.changeLanguage('es');
    // Synchronously after the call the switch must NOT have happened yet —
    // otherwise React would re-render against an empty `es` bundle.
    expect(i18n.language).toBe(DEFAULT_LANGUAGE);
    await pending;
    expect(i18n.language).toBe('es');
    expect(i18n.hasResourceBundle('es', NS)).toBe(true);
    expect(i18n.t('settings.title')).toBe(es.settings.title);
  });

  it('loads a further locale on demand and translates with it', async () => {
    await i18n.changeLanguage('fr');
    expect(i18n.hasResourceBundle('fr', NS)).toBe(true);
    expect(i18n.t('settings.title')).toBe(fr.settings.title);
    expect(i18n.t('settings.languageFr')).toBe('Français');
  });

  it('never pulls the English chunk in as a fallback', async () => {
    // `fallbackLng` is `de`, not `en` — `de` is always in memory, so the
    // fallback costs no extra chunk. With `fallbackLng: 'en'` i18next would
    // load English alongside every other locale (and on every cold start),
    // which would undo most of the split.
    await i18n.changeLanguage('it');
    expect(i18n.hasResourceBundle('it', NS)).toBe(true);
    expect(i18n.hasResourceBundle('en', NS)).toBe(false);
  });
});
