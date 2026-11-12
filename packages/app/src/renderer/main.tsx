import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { NavigationProvider } from './context/NavigationContext.js';
import { WebSocketProvider } from './context/WebSocketContext.js';
import i18n, { SUPPORTED_LANGUAGES } from './i18n/index.js';
import { serviceFailureText } from './service-failure-text.js';
import { showSlowStartNotice, watchSlowStart } from './slow-start.js';
import { applyTheme, isThemeSetting } from './utils/theme.js';
import { SERVICE_BASE_URL } from '../shared/service-endpoint.js';
import './styles/global.css';

/**
 * Load the persisted language AND theme (APP-17) from the service DB and
 * apply them before the first paint of the app.
 */
async function applySavedLanguage(): Promise<void> {
  try {
    const token = (await window.syncvault?.service?.getAuthToken?.()) ?? '';
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${SERVICE_BASE_URL}/api/settings`, { headers });
    if (!res.ok) return;
    const json = (await res.json()) as Record<string, unknown>;
    const settings = (json && typeof json === 'object' && 'data' in json ? json.data : json) as
      | Record<string, string>
      | undefined;
    const theme = settings?.['theme'];
    applyTheme(isThemeSetting(theme) ? theme : 'system');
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

/** APP-29: localized text for the fatal screen (i18n may not be loaded). */
function failureText(): ReturnType<typeof serviceFailureText> {
  return serviceFailureText([i18n.language, navigator.language]);
}

/** Render the fatal "service failed to start" screen (replaces the splash). */
function renderServiceFailure(message: string): void {
  const text = failureText();
  document.documentElement.lang = i18n.language || navigator.language || 'de';
  const failureSplash = document.getElementById('splash');
  if (failureSplash) failureSplash.remove();

  const wrapper = document.createElement('div');
  wrapper.setAttribute('role', 'alert');
  wrapper.style.cssText =
    'padding: 2rem; color: #fff; font-family: sans-serif; background: #151921; min-height: 100vh;';

  const heading = document.createElement('h1');
  heading.style.marginBottom = '1rem';
  heading.textContent = text.title;

  const msg = document.createElement('p');
  msg.textContent = message;

  const hint = document.createElement('p');
  hint.style.marginTop = '1rem';
  hint.textContent = text.hint;

  wrapper.appendChild(heading);
  wrapper.appendChild(msg);
  wrapper.appendChild(hint);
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

  // A start that hangs must not leave pages without data and without a word:
  // after a while say that it is still running, and in which step.
  let removeSlowNotice: (() => void) | null = null;
  let slowStartOver = false;
  watchSlowStart(
    readyPromise,
    () => {
      void Promise.resolve(window.syncvault?.service?.getStartupPhase?.())
        .catch(() => null)
        .then((step) => {
          // The start may have finished while the step was being asked for.
          if (!slowStartOver) removeSlowNotice = showSlowStartNotice(failureText(), step ?? null);
        });
    },
    () => {
      slowStartOver = true;
      removeSlowNotice?.();
      removeSlowNotice = null;
    },
  );

  // If the service ultimately reports a hard failure, replace the UI with the
  // fatal error screen (matches the previous behaviour, just no longer
  // blocking first paint).
  const result = await readyPromise;
  if (result && !result.success) {
    const message =
      'error' in result && result.error ? String(result.error) : failureText().unknownError;
    renderServiceFailure(message);
  }
}

void bootstrap();
