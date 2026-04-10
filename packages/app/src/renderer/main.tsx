import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import { NavigationProvider } from './context/NavigationContext.js';
import './i18n/index.js';
import './styles/global.css';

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
