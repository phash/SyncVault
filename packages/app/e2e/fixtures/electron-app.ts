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
import { FETCH_MOCK_SCRIPT } from '../helpers/service-mock.js';

// Path to the built Electron entry point (packages/app/dist/main/electron-main.js)
const MAIN_JS = path.join(__dirname, '..', '..', 'dist', 'main', 'electron-main.js');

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
    const app = await electron.launch({
      // Point at the compiled main entry (production mode → loads file://)
      args: [MAIN_JS],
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
