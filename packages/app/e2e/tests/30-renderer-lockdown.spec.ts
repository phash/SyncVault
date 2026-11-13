// ---------------------------------------------------------------------------
// SyncVault E2E — Test 30: the renderer is locked down (review 2026-11-12)
// ---------------------------------------------------------------------------
// #42: the file:// renderer gets no CSP header from Electron; its policy is
// the meta tag of the BUILT index.html. Before the fix that meta was the
// loose dev policy: an injected inline <script> ran and a <style> element
// applied.
// #148: without session permission handlers Electron granted camera,
// microphone, location and notifications to the renderer without a prompt.
// ---------------------------------------------------------------------------

import { test, expect } from '../fixtures/electron-app.js';

test.describe('Renderer lockdown', () => {
  test('30.1 · an injected inline script and <style> element are refused (#42)', async ({
    page,
  }) => {
    await expect(page.getByTestId('app-shell')).toBeVisible();
    const outcome = await page.evaluate(async () => {
      const violations: string[] = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        violations.push(e.effectiveDirective);
      });
      const probe = window as unknown as { __cspProbe?: number };
      const script = document.createElement('script');
      script.textContent = 'window.__cspProbe = 1';
      document.head.appendChild(script);
      const style = document.createElement('style');
      style.textContent = 'body { --sv-csp-probe: 1; }';
      document.head.appendChild(style);
      let devServerReached = true;
      try {
        await fetch('http://localhost:5173/');
      } catch {
        devServerReached = false;
      }
      await new Promise((r) => setTimeout(r, 200));
      return {
        scriptRan: probe.__cspProbe === 1,
        styleApplied: getComputedStyle(document.body).getPropertyValue('--sv-csp-probe') !== '',
        devServerReached,
        violations,
      };
    });
    expect(outcome.scriptRan).toBe(false);
    expect(outcome.styleApplied).toBe(false);
    expect(outcome.devServerReached).toBe(false);
    expect(outcome.violations).toEqual(
      expect.arrayContaining(['script-src-elem', 'style-src-elem', 'connect-src']),
    );
  });

  test('30.2 · the renderer is granted no location and no notifications (#148)', async ({
    page,
  }) => {
    await expect(page.getByTestId('app-shell')).toBeVisible();
    const state = await page.evaluate(async () => ({
      geolocation: (await navigator.permissions.query({ name: 'geolocation' })).state,
      notifications: Notification.permission,
    }));
    expect(state.geolocation).toBe('denied');
    expect(state.notifications).toBe('denied');
  });
});
