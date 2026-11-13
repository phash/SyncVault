// ---------------------------------------------------------------------------
// SyncVault E2E — Deep review exploration (PR #73 manual review automation)
// ---------------------------------------------------------------------------
// Not part of the regular e2e suite — this spec launches the real app,
// walks every sidebar page, switches through every locale, and captures
// screenshots to `packages/app/e2e/review-screenshots/` for manual
// inspection. Also records any console errors, any failed network
// requests, and a DOM dump per (page, locale) cell.
//
// Intentionally written as a single mega-test per page so the screenshot
// paths are deterministic. Not intended to run in CI — the screenshots
// are for a reviewer's eyeball, not pixel-perfect assertions.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { _electron as electron } from 'playwright';
import type { ElectronApplication } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { assertServicePortFree } from '../helpers/real-sync-helper.js';

// Launch via app root so app.getVersion() reads the real SyncVault
// version — see PR #73 deep-review finding.
const APP_ROOT = path.join(__dirname, '..', '..');
const SCREENSHOT_DIR = path.join(__dirname, '..', 'review-screenshots');
const OBSERVATIONS_PATH = path.join(SCREENSHOT_DIR, 'observations.json');

interface ConsoleRecord {
  type: string;
  text: string;
  location?: string;
}

interface NetworkFailure {
  url: string;
  method: string;
  status?: number;
  error?: string;
}

interface CellObservation {
  cell: string;
  screenshotPath: string;
  timestamp: string;
  consoleErrors: ConsoleRecord[];
  networkFailures: NetworkFailure[];
  bodyText: string; // first 400 chars of visible text — for overflow / missing-translation detection
}

const allObservations: CellObservation[] = [];

test.describe('Deep review exploration', () => {
  // Closed from a hook, not from the end of the test body. A bare
  // `await app.close()` as the last statement never runs when anything above
  // it throws, and the Electron it leaks keeps listening on 7432 — so the NEXT
  // spec's embedded server hits EADDRINUSE, falls back to the dying instance,
  // and fails with `TypeError: Failed to fetch`. One failure here became three
  // in a real run. `afterEach` runs on failure too.
  let launched: ElectronApplication | undefined;

  test.afterEach(async () => {
    await launched?.close();
    launched = undefined;
  });

  test.setTimeout(600_000);

  test('walks every page × every locale + runs a real job', async () => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });

    const userDataDir = path.join(
      os.tmpdir(),
      `sv-deep-review-${Date.now()}-${randomBytes(4).toString('hex')}`,
    );
    mkdirSync(userDataDir, { recursive: true });

    // Real embedded service → it must be able to bind 7432.
    await assertServicePortFree();
    const app = await electron.launch({
      args: [APP_ROOT, `--user-data-dir=${userDataDir}`],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        ELECTRON_IS_DEV: '0',
        // Real embedded service for the final real-sync round
      },
    });

    launched = app;

    const page = await app.firstWindow();

    // Console error + network failure collection (runs for the whole session)
    const consoleRecords: ConsoleRecord[] = [];
    const networkFailures: NetworkFailure[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') {
        consoleRecords.push({
          type: msg.type(),
          text: msg.text(),
          location: msg.location()?.url,
        });
      }
    });
    page.on('requestfailed', (req) => {
      networkFailures.push({
        url: req.url(),
        method: req.method(),
        error: req.failure()?.errorText,
      });
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        networkFailures.push({
          url: res.url(),
          method: res.request().method(),
          status: res.status(),
        });
      }
    });

    await page.waitForSelector('[data-testid="app-shell"]', { timeout: 30_000 });
    // Wait for the initial data fetches to settle
    await page.waitForTimeout(600);

    // ──────────────────────────────────────────────────────────────────
    // Helper — take a screenshot + record a cell observation
    // ──────────────────────────────────────────────────────────────────
    async function captureCell(cellName: string): Promise<void> {
      const safeName = cellName.replace(/[^a-zA-Z0-9_-]/g, '-');
      const filename = `${safeName}.png`;
      const fullPath = path.join(SCREENSHOT_DIR, filename);

      // Let the React render settle. 300 ms catches the most common
      // animation / lazy-chunk windows without being slow.
      await page.waitForTimeout(300);

      await page.screenshot({ path: fullPath, fullPage: true });

      const bodyText = await page
        .locator('body')
        .textContent()
        .then((t) => (t ?? '').slice(0, 400).replace(/\s+/g, ' ').trim())
        .catch(() => '');

      allObservations.push({
        cell: cellName,
        screenshotPath: filename,
        timestamp: new Date().toISOString(),
        consoleErrors: [...consoleRecords.filter((c) => c.type === 'error')],
        networkFailures: [...networkFailures],
        bodyText,
      });

      consoleRecords.length = 0;
      networkFailures.length = 0;
    }

    // ──────────────────────────────────────────────────────────────────
    // Helper — change locale via Settings page
    // ──────────────────────────────────────────────────────────────────
    async function changeLanguage(lang: 'de' | 'en' | 'it' | 'fr' | 'es'): Promise<void> {
      await page.keyboard.press('Control+6'); // settings is Ctrl+6 (Sidebar.tsx)
      await page.waitForSelector('[data-testid="page-settings"]', { timeout: 10_000 });
      await page.waitForTimeout(250);

      // The About tab hides the language select. Click the General tab
      // by its test-id (if present) or by role+name fallback.
      const generalTab = page
        .locator('[id="settings-tab-general"]')
        .or(page.getByRole('tab', { name: /Allgemein|General|Generale|Général|General/ }))
        .first();
      try {
        await generalTab.click({ timeout: 3000 });
        await page.waitForTimeout(200);
      } catch {
        // Already on General or tab label differs — fall through and let
        // the select lookup fail loudly.
      }

      const select = page.locator('#settings-language');
      await select.waitFor({ timeout: 5_000 });
      await select.selectOption(lang);

      // Save bar shows up for non-About tabs. Click Save to commit the
      // language change (SettingsPage handleSave calls i18n.changeLanguage).
      // The page-wide save button; the history-retention card has its own.
      const saveBtn = page
        .getByRole('button', { name: /Speichern|Save|Salva|Enregistrer|Guardar/ })
        .and(page.locator(':not([data-testid="history-retention-save"])'));
      await saveBtn.click();
      // Brief debounce to let the Winston logger persist + react re-render
      await page.waitForTimeout(500);
    }

    // ──────────────────────────────────────────────────────────────────
    // Helper — walk the 7 sidebar pages, screenshot each
    // ──────────────────────────────────────────────────────────────────
    async function walkAllPages(locale: string): Promise<void> {
      const pages: Array<{ shortcut: string; testId: string; id: string }> = [
        { shortcut: 'Control+1', testId: 'page-dashboard', id: 'dashboard' },
        { shortcut: 'Control+2', testId: 'page-jobs', id: 'jobs' },
        { shortcut: 'Control+3', testId: 'page-logs', id: 'logs' },
        // Order matches Sidebar.tsx NAV_ITEMS: photo-sync is Ctrl+4, settings Ctrl+6.
        { shortcut: 'Control+4', testId: 'page-photo-sync', id: 'photos' },
        { shortcut: 'Control+5', testId: 'page-undo', id: 'undo' },
        { shortcut: 'Control+6', testId: 'page-settings', id: 'settings' },
        { shortcut: 'Control+7', testId: 'page-update', id: 'update' },
      ];

      for (const p of pages) {
        await page.keyboard.press(p.shortcut);
        await page.waitForSelector(`[data-testid="${p.testId}"]`, { timeout: 10_000 });
        await captureCell(`${locale}-${p.id}`);
      }
    }

    // ──────────────────────────────────────────────────────────────────
    // Phase 1 — Default locale (DE) walk-through
    // ──────────────────────────────────────────────────────────────────
    await walkAllPages('01-de');

    // Phase 2 — Settings About tab (has the BMC button). Settings is Ctrl+6.
    await page.keyboard.press('Control+6');
    await page.waitForSelector('[data-testid="page-settings"]');
    await page.waitForTimeout(200);
    const aboutTab = page.getByRole('tab', { name: /Info|About|Informazioni/ });
    await aboutTab.click();
    await page.waitForTimeout(300);
    await captureCell('02-de-settings-about-tab');

    // Phase 3 — Language iterations (captures most-visible pages)
    const locales: Array<'en' | 'it' | 'fr' | 'es'> = ['en', 'it', 'fr', 'es'];
    for (const lang of locales) {
      await changeLanguage(lang);
      // Dashboard + Jobs + Settings are the most i18n-heavy pages
      for (const [shortcut, testId, shortName] of [
        ['Control+1', 'page-dashboard', 'dashboard'],
        ['Control+2', 'page-jobs', 'jobs'],
        ['Control+6', 'page-settings', 'settings'], // settings is Ctrl+6 (Sidebar.tsx)
      ] as const) {
        await page.keyboard.press(shortcut);
        await page.waitForSelector(`[data-testid="${testId}"]`);
        await captureCell(`03-${lang}-${shortName}`);
      }
    }

    // Phase 4 — Back to DE and create a REAL sync job
    await changeLanguage('de');

    const sourceDir = path.join(userDataDir, 'review-source');
    const destDir = path.join(userDataDir, 'review-dest');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(destDir, { recursive: true });
    writeFileSync(path.join(sourceDir, 'file1.txt'), 'review-content-1');
    writeFileSync(path.join(sourceDir, 'file2.md'), '# header\nreview-content-2');
    mkdirSync(path.join(sourceDir, 'nested'), { recursive: true });
    writeFileSync(path.join(sourceDir, 'nested', 'deep.txt'), 'review-nested');

    // Create the job via the real REST API
    const jobId = await page.evaluate(
      async (payload: { src: string; dst: string }) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://127.0.0.1:7432/api/jobs', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            name: 'Deep-Review Test Job',
            description: 'created by 13-deep-review.spec.ts',
            type: 'backup',
            source: { type: 'local', path: payload.src },
            destination: { type: 'local', path: payload.dst },
            triggers: [{ type: 'manual' }],
            filters: {},
            options: {
              conflictStrategy: 'newer-wins',
              deleteOrphans: false,
            },
            enabled: true,
          }),
        });
        const body = (await res.json()) as { data: { id: string } };
        return body.data.id;
      },
      { src: sourceDir, dst: destDir },
    );

    await page.keyboard.press('Control+2');
    await page.waitForSelector('[data-testid="page-jobs"]');
    await page.waitForTimeout(500);
    await captureCell('04-jobs-with-card');

    // Click Start
    const startBtn = page.getByTestId(`job-start-${jobId}`);
    await startBtn.waitFor({ timeout: 10_000 });
    await startBtn.click();
    await page.waitForTimeout(1500);
    await captureCell('05-jobs-after-run');

    // Navigate to Logs to see if the run is recorded
    await page.keyboard.press('Control+3');
    await page.waitForSelector('[data-testid="page-logs"]');
    await page.waitForTimeout(500);
    await captureCell('06-logs-after-real-run');

    // Phase 5 — Unicode rendering smoke: add a few funky files and re-sync
    writeFileSync(path.join(sourceDir, 'Grüße-café.txt'), 'german-french');
    writeFileSync(path.join(sourceDir, '你好.md'), 'chinese');
    writeFileSync(path.join(sourceDir, 'emoji-🎉.bin'), 'emoji');

    // Re-run via REST (the UI Start button may not be available if the
    // engine hasn't refreshed the JobsPage state)
    await page.evaluate(async (id: string) => {
      const token = await window.syncvault.service.getAuthToken();
      await fetch(`http://127.0.0.1:7432/api/jobs/${id}/run`, {
        method: 'POST',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    }, jobId);
    await page.waitForTimeout(2000);

    await page.keyboard.press('Control+3');
    await page.waitForTimeout(500);
    await captureCell('07-logs-after-unicode-run');

    // Phase 6 — About tab with the BMC button. Settings is Ctrl+6.
    await page.keyboard.press('Control+6');
    await page.waitForSelector('[data-testid="page-settings"]');
    const aboutTab2 = page.getByRole('tab', { name: /Info|About/ });
    await aboutTab2.click();
    await page.waitForTimeout(300);
    await captureCell('08-settings-about-with-bmc');

    // Phase 7 — KI / AI tab
    try {
      const aiTab = page.getByRole('tab', { name: /KI|AI|Intelligence/ }).first();
      await aiTab.click({ timeout: 3000 });
      await page.waitForTimeout(300);
      await captureCell('09-settings-ai-tab');
    } catch {
      // AI tab may not be available in test builds; don't fail on it
    }

    // Phase 8 — Notifications tab
    try {
      const notifTab = page
        .getByRole('tab', {
          name: /Benachrichtigungen|Notifications|Notifiche|Notificaciones/,
        })
        .first();
      await notifTab.click({ timeout: 3000 });
      await page.waitForTimeout(300);
      await captureCell('10-settings-notifications');
    } catch {
      /* ignore */
    }

    // Wrap up: persist the observations JSON
    writeFileSync(
      OBSERVATIONS_PATH,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          platform: process.platform,
          nodeVersion: process.version,
          cellCount: allObservations.length,
          cells: allObservations,
        },
        null,
        2,
      ),
    );

    // Assertion: the spec itself must not crash. We do NOT assert on
    // screenshot content; that's for the human reviewer (or the
    // parent orchestrator's Read tool).
    expect(allObservations.length).toBeGreaterThanOrEqual(10);
  });
});
