// ---------------------------------------------------------------------------
// SyncVault — i18n setup (react-i18next + i18next)
// ---------------------------------------------------------------------------
// Primary language: German (de) — bundled STATICALLY so the first paint is
// already translated. There must never be a flash of untranslated UI (missing
// keys render as the key itself, e.g. `simpleJob.fieldFormat`).
//
// Additional locales (en, it, fr, es) are LAZY: each is its own dynamically
// imported chunk, fetched the first time the user actually selects that
// language. Bundling all five statically cost ~54 KB gzip of locale data in
// the page-load-critical entry chunk and pushed it past the 116 KB budget in
// `scripts/check-bundle-size.mjs`.
//
// The laziness is wired through i18next's own backend-plugin API instead of a
// hand-rolled loader, so EVERY caller of `i18n.changeLanguage()` gets the load
// for free. i18next's `changeLanguage()` runs `loadResources()` first and only
// then applies the new language + emits `languageChanged`, so an awaited
// `changeLanguage()` can never render against a half-populated store: until it
// resolves, React keeps rendering the previous (fully loaded) language.
//
// Call sites that switch the language at runtime:
//   - `startup-settings.ts` (remembered / system / persisted `language`)
//   - `pages/SettingsPage.tsx` → `loadSettings()` and `handleSave()`
// All three `await` the call.
// ---------------------------------------------------------------------------

import i18n, { type BackendModule, type ReadCallback } from 'i18next';
import { initReactI18next } from 'react-i18next';

import de from './locales/de.json';

export const SUPPORTED_LANGUAGES = ['de', 'en', 'it', 'fr', 'es'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

/** The one locale that ships inside the entry chunk — always available. */
export const DEFAULT_LANGUAGE: SupportedLanguage = 'de';

/**
 * The language the UI should show: the stored setting when it is one we ship,
 * else the language part of the system locale, else German. The same rule as
 * `resolveMainLocale` in the main process — tray, dialogs and the window must
 * agree, also on a fresh profile (Review 2026-11-12 #102).
 */
export function resolveUiLanguage(
  setting: string | null | undefined,
  systemLocale: string | null | undefined,
): SupportedLanguage {
  const supported = (value: string | undefined): SupportedLanguage | undefined =>
    SUPPORTED_LANGUAGES.find((lang) => lang === value);
  return (
    supported(setting ?? undefined) ??
    supported((systemLocale ?? '').toLowerCase().split(/[-_]/)[0]) ??
    DEFAULT_LANGUAGE
  );
}

/** The namespace every SyncVault key lives in (i18next's default). */
const NAMESPACE = 'translation';

type LocaleModule = { default: Record<string, unknown> };

/**
 * Lazy locale loaders. One dynamic `import()` per locale so the bundler emits
 * one chunk per language — a variable-path import would glob `de.json` back
 * into the graph as well.
 *
 * `de` is deliberately absent: it is statically imported above.
 */
const LAZY_LOCALES: Readonly<Record<string, (() => Promise<LocaleModule>) | undefined>> = {
  en: () => import('./locales/en.json'),
  it: () => import('./locales/it.json'),
  fr: () => import('./locales/fr.json'),
  es: () => import('./locales/es.json'),
};

/**
 * Minimal i18next backend that resolves a language to its lazy chunk.
 *
 * i18next only calls `read()` for a (language, namespace) pair it does not
 * already have in the store, so `de` never reaches this code.
 */
const lazyLocaleBackend: BackendModule = {
  type: 'backend',
  init: () => undefined,
  read(language: string, namespace: string, callback: ReadCallback): void {
    const load = namespace === NAMESPACE ? LAZY_LOCALES[language] : undefined;
    if (!load) {
      // Unknown language or namespace (e.g. a region variant like `en-US`,
      // which i18next probes before falling back to `en`). Report an empty
      // but successful load so i18next resolves instead of retrying.
      callback(null, {});
      return;
    }
    load().then(
      (mod) => {
        callback(null, mod.default);
      },
      (err: unknown) => {
        // A failed chunk load (corrupt install / missing asset) must not
        // wedge changeLanguage: reporting the error lets i18next finish and
        // fall back to the bundled German strings rather than showing keys.
        callback(err instanceof Error ? err : new Error(String(err)), false);
      },
    );
  },
};

void i18n
  .use(lazyLocaleBackend)
  .use(initReactI18next)
  .init({
    resources: { [DEFAULT_LANGUAGE]: { translation: de } },
    // Required whenever `resources` and a backend are combined — without it
    // i18next treats the bundled `de` as the complete resource set and never
    // asks the backend for the other four locales.
    partialBundledLanguages: true,
    lng: DEFAULT_LANGUAGE,
    // Fallback is German, not English: `de` is the authoring language and the
    // only locale guaranteed to be in memory, so falling back to it costs no
    // extra chunk load. (With `fallbackLng: 'en'` i18next would eagerly fetch
    // the English chunk on every cold start, defeating the lazy split.)
    // i18n-parity.spec.ts enforces identical key sets across all five locales,
    // so the fallback is a safety net that should never fire.
    fallbackLng: DEFAULT_LANGUAGE,
    interpolation: {
      escapeValue: false, // React handles escaping
    },
    react: {
      useSuspense: false, // avoid Suspense boundary requirement for tests
    },
  });

export default i18n;
