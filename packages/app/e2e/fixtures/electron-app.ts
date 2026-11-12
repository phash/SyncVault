// ---------------------------------------------------------------------------
// SyncVault — Playwright Electron Fixture
// ---------------------------------------------------------------------------
// Launches the built Electron app before each test and closes it after.
// The page fixture provides the BrowserWindow's renderer page, ready for
// interaction.
// ---------------------------------------------------------------------------

import { test as base } from '@playwright/test';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { FETCH_MOCK_SCRIPT } from '../helpers/service-mock.js';

// Path to the app ROOT directory (packages/app/). Launching Electron with
// the directory (not the main JS file) is the only way it reads the app's
// package.json for `app.getVersion()` — otherwise Electron falls back to
// its own runtime version (40.8.5) and the Sidebar footer + About tab
// display the wrong number. See PR #73 deep-review finding.
const APP_ROOT = path.join(__dirname, '..', '..');

// ---------------------------------------------------------------------------
// Timing metrics shared across tests
// ---------------------------------------------------------------------------

export interface TimingMetrics {
  startMs: number;
  /** Increment by 1 for every click / key / fill the test performs */
  interactions: number;
}

export function createMetrics(): TimingMetrics {
  return { startMs: Date.now(), interactions: 0 };
}

// ---------------------------------------------------------------------------
// Fixture types
// ---------------------------------------------------------------------------

interface ElectronFixtures {
  electronApp: ElectronApplication;
  page: Page;
}

// ---------------------------------------------------------------------------
// Fixture implementation
// ---------------------------------------------------------------------------

export const test = base.extend<ElectronFixtures>({
  // Launch the Electron process
  electronApp: async ({}, use) => {
    // Each test gets its own userData directory so Electron's single-instance
    // lock is scoped per-test. Without this, a previous test's process that
    // hasn't fully exited yet will hold the lock and the new instance quits
    // immediately with code 0 ("Target page, context or browser has been closed").
    const uniqueUserData = path.join(
      os.tmpdir(),
      'syncvault-e2e',
      `${Date.now()}-${randomBytes(4).toString('hex')}`,
    );

    const app = await electron.launch({
      // Point at the app ROOT — Electron reads packages/app/package.json
      // and follows the `main` field to dist/main/electron-main.js.
      // `--lang=de`: a fresh profile follows the system language (Review
      // 2026-11-12 #102); the specs assert German text on any host.
      args: [APP_ROOT, `--user-data-dir=${uniqueUserData}`, '--lang=de'],
      env: {
        ...process.env,
        // Override NODE_ENV so Electron loads the built renderer (not Vite dev)
        NODE_ENV: 'production',
        // Suppress real Windows service / tray
        ELECTRON_IS_DEV: '0',
        // Skip the embedded Fastify service — tests use a renderer-side
        // fetch mock, and the real service would hang teardown via its
        // long-lived scheduler + cron + file-watcher event loops.
        SYNCVAULT_E2E: '1',
      },
    });
    await use(app);
    await app.close();
    // Remove the temp userData dir (best-effort cleanup)
    try {
      await import('node:fs/promises').then((fs) =>
        fs.rm(uniqueUserData, { recursive: true, force: true }),
      );
    } catch {
      // best-effort cleanup — non-fatal if directory can't be removed
    }
  },

  // Get the first window and wait for it to be ready
  page: async ({ electronApp }, use) => {
    const page = await electronApp.firstWindow();

    // Inject fetch mock BEFORE any React code executes.
    // addInitScript runs in the renderer's JS context on every navigation.
    // We reload the page so the script takes effect on the already-loaded document.
    await page.addInitScript(FETCH_MOCK_SCRIPT);
    await page.reload();

    // Wait until the React app has mounted
    await page.waitForSelector('[data-testid="app-shell"]', { timeout: 20_000 });
    await use(page);
  },
});

export { expect } from '@playwright/test';
