// ---------------------------------------------------------------------------
// SyncVault Showcase — Entry Point
// ---------------------------------------------------------------------------
// 1. Install mocks (fetch, WebSocket, window.syncvault)
// 2. Set up i18n with German translations
// 3. Import all CSS
// 4. Mount the showcase app
// ---------------------------------------------------------------------------

// Step 1: Install mocks — MUST be first
import './mock-fetch';

// Step 2: i18n setup
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import de from '../../packages/app/src/renderer/i18n/locales/de.json';
import en from '../../packages/app/src/renderer/i18n/locales/en.json';

i18n.use(initReactI18next).init({
  resources: {
    de: { translation: de },
    en: { translation: en },
  },
  lng: 'de',
  fallbackLng: 'en',
  interpolation: {
    escapeValue: false,
  },
  react: {
    useSuspense: false,
  },
});

// Step 3: Import CSS
import '../../packages/app/src/renderer/styles/tokens.css';
import '../../packages/app/src/renderer/styles/global.css';
import '../../packages/app/src/renderer/styles/components.css';

// Step 4: Mount app
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ShowcaseApp } from './ShowcaseApp';

const root = document.getElementById('root');
if (root) {
  createRoot(root).render(
    <React.StrictMode>
      <ShowcaseApp />
    </React.StrictMode>,
  );
}
