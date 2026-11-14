// ---------------------------------------------------------------------------
// SyncVault — renderer start
// ---------------------------------------------------------------------------
// Lives beside main.tsx (which only calls it) so that a spec can run it.
// ---------------------------------------------------------------------------

import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from './App.js';
import { AppErrorBoundary } from './components/AppErrorBoundary.js';
import { NavigationProvider } from './context/NavigationContext.js';
import { WebSocketProvider } from './context/WebSocketContext.js';
import i18n from './i18n/index.js';
import { renderServiceFailure } from './service-failure-screen.js';
import { serviceFailureText } from './service-failure-text.js';
import { showSlowStartNotice, watchSlowStart } from './slow-start.js';
import {
  applyRememberedSettings,
  loadStartupSettings,
  loadStartupSettingsWithRetry,
  type StartupSettingsDeps,
} from './startup-settings.js';
import { applyTheme } from './utils/theme.js';
import './styles/global.css';

type ReadyResult = { success: boolean; error?: string };

/** APP-29: localized text for the fatal screen (i18n may not be loaded). */
function failureText(): ReturnType<typeof serviceFailureText> {
  return serviceFailureText([i18n.language, navigator.language]);
}

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function startupSettingsDeps(): StartupSettingsDeps {
  return {
    getToken: () => Promise.resolve(window.syncvault?.service?.getAuthToken?.()),
    fetchImpl: (input, init) => fetch(input, init),
    applyTheme,
    changeLanguage: (language) => i18n.changeLanguage(language),
    currentLanguage: () => i18n.language,
    systemLocale: () => navigator.language,
    storage: browserStorage(),
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // Review 2026-11-12 #54: linked to the Windows service, language and
    // theme are this user's own; main hears the language for the tray.
    perUser: async () => {
      const link = await window.syncvault?.service?.getLink?.();
      return link !== undefined && link !== 'embedded';
    },
    reportLanguage: (language) => {
      void window.syncvault?.app?.setUiLanguage?.(language)?.catch(() => undefined);
    },
  };
}

function mountApp(): Root {
  const container = document.getElementById('root');
  if (!container) throw new Error('Root element not found');

  const root = createRoot(container);
  root.render(
    <React.StrictMode>
      <WebSocketProvider>
        <NavigationProvider>
          {/* Inside the providers: the fallback needs none of them, and the
              connection survives a failed render of the app. */}
          <AppErrorBoundary variant="app">
            <App />
          </AppErrorBoundary>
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
  return root;
}

export async function bootstrap(): Promise<{ unmount: () => void }> {
  // START-02: do NOT serialize the first paint behind the full service boot
  // plus an extra /api/settings round-trip. Mount React immediately (the
  // splash is still visible) and run waitReady() and the settings load
  // CONCURRENTLY in the background.

  const service = window.syncvault?.service;
  const readyPromise: Promise<ReadyResult | undefined> = Promise.resolve(
    service?.waitReady?.(),
  ).catch((err: unknown) => {
    console.error('Service readiness check failed:', err);
    // Continue anyway — the WS reconnect loop handles late-starting services.
    return { success: true };
  });

  // Language and theme: what is known without the service at once, the
  // service's answer as soon as it gives one (startup-settings.ts).
  const settingsDeps = startupSettingsDeps();
  document.documentElement.lang = i18n.language;
  i18n.on('languageChanged', (language) => {
    document.documentElement.lang = language;
  });
  applyRememberedSettings(settingsDeps);
  const firstLoad = loadStartupSettings(settingsDeps);

  // Mount the React tree right away — no awaiting the service first.
  let root: Root | null = mountApp();
  const unmount = (): void => {
    root?.unmount();
    root = null;
  };

  // A start that hangs must not leave pages without data and without a word:
  // after a while say that it is still running, and in which step.
  let removeSlowNotice: (() => void) | null = null;
  let slowStartOver = false;
  watchSlowStart(
    readyPromise,
    () => {
      void Promise.resolve(service?.getStartupPhase?.())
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

  // If the service reports a hard failure, REPLACE the UI with the fatal
  // error screen: unmount the app (which also ends its reconnect loop and
  // polling against a service that will not come) and cover the window.
  let failed = false;
  const showFailure = (failure: ReadyResult): void => {
    if (failed) return;
    failed = true;
    const text = failureText();
    document.documentElement.lang = i18n.language || navigator.language || 'de';
    unmount();
    const container = document.getElementById('root');
    if (container) container.hidden = true;
    renderServiceFailure(failure.error ? String(failure.error) : text.unknownError, text, {
      restart: () => void window.syncvault?.service?.restart?.(),
      close: () => void window.syncvault?.window?.close?.(),
    });
  };

  const result = await readyPromise;
  if (result && !result.success) {
    showFailure(result);
    return { unmount };
  }

  // The first settings request may have lost the race against the start (or
  // been refused while the link to the Windows service was not verified):
  // repeat it now that the service is there, and after every later start
  // (config restore) or re-established link.
  const reloadSettings = (): void => {
    void loadStartupSettingsWithRetry(settingsDeps);
  };
  void firstLoad.then((loaded) => {
    if (!loaded) reloadSettings();
  });
  service?.onReady?.((later) => {
    if (later.success) reloadSettings();
    else showFailure(later);
  });
  service?.onLinkChanged?.((state) => {
    if (state === 'embedded' || state === 'paired') reloadSettings();
  });

  return { unmount };
}
