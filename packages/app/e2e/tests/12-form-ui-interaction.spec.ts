// ---------------------------------------------------------------------------
// SyncVault E2E — Form + UI interaction (Welle E Block 5)
// ---------------------------------------------------------------------------
// Validates the parts of the UI that aren't exercised by the real-sync
// tests: Settings page tab switching, language-selector side effects,
// and the sidebar collapse/expand behaviour.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 90_000;

test.describe('Form + UI interaction', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let currentDirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (currentDirs) {
      await cleanupRealSync(currentDirs);
      currentDirs = null;
    }
  });

  // ── E5.1 — Settings tab switching + About tab exposes real version ──
  test('Settings: About tab shows the real app version from IPC', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e5-about-version'));

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      // Navigate to Settings via Ctrl+6 (photo-sync is Ctrl+4 — see Sidebar.tsx)
      await page.keyboard.press('Control+6');
      await page.waitForSelector('[data-testid="page-settings"]', { timeout: 10_000 });

      // Click the About tab. The tab list uses role=tab and the label
      // is localised ("Info" in DE). We use getByRole with a regex to
      // match both DE and EN forms.
      const aboutTab = page.getByRole('tab', { name: /info|about/i });
      await aboutTab.waitFor({ timeout: 5_000 });
      await aboutTab.click();

      const aboutPanel = page.locator('#settings-panel-about');
      await expect(aboutPanel).toBeVisible();

      // The version is fetched via window.syncvault.app.getVersion()
      // which returns electron.app.getVersion(). In dev that resolves
      // to the package.json version; in the real build it resolves to
      // the packaged version. Either way it starts with a digit.
      const versionText = await aboutPanel.textContent();
      expect(versionText).toMatch(/\d+\.\d+\.\d+/);
      // And the BMC support button from the first session commit is
      // present with its deliberate English label.
      await expect(aboutPanel.getByText(/Buy me a guitar/)).toBeVisible();
    } finally {
      await app.close();
    }
  });

  // ── E5.2 — Language selector + Save propagates to sidebar labels ────
  test('language selector: selecting EN + clicking Save updates sidebar labels', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e5-lang-switch'));

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      // Sidebar starts in the default locale (German). The nav buttons
      // should expose the DE label "Einstellungen".
      await expect(page.getByRole('button', { name: /Einstellungen/ }).first()).toBeVisible();

      // Navigate to Settings (Ctrl+6) and switch language to English
      await page.keyboard.press('Control+6');
      await page.waitForSelector('[data-testid="page-settings"]', { timeout: 10_000 });

      const languageSelect = page.locator('#settings-language');
      await languageSelect.waitFor({ timeout: 5_000 });
      await languageSelect.selectOption('en');

      // The language commit happens inside handleSave — click the Save
      // button so `await i18n.changeLanguage('en')` actually fires.
      // The Save button lives in the .sv-save-bar at the bottom of
      // the page and is the only primary button with "Speichern" /
      // "Save" as its accessible name.
      await page.getByRole('button', { name: /Speichern|Save/ }).click();

      // Now the sidebar label must update via react-i18next's
      // re-render. Assert against the English label.
      await expect(page.getByRole('button', { name: /^Settings$/ }).first()).toBeVisible({
        timeout: 5_000,
      });
    } finally {
      await app.close();
    }
  });

  // ── E5.3 — Sidebar keyboard navigation works for every nav item ─────
  test('keyboard shortcuts Ctrl+1..7 navigate to every sidebar page', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e5-sidebar-kbd'));

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const pages: Array<{ shortcut: string; testId: string }> = [
        { shortcut: 'Control+1', testId: 'page-dashboard' },
        { shortcut: 'Control+2', testId: 'page-jobs' },
        { shortcut: 'Control+3', testId: 'page-logs' },
        // Order matches Sidebar.tsx NAV_ITEMS: photo-sync is Ctrl+4, settings Ctrl+6.
        { shortcut: 'Control+4', testId: 'page-photo-sync' },
        { shortcut: 'Control+5', testId: 'page-undo' },
        { shortcut: 'Control+6', testId: 'page-settings' },
        { shortcut: 'Control+7', testId: 'page-update' },
      ];

      for (const { shortcut, testId } of pages) {
        await page.keyboard.press(shortcut);
        await page.waitForSelector(`[data-testid="${testId}"]`, { timeout: 5_000 });
        // Each page must actually be visible, not just mounted-but-hidden
        await expect(page.locator(`[data-testid="${testId}"]`)).toBeVisible();
      }
    } finally {
      await app.close();
    }
  });
});
