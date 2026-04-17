import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { NavigationProvider } from './context/NavigationContext.js';
import i18n, { SUPPORTED_LANGUAGES } from './i18n/index.js';
import type { SupportedLanguage } from './i18n/index.js';
import './styles/global.css';

/** Load the persisted language from the service DB and apply it to i18n. */
async function applySavedLanguage(): Promise<void> {
  try {
    const token = (await window.syncvault?.service?.getAuthToken?.()) ?? '';
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch('http://localhost:7432/api/settings', { headers });
    if (!res.ok) return;
    const json = (await res.json()) as Record<string, unknown>;
    const settings = (json && typeof json === 'object' && 'data' in json ? json.data : json) as
      | Record<string, string>
      | undefined;
    const lang = settings?.['language'];
    if (
      lang &&
      (SUPPORTED_LANGUAGES as readonly string[]).includes(lang) &&
      lang !== i18n.language
    ) {
      await i18n.changeLanguage(lang as SupportedLanguage);
    }
  } catch {
    // Fail silently — default language (de) is fine as fallback
  }
}

async function bootstrap(): Promise<void> {
  // Wait for the embedded service to be ready before mounting the React app.
  // This keeps the splash screen visible until the service is listening,
  // but does not delay the Electron window from opening.
  try {
    const result = await window.syncvault?.service?.waitReady?.();
    if (result && !result.success) {
      // Service failed — remove the splash (fixed z-index: 9999 in index.html)
      // so the error UI is actually visible, then show a minimal error message.
      const failureSplash = document.getElementById('splash');
      if (failureSplash) failureSplash.remove();

      const wrapper = document.createElement('div');
      wrapper.setAttribute('role', 'alert');
      wrapper.style.cssText =
        'padding: 2rem; color: #fff; font-family: sans-serif; background: #151921; min-height: 100vh;';

      const heading = document.createElement('h1');
      heading.style.marginBottom = '1rem';
      heading.textContent = 'SyncVault konnte den Service nicht starten';

      const msg = document.createElement('p');
      msg.textContent = result.error ?? 'Unbekannter Fehler';

      wrapper.appendChild(heading);
      wrapper.appendChild(msg);
      document.body.appendChild(wrapper);
      return;
    }
  } catch (err) {
    console.error('Service readiness check failed:', err);
    // Continue anyway — the WS reconnect loop will handle late-starting services
  }

  // Apply persisted language before React mounts so the first render is in
  // the user's chosen language (not always the default 'de').
  await applySavedLanguage();

  const container = document.getElementById('root');
  if (!container) throw new Error('Root element not found');

  const root = createRoot(container);
  root.render(
    <React.StrictMode>
      <NavigationProvider>
        <App />
      </NavigationProvider>
    </React.StrictMode>,
  );

  // Remove splash screen after React mounts
  const splash = document.getElementById('splash');
  if (splash) {
    requestAnimationFrame(() => {
      splash.style.opacity = '0';
      splash.style.transition = 'opacity 0.3s ease';
      setTimeout(() => splash.remove(), 300);
    });
  }
}

void bootstrap();
