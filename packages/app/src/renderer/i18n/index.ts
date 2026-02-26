// ---------------------------------------------------------------------------
// SyncVault — i18n setup (react-i18next + i18next)
// ---------------------------------------------------------------------------
// Primary language: German (de)
// Secondary language: English (en)
// ---------------------------------------------------------------------------

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import de from './locales/de.json' with { type: 'json' };
import en from './locales/en.json' with { type: 'json' };

const resources = {
  de: { translation: de },
  en: { translation: en },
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
