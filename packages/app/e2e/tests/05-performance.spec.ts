// ---------------------------------------------------------------------------
// SyncVault E2E — Performance benchmarks (Welle D Block 3.2)
// ---------------------------------------------------------------------------
// Measures cold-start time, page navigation time, and memory usage across
// the main pages. Separate from the functional e2e tests because it
// launches Electron multiple times (warmup + measurement runs) and has
// its own longer timeout.
//
// This is LOCAL-DEV measurement. Numbers collected on Linux do not
// represent the real user experience (target is Windows). Relative
// metrics (page A vs page B) remain meaningful cross-platform.
//
// **PLATFORM NOTE — 2026-04-10:** On Linux dev workstations the full e2e
// suite (including this spec) currently fails at Electron launch because
// the copied @syncvault/core package.json exports field has only an
// `import` condition and Electron's CJS Module._resolveFilename wrapper
// ends up in the CJS resolver for the dynamic-import chain. See error:
//   `No "exports" main defined in .../@syncvault/core/package.json`
// This is NOT a bug in this spec — the same failure reproduces for the
// pre-existing 01..04 e2e specs. The fix belongs in the copy-workspace-
// deps script (add a `require` condition or emit a CJS build) and is
// tracked as a Phase 3 backlog follow-up, not part of Welle D.
//
// Until that is fixed, run this spec on Windows (the real target OS) via
// `npm run e2e` from packages/app or skip it on Linux with
// `test.skip(process.platform === 'linux', 'Electron e2e blocked on Linux')`.
//
// Output: writes a JSON report to packages/app/e2e/performance-report.json
// which is consumed by the Welle D summary report.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { _electron as electron } from 'playwright';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { FETCH_MOCK_SCRIPT } from '../helpers/service-mock.js';

const MAIN_JS = path.join(__dirname, '..', '..', 'dist', 'main', 'electron-main.js');
const REPORT_PATH = path.join(__dirname, '..', 'performance-report.json');

const WARMUP_RUNS = 3;
const MEASURED_RUNS = 5;

// Electron cold-start on Linux is ~2–5 s; each run takes ~4 s overall
// (launch + mount + teardown). 8 runs × 4 s = 32 s + margin = 120 s.
test.describe('Performance benchmarks', () => {
  test.setTimeout(180_000);

  // Skip on Linux until the @syncvault/core exports-field issue is fixed
  // (see the PLATFORM NOTE in the file header).
  test.skip(
    process.platform === 'linux',
    'Electron e2e currently blocked on Linux by @syncvault/core exports field — see file header',
  );

  // ──────────────────────────────────────────────────────────────────────
  // Helpers
  // ──────────────────────────────────────────────────────────────────────

  interface RunTiming {
    launchMs: number;
    firstPaintMs: number;
    appShellMs: number;
  }

  async function launchMeasured(): Promise<RunTiming> {
    const uniqueUserData = path.join(
      os.tmpdir(),
      'syncvault-e2e-perf',
      `${Date.now()}-${randomBytes(4).toString('hex')}`,
    );

    const launchStart = Date.now();
    const app = await electron.launch({
      args: [MAIN_JS, `--user-data-dir=${uniqueUserData}`],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        ELECTRON_IS_DEV: '0',
        SYNCVAULT_E2E: '1',
      },
    });
    const launchMs = Date.now() - launchStart;

    const firstPaintStart = Date.now();
    const page = await app.firstWindow();
    await page.addInitScript(FETCH_MOCK_SCRIPT);
    await page.reload();
    const firstPaintMs = Date.now() - firstPaintStart;

    const appShellStart = Date.now();
    await page.waitForSelector('[data-testid="app-shell"]', { timeout: 20_000 });
    const appShellMs = Date.now() - appShellStart;

    await app.close();
    try {
      await import('node:fs/promises').then((fs) =>
        fs.rm(uniqueUserData, { recursive: true, force: true }),
      );
    } catch {
      /* best-effort */
    }

    return { launchMs, firstPaintMs, appShellMs };
  }

  function median(xs: number[]): number {
    const sorted = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
  }

  function p95(xs: number[]): number {
    const sorted = [...xs].sort((a, b) => a - b);
    const idx = Math.floor(sorted.length * 0.95);
    return sorted[Math.min(idx, sorted.length - 1)]!;
  }

  // ──────────────────────────────────────────────────────────────────────
  // Cold start
  // ──────────────────────────────────────────────────────────────────────

  test('cold start — median of 5 runs after 3 warmups', async () => {
    const warmups: RunTiming[] = [];
    for (let i = 0; i < WARMUP_RUNS; i++) {
      warmups.push(await launchMeasured());
    }

    const measured: RunTiming[] = [];
    for (let i = 0; i < MEASURED_RUNS; i++) {
      measured.push(await launchMeasured());
    }

    const launchMsValues = measured.map((m) => m.launchMs);
    const firstPaintValues = measured.map((m) => m.firstPaintMs);
    const appShellValues = measured.map((m) => m.appShellMs);
    const totalValues = measured.map((m) => m.launchMs + m.firstPaintMs + m.appShellMs);

    const result = {
      runs: MEASURED_RUNS,
      warmups: WARMUP_RUNS,
      launch: {
        median: median(launchMsValues),
        p95: p95(launchMsValues),
        min: Math.min(...launchMsValues),
        max: Math.max(...launchMsValues),
        samples: launchMsValues,
      },
      firstPaint: {
        median: median(firstPaintValues),
        p95: p95(firstPaintValues),
        samples: firstPaintValues,
      },
      appShellMount: {
        median: median(appShellValues),
        p95: p95(appShellValues),
        samples: appShellValues,
      },
      total: {
        median: median(totalValues),
        p95: p95(totalValues),
        samples: totalValues,
      },
    };

    console.log('COLD-START:', JSON.stringify(result, null, 2));

    // Sanity ceiling — not a performance budget, just a "something is
    // fundamentally broken" tripwire. Cold start on Linux dev boxes should
    // never exceed 15 s. If this fires, investigate before accepting a
    // regression.
    expect(result.total.median).toBeLessThan(15_000);

    // Stash for the per-page navigation test below
    void globalThis;
    (globalThis as Record<string, unknown>).__coldStartResult = result;
  });

  // ──────────────────────────────────────────────────────────────────────
  // Per-page navigation
  // ──────────────────────────────────────────────────────────────────────

  test('page navigation — time to mount each main page', async () => {
    const uniqueUserData = path.join(
      os.tmpdir(),
      'syncvault-e2e-perf',
      `${Date.now()}-${randomBytes(4).toString('hex')}`,
    );
    const app = await electron.launch({
      args: [MAIN_JS, `--user-data-dir=${uniqueUserData}`],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        ELECTRON_IS_DEV: '0',
        SYNCVAULT_E2E: '1',
      },
    });
    const page = await app.firstWindow();
    await page.addInitScript(FETCH_MOCK_SCRIPT);
    await page.reload();
    await page.waitForSelector('[data-testid="app-shell"]');

    // Pages listed in sidebar navigation order
    const navPages: Array<{ id: string; name: RegExp; testId: string }> = [
      { id: 'jobs', name: /jobs/i, testId: 'page-jobs' },
      { id: 'logs', name: /logs|protokoll/i, testId: 'page-logs' },
      { id: 'undo', name: /undo|rückgängig/i, testId: 'page-undo' },
      { id: 'photos', name: /fotosync|photo/i, testId: 'page-photo-sync' },
      { id: 'compare', name: /vergleich|compare/i, testId: 'page-compare' },
      { id: 'settings', name: /einstellungen|settings/i, testId: 'page-settings' },
      { id: 'help', name: /hilfe|help/i, testId: 'page-help' },
      { id: 'dashboard', name: /dashboard/i, testId: 'page-dashboard' },
    ];

    const timings: Array<{ page: string; ms: number; found: boolean }> = [];

    for (const nav of navPages) {
      const start = Date.now();
      try {
        const btn = page.getByRole('button', { name: nav.name }).first();
        await btn.click({ timeout: 5_000 });
        await page.waitForSelector(`[data-testid="${nav.testId}"]`, { timeout: 5_000 });
        timings.push({ page: nav.id, ms: Date.now() - start, found: true });
      } catch {
        // Page might not exist under the expected name in every locale — the
        // dedicated locale smoke test covers that. Here we only measure what's
        // navigable in the default (German) locale.
        timings.push({ page: nav.id, ms: Date.now() - start, found: false });
      }
    }

    // Read the JS heap snapshot after navigating through every page.
    // performance.memory is a non-standard Chromium API but Electron uses
    // Chromium so it's available.
    const memSnapshot = await page.evaluate(() => {
      const perf = performance as unknown as {
        memory?: { jsHeapSizeLimit: number; totalJSHeapSize: number; usedJSHeapSize: number };
      };
      return perf.memory
        ? {
            usedJSHeapSize: perf.memory.usedJSHeapSize,
            totalJSHeapSize: perf.memory.totalJSHeapSize,
            jsHeapSizeLimit: perf.memory.jsHeapSizeLimit,
          }
        : null;
    });

    await app.close();
    try {
      await import('node:fs/promises').then((fs) =>
        fs.rm(uniqueUserData, { recursive: true, force: true }),
      );
    } catch {
      /* best-effort */
    }

    const navResult = {
      pages: timings,
      memory: memSnapshot,
    };

    console.log('PAGE-NAV:', JSON.stringify(navResult, null, 2));

    // Dump both results to the report file
    const coldStartResult = (globalThis as Record<string, unknown>)['__coldStartResult'];
    const report = {
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      nodeVersion: process.version,
      coldStart: coldStartResult ?? null,
      navigation: navResult,
    };
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    console.log(`Performance report written to: ${REPORT_PATH}`);

    // Sanity: at least 3 of the navigable pages should be reachable under the
    // default (German) labels. If fewer, either the sidebar broke or the
    // locale changed and this test needs updating.
    const found = timings.filter((t) => t.found);
    expect(found.length).toBeGreaterThanOrEqual(3);
  });
});
