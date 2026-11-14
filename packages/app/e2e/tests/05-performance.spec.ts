// ---------------------------------------------------------------------------
// SyncVault E2E — Performance benchmarks (Welle D Block 3.2)
// ---------------------------------------------------------------------------
// Measures cold-start time, page navigation time, and memory usage across
// the main pages. Separate from the functional e2e tests because it
// launches Electron multiple times (warmup + measurement runs) and has
// its own longer timeout.
//
// This is LOCAL-DEV measurement against the product budgets in CLAUDE.md
// ("Performant": cold start < 1.5 s, warm page navigation < 100 ms). The
// welle-d report (planung/audit-v0.1.9/welle-d-report.md §5) defines the
// protocol (3 warmups + 5 measured runs, median/p95); the last recorded run
// of this spec (performance-report.json, 2026-09-06, Linux) measured a
// cold start median of ~0.7 s and warm navigation of 13–29 ms.
//
// E2E TOLERANCE — why the asserted ceilings are the budget × a factor:
//   - the e2e host is a shared dev box (other processes, swap pressure, no
//     GPU — Chromium falls back to software compositing),
//   - the cold-start clock includes Playwright's own launch handshake (CDP
//     attach to the Electron process), which a user never pays,
//   - navigation is timed inside the renderer, but a garbage-collection
//     pause on a loaded host can still land in one sample.
// A factor of 1.5 keeps the gate meaningful — a regression that doubles
// either number still fails — while not flaking on a busy machine. Medians
// are asserted, never single samples.
//
// Output: writes a JSON report to packages/app/e2e/performance-report.json
// which is consumed by the Welle D summary report.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { _electron as electron } from 'playwright';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { FETCH_MOCK_SCRIPT } from '../helpers/service-mock.js';
import {
  assertServicePortFree,
  createJobViaApi,
  launchRealApp,
} from '../helpers/real-sync-helper.js';

// Launch via app root (not main script) so app.getVersion() reads
// the real SyncVault version — see PR #73 deep-review finding.
const APP_ROOT = path.join(__dirname, '..', '..');
const REPORT_PATH = path.join(__dirname, '..', 'performance-report.json');

const WARMUP_RUNS = 3;
const MEASURED_RUNS = 5;

/** CLAUDE.md product budgets. */
const COLD_START_BUDGET_MS = 1_500;
const WARM_NAV_BUDGET_MS = 100;
/** See the E2E TOLERANCE note in the header. */
const E2E_TOLERANCE = 1.5;
/** Warm navigation passes over every page after the first (chunk-loading) pass. */
const WARM_NAV_PASSES = 3;

// Each cold-start run is launch + mount + teardown (a few seconds with the
// port-release wait); 8 runs plus margin fit comfortably in 180 s. The
// returning-user test adds a seeding launch: 9 launches, same budget.
test.describe('Performance benchmarks', () => {
  test.setTimeout(180_000);

  // ──────────────────────────────────────────────────────────────────────
  // Helpers
  // ──────────────────────────────────────────────────────────────────────

  interface RunTiming {
    /** `electron.launch()` until the process is attached. */
    launchMs: number;
    /** Process attached until the first window exists. */
    firstWindowMs: number;
    /** First window until the app shell is mounted. */
    appShellMs: number;
    /**
     * `electron.launch()` until the Dashboard shows data from the real
     * service (the fresh profile's "no jobs" text).
     */
    firstDataMs: number;
  }

  /**
   * One REAL cold start: fresh user-data dir, embedded service booting for
   * real (no `SYNCVAULT_E2E`, no fetch mock, no reload).
   *
   * Two milestones (review 2026-11-12 #22):
   *   - first paint — launch, first window and the app-shell mount. The shell
   *     mounts from a bootstrap that does NOT wait for the service, so this
   *     alone never saw a slow service start;
   *   - first data — from launch until the Dashboard rendered the jobs and
   *     workflows lists answered by the embedded service: its import, DB
   *     creation + migrations, listen, engine start and the first /api
   *     round-trips. `dashboard-no-jobs` renders only after both lists
   *     arrived without an error, so it is that point on a fresh profile.
   */
  interface LaunchOptions {
    /**
     * Review 2026-11-12 #94: an existing profile to start against (kept
     * afterwards). Without it every launch gets a brand-new one.
     */
    userDataDir?: string;
    /** What "first data" means; default: the fresh profile's "no jobs" text. */
    firstDataSelector?: string;
  }

  async function launchMeasured(opts: LaunchOptions = {}): Promise<RunTiming> {
    const uniqueUserData =
      opts.userDataDir ??
      path.join(
        os.tmpdir(),
        'syncvault-e2e-perf',
        `${Date.now()}-${randomBytes(4).toString('hex')}`,
      );
    const firstDataSelector = opts.firstDataSelector ?? '[data-testid="dashboard-no-jobs"]';

    await assertServicePortFree();
    const launchStart = Date.now();
    const app = await electron.launch({
      args: [APP_ROOT, `--user-data-dir=${uniqueUserData}`],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        ELECTRON_IS_DEV: '0',
      },
    });
    const launchMs = Date.now() - launchStart;

    // Every step below can throw (a 20 s selector timeout on a loaded box is
    // the common one). Without the `finally`, the Electron survives holding
    // 7432 and the next launch fails on the port probe.
    let firstWindowMs: number;
    let appShellMs: number;
    let firstDataMs: number;
    try {
      const windowStart = Date.now();
      const page = await app.firstWindow();
      firstWindowMs = Date.now() - windowStart;

      const appShellStart = Date.now();
      await page.waitForSelector('[data-testid="app-shell"]', { timeout: 20_000 });
      appShellMs = Date.now() - appShellStart;

      await page.waitForSelector(firstDataSelector, { timeout: 20_000 });
      firstDataMs = Date.now() - launchStart;
    } finally {
      await app.close();
    }
    if (opts.userDataDir !== undefined) {
      return { launchMs, firstWindowMs, appShellMs, firstDataMs };
    }
    try {
      await import('node:fs/promises').then((fs) =>
        fs.rm(uniqueUserData, { recursive: true, force: true }),
      );
    } catch {
      /* best-effort */
    }

    return { launchMs, firstWindowMs, appShellMs, firstDataMs };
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
  //
  // START-04 (perf review 2026-06-15) asked for an honest measurement: the
  // earlier version launched with `SYNCVAULT_E2E: '1'` (no embedded service,
  // fetch mock + a reload), so it timed the Electron shell only and asserted
  // a 15 s "fundamentally broken" tripwire. It now boots the real service on
  // a fresh profile and asserts the 1.5 s budget (× E2E_TOLERANCE).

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
    const firstWindowValues = measured.map((m) => m.firstWindowMs);
    const appShellValues = measured.map((m) => m.appShellMs);
    const totalValues = measured.map((m) => m.launchMs + m.firstWindowMs + m.appShellMs);
    const firstDataValues = measured.map((m) => m.firstDataMs);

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
      firstWindow: {
        median: median(firstWindowValues),
        p95: p95(firstWindowValues),
        samples: firstWindowValues,
      },
      appShellMount: {
        median: median(appShellValues),
        p95: p95(appShellValues),
        samples: appShellValues,
      },
      /** First paint: launch + first window + app-shell mount. */
      total: {
        median: median(totalValues),
        p95: p95(totalValues),
        samples: totalValues,
      },
      /** Launch until the Dashboard shows the service's data (#22). */
      firstData: {
        median: median(firstDataValues),
        p95: p95(firstDataValues),
        samples: firstDataValues,
      },
    };

    console.log('COLD-START:', JSON.stringify(result, null, 2));

    // The CLAUDE.md budget, with the documented e2e tolerance.
    const ceiling = COLD_START_BUDGET_MS * E2E_TOLERANCE;
    expect(
      result.total.median,
      `cold start median ${result.total.median} ms exceeds ${COLD_START_BUDGET_MS} ms × ${E2E_TOLERANCE}`,
    ).toBeLessThan(ceiling);
    // The user waits for the data, not for the frame (#22): a slow service
    // start (a heavy import, an awaited sweep, a listen retry) fails here
    // even while the shell still mounts at once.
    expect(
      result.firstData.median,
      `time to first data median ${result.firstData.median} ms exceeds ${COLD_START_BUDGET_MS} ms × ${E2E_TOLERANCE}`,
    ).toBeLessThan(ceiling);

    // Stash for the per-page navigation test below
    void globalThis;
    (globalThis as Record<string, unknown>).__coldStartResult = result;
  });

  // ──────────────────────────────────────────────────────────────────────
  // Cold start — returning user (review 2026-11-12 #94)
  // ──────────────────────────────────────────────────────────────────────
  //
  // Every launch above starts on an empty, brand-new profile, so the costs a
  // returning user pays at EVERY start never reach the gate: the clean-
  // shutdown skip of the database start check (a full quick_check costs
  // seconds on a large DB), migration checks against an existing file, work
  // that grows with the runs/logs tables. This test seeds one profile with a
  // job, quits it the way a user does (before-quit → server close → clean-
  // shutdown marker) and then measures starts against that same profile.

  /** "Database start check" lines of the profile's file log, oldest first. */
  function startCheckLines(userDataDir: string): Array<{ ran: boolean; ms: number }> {
    const logDir = path.join(userDataDir, 'logs');
    if (!existsSync(logDir)) return [];
    const out: Array<{ ran: boolean; ms: number }> = [];
    for (const name of readdirSync(logDir)
      .filter((n) => /^app-.*\.log$/.test(n))
      .sort()) {
      for (const line of readFileSync(path.join(logDir, name), 'utf8').split('\n')) {
        const m = /Database start check (\{.*\})\s*$/.exec(line);
        if (m?.[1] !== undefined) out.push(JSON.parse(m[1]) as { ran: boolean; ms: number });
      }
    }
    return out;
  }

  test('cold start — returning user (existing profile, clean previous quit)', async () => {
    const root = path.join(
      os.tmpdir(),
      'syncvault-e2e-perf',
      `returning-${Date.now()}-${randomBytes(4).toString('hex')}`,
    );
    const userDataDir = path.join(root, 'profile');
    const sourceDir = path.join(root, 'src');
    const destDir = path.join(root, 'dst');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(destDir, { recursive: true });

    try {
      // Seed: one job, then a clean quit (app.close() runs before-quit).
      const { app, page } = await launchRealApp(userDataDir);
      try {
        await createJobViaApi(page, sourceDir, destDir, { name: 'Perf returning user' });
      } finally {
        await app.close();
      }

      // The job row is the dashboard's first data on this profile.
      const firstDataSelector = '.sv-dashboard-job';
      const warmups: RunTiming[] = [];
      for (let i = 0; i < WARMUP_RUNS; i++) {
        warmups.push(await launchMeasured({ userDataDir, firstDataSelector }));
      }
      const checksBefore = startCheckLines(userDataDir).length;
      const measured: RunTiming[] = [];
      for (let i = 0; i < MEASURED_RUNS; i++) {
        measured.push(await launchMeasured({ userDataDir, firstDataSelector }));
      }

      // Every measured start followed a clean quit: the full start check
      // must have been skipped. A lost clean-shutdown marker fails HERE,
      // loudly, instead of as a timing wobble on a small test database.
      const checks = startCheckLines(userDataDir).slice(checksBefore);
      expect(checks, 'one "Database start check" line per measured start').toHaveLength(
        MEASURED_RUNS,
      );
      expect(
        checks.filter((c) => c.ran),
        'start check ran although the previous quit was clean',
      ).toEqual([]);

      const firstDataValues = measured.map((m) => m.firstDataMs);
      const totalValues = measured.map((m) => m.launchMs + m.firstWindowMs + m.appShellMs);
      const result = {
        runs: MEASURED_RUNS,
        warmups: WARMUP_RUNS,
        total: { median: median(totalValues), p95: p95(totalValues), samples: totalValues },
        firstData: {
          median: median(firstDataValues),
          p95: p95(firstDataValues),
          samples: firstDataValues,
        },
        startChecks: checks,
      };
      console.log('COLD-START (returning user):', JSON.stringify(result, null, 2));
      (globalThis as Record<string, unknown>).__returningUserResult = result;

      const ceiling = COLD_START_BUDGET_MS * E2E_TOLERANCE;
      expect(
        result.firstData.median,
        `returning-user time to first data median ${result.firstData.median} ms exceeds ${COLD_START_BUDGET_MS} ms × ${E2E_TOLERANCE}`,
      ).toBeLessThan(ceiling);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ──────────────────────────────────────────────────────────────────────
  // Per-page navigation
  // ──────────────────────────────────────────────────────────────────────

  test('page navigation — warm navigation stays inside the budget', async () => {
    const uniqueUserData = path.join(
      os.tmpdir(),
      'syncvault-e2e-perf',
      `${Date.now()}-${randomBytes(4).toString('hex')}`,
    );
    // Navigation is measured against the fetch mock so the number is the
    // renderer's own cost (route switch + page mount), not the latency of
    // whatever the page loads afterwards.
    const app = await electron.launch({
      args: [APP_ROOT, `--user-data-dir=${uniqueUserData}`],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        ELECTRON_IS_DEV: '0',
        SYNCVAULT_E2E: '1',
      },
    });
    // Wrapped so a failure closes the app (a leaked Electron keeps 7432).
    let memSnapshot: Record<string, number> | null = null;
    const firstVisit: Array<{ page: string; ms: number }> = [];
    const warm: Array<{ page: string; samples: number[]; median: number }> = [];
    // A page that throws while rendering is not "fast", it is broken: the
    // undo page crashed on the mock's catch-all `{}` and the old version of
    // this test never noticed.
    const pageErrors: string[] = [];
    try {
      const page = await app.firstWindow();
      page.on('pageerror', (err) => pageErrors.push(err.message));
      await page.addInitScript(FETCH_MOCK_SCRIPT);
      await page.reload();
      await page.waitForSelector('[data-testid="app-shell"]');

      // Every sidebar page, by its Ctrl+N shortcut — the single source of
      // truth is NAV_ITEMS in layout/Sidebar.tsx (`shortcutKey`). Keep this
      // list in the same order; a wrong mapping now fails the test instead of
      // silently timing out as "not found".
      const navPages: Array<{ id: string; key: string; testId: string }> = [
        { id: 'dashboard', key: '1', testId: 'page-dashboard' },
        { id: 'jobs', key: '2', testId: 'page-jobs' },
        { id: 'logs', key: '3', testId: 'page-logs' },
        { id: 'photos', key: '4', testId: 'page-photo-sync' },
        { id: 'undo', key: '5', testId: 'page-undo' },
        { id: 'settings', key: '6', testId: 'page-settings' },
        { id: 'update', key: '7', testId: 'page-update' },
        { id: 'help', key: '8', testId: 'page-help' },
      ];

      /**
       * Time one navigation INSIDE the renderer: from dispatching the
       * shortcut until the target page is in the DOM and a frame has been
       * produced. Timing from the test process instead would add two
       * Playwright round-trips per sample, which on a loaded host dwarf a
       * sub-100 ms budget.
       */
      const navigate = (key: string, testId: string): Promise<number> =>
        page.evaluate(
          ({ k, id }) =>
            new Promise<number>((resolve, reject) => {
              const selector = `[data-testid="${id}"]`;
              const t0 = performance.now();
              const deadline = t0 + 5_000;
              const check = (): void => {
                if (document.querySelector(selector) !== null) {
                  requestAnimationFrame(() => resolve(performance.now() - t0));
                } else if (performance.now() > deadline) {
                  const shown = Array.from(document.querySelectorAll('[data-testid^="page-"]'))
                    .map((el) => el.getAttribute('data-testid'))
                    .join(', ');
                  reject(
                    new Error(
                      `${selector} did not mount within 5 s of Ctrl+${k} (showing: ${shown || 'nothing'})`,
                    ),
                  );
                } else {
                  requestAnimationFrame(check);
                }
              };
              document.dispatchEvent(
                new KeyboardEvent('keydown', { key: k, ctrlKey: true, bubbles: true }),
              );
              check();
            }),
          { k: key, id: testId },
        );

      // Review 2026-11-12 #14: the app preloads the lazy pages 1.5 s after
      // the first paint. Let that finish, as a user's first click would.
      await page.waitForTimeout(2_500);

      // Start from a page that is not first in the list, so every
      // measurement is a real route change.
      await navigate('8', 'page-help');

      // Pass 1: first visit after the preload — budgeted like a warm visit
      // (#14: it used to stand behind the skeleton for React's 300 ms).
      for (const nav of navPages) {
        firstVisit.push({ page: nav.id, ms: await navigate(nav.key, nav.testId) });
      }
      // Passes 2..n: warm navigation — this is what the 100 ms budget covers.
      const samples = new Map<string, number[]>(navPages.map((n) => [n.id, []]));
      for (let pass = 0; pass < WARM_NAV_PASSES; pass++) {
        for (const nav of navPages) {
          samples.get(nav.id)?.push(await navigate(nav.key, nav.testId));
        }
      }
      for (const nav of navPages) {
        const xs = samples.get(nav.id) ?? [];
        warm.push({ page: nav.id, samples: xs, median: median(xs) });
      }

      // Read the JS heap snapshot after navigating through every page.
      // performance.memory is a non-standard Chromium API but Electron uses
      // Chromium so it's available.
      memSnapshot = await page.evaluate(() => {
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
    } finally {
      await app.close();
    }
    try {
      await import('node:fs/promises').then((fs) =>
        fs.rm(uniqueUserData, { recursive: true, force: true }),
      );
    } catch {
      /* best-effort */
    }

    const navResult = {
      firstVisit,
      warm,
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
      coldStartReturningUser:
        (globalThis as Record<string, unknown>)['__returningUserResult'] ?? null,
      navigation: navResult,
    };
    writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    console.log(`Performance report written to: ${REPORT_PATH}`);

    expect(pageErrors, 'uncaught renderer errors during navigation').toEqual([]);

    // Every page was reached (a failed navigation throws above) and every
    // warm median is inside the budget × the documented tolerance.
    const ceiling = WARM_NAV_BUDGET_MS * E2E_TOLERANCE;
    const slowFirst = firstVisit.filter((f) => f.ms >= ceiling);
    expect(
      slowFirst,
      `first visit after the preload over ${WARM_NAV_BUDGET_MS} ms × ${E2E_TOLERANCE}: ${JSON.stringify(slowFirst)}`,
    ).toEqual([]);
    const slow = warm.filter((w) => w.median >= ceiling);
    expect(
      slow,
      `warm navigation over ${WARM_NAV_BUDGET_MS} ms × ${E2E_TOLERANCE}: ${JSON.stringify(slow)}`,
    ).toEqual([]);
  });
});
