// ---------------------------------------------------------------------------
// SyncVault E2E — Test 34: "Sicherungen laufen nur, solange SyncVault
// geöffnet ist" (field feedback 2026-12 #3, WP8)
// ---------------------------------------------------------------------------
// Without the Windows service the app's embedded server runs the schedules —
// only while the app is open. The shell says so on every start and leads to
// Settings › Dienst, where the way to the service is described.
//
// The notice exists only where a Windows service can be installed (main's
// `service:installOffer`). The e2e hosts run Linux, so 34.1 checks that it
// stays away there; 34.2 makes main answer as on Windows (the handler is
// replaced in the real main process, the renderer reloaded) and drives the
// real renderer. The service-mode branch (a registered service) is covered
// by EmbeddedModeNotice.spec.tsx — e2e cannot register a Windows service.
// ---------------------------------------------------------------------------

import { test, expect } from '../fixtures/electron-app.js';

test.describe('Embedded-mode notice (WP8)', () => {
  test('34.1 · follows the platform: shown on Windows, never on Linux/macOS', async ({ page }) => {
    await expect(page.getByTestId('app-shell')).toBeVisible();
    await expect(page.getByTestId('page-dashboard')).toBeVisible({ timeout: 15_000 });
    const notice = page.getByTestId('embedded-mode-notice');
    if (process.platform === 'win32') {
      await expect(notice).toBeVisible();
    } else {
      // Give the offer time to answer before asserting absence.
      await page.waitForTimeout(500);
      await expect(notice).toHaveCount(0);
    }
  });

  test('34.2 · on Windows: the notice leads to Settings › Dienst and comes back next start', async ({
    electronApp,
    page,
  }) => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('service:installOffer');
      ipcMain.handle('service:installOffer', () => ({
        available: true,
        cli: 'C:\\Program Files\\SyncVault\\syncvault.cmd',
      }));
    });
    await page.reload();
    await expect(page.getByTestId('app-shell')).toBeVisible({ timeout: 20_000 });

    const notice = page.getByTestId('embedded-mode-notice');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toHaveAttribute('role', 'status');
    await expect(notice).toContainText('Sicherungen laufen nur, solange SyncVault geöffnet ist.');

    // Keyboard reachable: focus the action and press Enter.
    const action = notice.getByRole('button', { name: /Als Dienst einrichten/ });
    await action.focus();
    await page.keyboard.press('Enter');

    await expect(page.getByTestId('page-settings')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('tab', { name: /Dienst/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    const section = page.getByTestId('settings-install-service');
    await expect(section).toBeVisible();
    await expect(section).toContainText(
      '"C:\\Program Files\\SyncVault\\syncvault.cmd" service install --migrate-desktop-jobs',
    );

    // "Ausblenden" lasts this session: a reload keeps it hidden ...
    await notice.getByRole('button', { name: 'Ausblenden' }).click();
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('app-shell')).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(500);
    await expect(page.getByTestId('embedded-mode-notice')).toHaveCount(0);

    // ... a new start (fresh session storage) shows it again.
    await page.evaluate(() => window.sessionStorage.clear());
    await page.reload();
    await expect(page.getByTestId('embedded-mode-notice')).toBeVisible({ timeout: 15_000 });
  });
});
