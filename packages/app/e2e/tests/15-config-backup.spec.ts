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
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  launchRealApp,
  createJobViaApi,
  setAllowedRootsViaApi,
} from '../helpers/real-sync-helper.js';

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

  // Review 2026-11-12 #3: a folder written by "In Ordner exportieren …" was
  // refused by "Aus Ordner wiederherstellen …" — it is not in userData/backups.
  // The export runs through the same API call the button makes; the restore
  // through the same bridge call (the folder dialog is skipped headless).
  test('restores a backup exported to another folder', async () => {
    const exportDirs = makeRealSyncDirs('sv-config-export');
    const exportDir = path.join(exportDirs.root, 'export');
    mkdirSync(exportDir, { recursive: true });
    const { app, page } = await launchRealApp(exportDirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });
    try {
      await createJobViaApi(page, exportDirs.sourceDir, exportDirs.destDir, {
        name: 'Before export',
      });
      await setAllowedRootsViaApi(page, [exportDirs.sourceDir, exportDirs.destDir, exportDir]);
      const backupDir = await page.evaluate(async (destDir) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://127.0.0.1:7432/api/backup', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ reason: 'manual', destDir }),
        });
        if (!res.ok) throw new Error(`POST /api/backup failed: ${res.status}`);
        const json = (await res.json()) as { data: { backupDir: string } };
        return json.data.backupDir;
      }, exportDir);
      expect(existsSync(path.join(backupDir, 'syncvault.db'))).toBe(true);

      await createJobViaApi(page, exportDirs.sourceDir, exportDirs.destDir, {
        name: 'After export',
      });

      const result = await page.evaluate(
        (source) => window.syncvault.backup.restore(source),
        backupDir,
      );
      expect(result).toMatchObject({ success: true });
      // The exported folder itself is left as it was.
      expect(readdirSync(backupDir).sort()).toEqual(['manifest.json', 'syncvault.db']);

      await expect
        .poll(
          async () =>
            page.evaluate(async () => {
              try {
                const token = await window.syncvault.service.getAuthToken();
                const res = await fetch('http://127.0.0.1:7432/api/jobs', {
                  headers: token ? { Authorization: `Bearer ${token}` } : {},
                });
                if (!res.ok) return null;
                const json = (await res.json()) as { data: { name: string }[] };
                return json.data.map((j) => j.name).sort();
              } catch {
                return null;
              }
            }),
          { timeout: 30_000 },
        )
        .toEqual(['Before export']);
    } finally {
      await app.close();
    }
  });
});
