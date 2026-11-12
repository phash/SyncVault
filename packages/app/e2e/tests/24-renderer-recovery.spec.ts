// ---------------------------------------------------------------------------
// SyncVault E2E — Test 24: the window comes back after a renderer crash
// ---------------------------------------------------------------------------
// The window is frameless: titlebar and window buttons are drawn by the
// renderer. Before Review 2026-11-12 #18 a crashed renderer process left a
// dark rectangle without controls, and nothing in any log. Now the main
// process notices, writes the reason to service-error.log and loads the
// window again.
// ---------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test, expect } from '../fixtures/electron-app.js';

test.describe('Renderer recovery', () => {
  test('24.1 · a crashed renderer is loaded again and the crash is logged', async ({
    electronApp,
    page,
  }) => {
    await expect(page.getByTestId('app-shell')).toBeVisible();
    const userData = await electronApp.evaluate(({ app }) => app.getPath('userData'));

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.webContents.forcefullyCrashRenderer();
    });

    // The same window, a new renderer process: shell and titlebar are back.
    await expect(page.getByTestId('app-shell')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('titlebar')).toBeVisible();

    await expect
      .poll(
        async () => readFile(path.join(userData, 'service-error.log'), 'utf8').catch(() => ''),
        { timeout: 10_000 },
      )
      .toContain('Renderer gone');
  });
});
