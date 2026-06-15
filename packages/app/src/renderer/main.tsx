import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { NavigationProvider } from './context/NavigationContext.js';
import { WebSocketProvider } from './context/WebSocketContext.js';
import i18n, { SUPPORTED_LANGUAGES } from './i18n/index.js';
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
      await i18n.changeLanguage(lang);
    }
  } catch {
    // Fail silently — default language (de) is fine as fallback
  }
}

/** Render the fatal "service failed to start" screen (replaces the splash). */
function renderServiceFailure(message: string): void {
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
  msg.textContent = message;

  wrapper.appendChild(heading);
  wrapper.appendChild(msg);
  document.body.appendChild(wrapper);
}

function mountApp(): void {
  const container = document.getElementById('root');
  if (!container) throw new Error('Root element not found');

  const root = createRoot(container);
  root.render(
    <React.StrictMode>
      <WebSocketProvider>
        <NavigationProvider>
          <App />
        </NavigationProvider>
      </WebSocketProvider>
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

async function bootstrap(): Promise<void> {
  // START-02: do NOT serialize the first paint behind the full service boot
  // plus an extra /api/settings round-trip. Mount React immediately with the
  // default locale (the splash is still visible), and run waitReady() +
  // applySavedLanguage() CONCURRENTLY in the background. The language is
  // applied post-mount via i18n.changeLanguage (which re-renders), and the
  // settings fetch already tolerates a not-yet-ready service (falls back to de).

  // Kick off the service-readiness check and the language load in parallel.
  const readyPromise = Promise.resolve(window.syncvault?.service?.waitReady?.()).catch(
    (err: unknown) => {
      console.error('Service readiness check failed:', err);
      // Continue anyway — the WS reconnect loop handles late-starting services.
      return { success: true };
    },
  );
  // applySavedLanguage tolerates a not-yet-ready service; run it concurrently.
  void applySavedLanguage();

  // Mount the React tree right away — no awaiting the service first.
  mountApp();

  // If the service ultimately reports a hard failure, replace the UI with the
  // fatal error screen (matches the previous behaviour, just no longer
  // blocking first paint).
  const result = await readyPromise;
  if (result && !result.success) {
    const message = 'error' in result && result.error ? String(result.error) : 'Unbekannter Fehler';
    renderServiceFailure(message);
  }
}

void bootstrap();
