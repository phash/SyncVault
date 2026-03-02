// ---------------------------------------------------------------------------
// SyncVault — Playwright E2E Configuration
// ---------------------------------------------------------------------------
// Tests launch the built Electron app and mock the service REST API.
// Run:  npm run e2e  (from packages/app)
// ---------------------------------------------------------------------------

import { defineConfig } from '@playwright/test';
import path from 'node:path';

// Absolute path to the built Electron main entry point
export const MAIN_JS = path.join(__dirname, '..', 'dist', 'main', 'electron-main.js');

export default defineConfig({
  testDir: path.join(__dirname, 'tests'),

  // Electron tests cannot run in parallel (single instance lock)
  fullyParallel: false,
  workers: 1,

  timeout: 60_000,
  expect: { timeout: 10_000 },

  reporter: [
    ['html', { outputFolder: path.join(__dirname, 'report'), open: 'never' }],
    ['list'],
  ],

  // No browser projects — each test file uses the electron fixture directly
  projects: [{ name: 'electron' }],
});
