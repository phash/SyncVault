// ---------------------------------------------------------------------------
// SyncVault E2E — start in tray
// ---------------------------------------------------------------------------
// A launch at login (the login item passes --autostart) keeps the window
// hidden while "start in tray" is on — the default. A launch by the user
// always shows the window, and turning the option off shows it at login too.
// The window still loads its page while hidden, so the tray can show it
// without a second start.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_ROOT = path.join(__dirname, '..', '..');

let userDataDir: string;
let app: ElectronApplication | undefined;

async function launch(extraArgs: string[]): Promise<ElectronApplication> {
  app = await electron.launch({
    args: [APP_ROOT, `--user-data-dir=${userDataDir}`, ...extraArgs],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      ELECTRON_IS_DEV: '0',
      SYNCVAULT_E2E: '1',
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return app;
}

function windowVisible(electronApp: ElectronApplication): Promise<boolean | undefined> {
  return electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible());
}

test.beforeEach(() => {
  userDataDir = path.join(
    os.tmpdir(),
    'syncvault-e2e',
    `tray-${Date.now()}-${randomBytes(4).toString('hex')}`,
  );
  fs.mkdirSync(userDataDir, { recursive: true });
});

test.afterEach(async () => {
  await app?.close();
  app = undefined;
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

test('a login launch starts in the tray by default', async () => {
  const electronApp = await launch(['--autostart']);
  expect(await windowVisible(electronApp)).toBe(false);

  // The tray's "show" path: the hidden window is ready to be shown.
  await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.show());
  expect(await windowVisible(electronApp)).toBe(true);
});

test('a launch by the user shows the window', async () => {
  const electronApp = await launch([]);
  expect(await windowVisible(electronApp)).toBe(true);
});

test('with start in tray off, a login launch shows the window', async () => {
  fs.writeFileSync(
    path.join(userDataDir, 'startup-prefs.json'),
    JSON.stringify({ startInTray: false }),
  );
  const electronApp = await launch(['--autostart']);
  expect(await windowVisible(electronApp)).toBe(true);
});
