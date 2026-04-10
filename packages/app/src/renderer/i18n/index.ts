// ---------------------------------------------------------------------------
// SyncVault — i18n setup (react-i18next + i18next)
// ---------------------------------------------------------------------------
// Primary language: German (de)
// Fallback: English (en)
// Additional locales: Italian (it), French (fr), Spanish (es)
// ---------------------------------------------------------------------------

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import de from './locales/de.json';
import en from './locales/en.json';
import it from './locales/it.json';
import fr from './locales/fr.json';
import es from './locales/es.json';

export const SUPPORTED_LANGUAGES = ['de', 'en', 'it', 'fr', 'es'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

const resources = {
  de: { translation: de },
  en: { translation: en },
  it: { translation: it },
  fr: { translation: fr },
  es: { translation: es },
} as const;

void i18n.use(initReactI18next).init({
  resources,
  lng: 'de', // default language — German
  fallbackLng: 'en',
  interpolation: {
    escapeValue: false, // React handles escaping
  },
  react: {
    useSuspense: false, // avoid Suspense boundary requirement for tests
  },
});

export default i18n;
