// ---------------------------------------------------------------------------
// SyncVault E2E — Config backup creates a folder on disk (Task 16)
// ---------------------------------------------------------------------------
// Verifies the full round-trip for "Create backup now" in the Settings UI:
//
//   1. Launch Electron with the real embedded service (no SYNCVAULT_E2E=1).
//      Set SYNCVAULT_SKIP_DIALOGS=1 so no native dialog can block the run.
//   2. Seed the DB with a job so the backup snapshot has real content.
//   3. Navigate to Settings → Backup tab via data-testid selectors.
//   4. Click "backup-create-btn".
//   5. Poll the default backups dir on disk until a subfolder containing
//      syncvault.db appears (or 30 s deadline expires).
//   6. Assert the backup folder + DB file exist.
//
// "Konfiguration jetzt sichern" opens no folder dialog (review 2026-11-12 #82:
// a cancelled picker used to create a backup anyway); it always writes to
// the default userData/backups/<reason>-<ver>-<ts> path. Exporting to a
// folder is the separate "In Ordner exportieren …" button.
// SYNCVAULT_SKIP_DIALOGS=1 stays set: any other native dialog would hang
// headless Playwright.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { makeRealSyncDirs, launchRealApp, createJobViaApi } from '../helpers/real-sync-helper.js';

test.describe('Config backup — real round-trip', () => {
  test.setTimeout(120_000);

  const dirs = makeRealSyncDirs('sv-config-backup');

  test('creates a backup folder on disk from the Settings UI', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });
    try {
      // Seed the DB with a job so the snapshot has real content.
      await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'Backup seed job',
      });

      // Navigate to Settings via the keyboard shortcut (Ctrl+6). The sidebar
      // auto-collapses in the narrow e2e window, so clicking nav items is
      // unreliable — every spec navigates via shortcuts (cf. 06-real-sync).
      await page.keyboard.press('Control+6');
      await page.waitForSelector('[data-testid="page-settings"]', { timeout: 10_000 });

      // Open the Backup tab. The Settings page renders its Tabs only after
      // loadSettings() resolves (the initial `loading` branch has no tabs), so
      // wait for the tab to appear before clicking — mirrors the proven
      // role-based tab click in 12-form-ui-interaction. German label = "Konfigurationssicherung".
      const backupTab = page.getByRole('tab', { name: /Sicherung|Backup/i });
      await backupTab.waitFor({ state: 'visible', timeout: 15_000 });
      await backupTab.click();
      await page
        .getByTestId('settings-backup-section')
        .waitFor({ state: 'visible', timeout: 10_000 });

      // Click "Create backup now" — no dialog, default dir.
      await page.getByTestId('backup-create-btn').click();

      // Poll the default backups dir on disk until a subfolder with
      // syncvault.db appears or the 30 s deadline expires.
      const backupsDir = path.join(dirs.userDataDir, 'backups');
      const deadline = Date.now() + 30_000;
      let found = false;
      while (Date.now() < deadline) {
        if (existsSync(backupsDir)) {
          const withDb = readdirSync(backupsDir).filter((entry) =>
            existsSync(path.join(backupsDir, entry, 'syncvault.db')),
          );
          if (withDb.length >= 1) {
            found = true;
            break;
          }
        }
        await new Promise<void>((r) => setTimeout(r, 300));
      }

      expect(found, `Expected a backup subfolder containing syncvault.db under ${backupsDir}`).toBe(
        true,
      );
    } finally {
      await app.close();
    }
  });
});
