// ---------------------------------------------------------------------------
// SyncVault E2E — Run status + error flows (Welle E Block 3)
// ---------------------------------------------------------------------------
// Covers the unhappy paths of a job run: bad source, duplicate start,
// unwritable destination, and the run-log modal surfacing real output
// from a completed run. The mocked 01–04 specs never exercised these
// because they short-circuited the embedded service entirely; Welle D's
// 06-real-sync only covered the happy path.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  collectRelativePaths,
  waitForTerminalRuns,
  writeFileRel,
  type RealSyncDirs,
  type RunRow,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 90_000;

/** The single executed (non-`skipped`) run of a job; fails if there is not exactly one. */
function onlyExecutedRun(runs: RunRow[]): RunRow {
  const executed = runs.filter((r) => r.status !== 'skipped');
  expect(executed, `expected exactly one executed run, got ${JSON.stringify(runs)}`).toHaveLength(
    1,
  );
  return executed[0]!;
}

test.describe('Run status + error flows', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let currentDirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (currentDirs) {
      await cleanupRealSync(currentDirs);
      currentDirs = null;
    }
  });

  // ── E3.1 — Source path does not exist → the run fails loudly ────────
  test('non-existent source path: the run ends in error and writes nothing', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e3-bad-source'));

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      // Absolute, traversal-free, inside the allowlist — but absent. Path
      // existence is checked at RUN time, not at job creation.
      const nonExistent = path.join(dirs.root, 'nope-never-existed');
      const jobId = await createJobViaApi(page, nonExistent, dirs.destDir, {
        name: 'E3.1 missing source',
        type: 'backup',
      });

      await clickStartInUi(page, jobId);

      // Wait for the run to END before judging the destination: an empty
      // destination says nothing while the run might still be going.
      const run = onlyExecutedRun(await waitForTerminalRuns(page, jobId));
      expect(run.status).toBe('error');
      expect(run.errorMessage ?? '').not.toBe('');
      expect(collectRelativePaths(dirs.destDir)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // ── E3.2 — Double-start: a double click starts exactly one run ──────
  test('double start: a double click on Start yields exactly one run', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e3-double-start'));

    // Large enough that the run is still in flight when the second click
    // lands (they are milliseconds apart), so a missing guard would show up
    // as two executed runs rather than as a lucky serialisation.
    const FILE_COUNT = 300;
    for (let i = 0; i < FILE_COUNT; i++) {
      writeFileRel(dirs.sourceDir, `f${String(i).padStart(3, '0')}.bin`, 'A'.repeat(4096));
    }

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E3.2 double start',
        type: 'backup',
      });
      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      const startBtn = page.getByTestId(`job-start-${jobId}`);
      await startBtn.waitFor({ timeout: 15_000 });
      await startBtn.dblclick();

      const runs = await waitForTerminalRuns(page, jobId, { timeoutMs: 60_000 });
      // Either the UI swallowed the second click, or the service refused it
      // (409 + a `skipped` row). Never two executed runs.
      const run = onlyExecutedRun(runs);
      expect(run.status).toBe('success');
      expect(runs.filter((r) => r.status === 'skipped').length).toBeLessThanOrEqual(1);
      expect(collectRelativePaths(dirs.destDir)).toHaveLength(FILE_COUNT);
    } finally {
      await app.close();
    }
  });

  // ── E3.3 — Unwritable destination: run fails, nothing is written ────
  // The destination lies UNDER A REGULAR FILE, so every write fails with
  // ENOTDIR/ENOENT on every platform and for every user — unlike a chmod'd
  // directory, which root ignores and Windows does not enforce for folders.
  test('unwritable destination: the run is not reported as success, nothing lands', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e3-readonly-dest'));

    writeFileRel(dirs.sourceDir, 'will-not-land.txt', 'content');
    const blocker = path.join(dirs.root, 'blocker');
    writeFileRel(dirs.root, 'blocker', 'i am a file, not a folder');
    const unwritableDest = path.join(blocker, 'dest');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, unwritableDest, {
        name: 'E3.3 unwritable dest',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);

      const run = onlyExecutedRun(await waitForTerminalRuns(page, jobId));
      // The backup copied nothing. Reporting `success` here is the silent
      // misbehaviour the product intent forbids. The engine treats a failed
      // COPY as a per-file error (the job is not aborted), so the run ends as
      // `warning` with the error count — not `error`, which is reserved for a
      // run that could not run at all (E3.1). Either is loud; success is not.
      expect(['warning', 'error']).toContain(run.status);
      expect(run.errorMessage ?? '').toMatch(/error/i);
      expect(run.filesCopied).toBe(0);
      expect(readFileSync(blocker, 'utf-8')).toBe('i am a file, not a folder');

      // The app must still be responsive after the error.
      await expect(page.locator('[data-testid="page-jobs"]')).toBeVisible();
    } finally {
      await app.close();
    }
  });

  // ── E3.4 — Run history exposed via REST after a real run ────────────
  test('run history: GET /api/runs returns the completed run with stats', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e3-run-history'));

    writeFileRel(dirs.sourceDir, 'alpha.txt', 'a');
    writeFileRel(dirs.sourceDir, 'beta.txt', 'bb');
    writeFileRel(dirs.sourceDir, 'gamma.txt', 'ccc');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E3.4 run history',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);

      // Files can appear while the run is still `running` — wait for the
      // row to reach a terminal status before reading its status and stats.
      const run = onlyExecutedRun(await waitForTerminalRuns(page, jobId));
      expect(run.jobId).toBe(jobId);
      // TEST-B1 (v0.2.2): match the exact contract — 'success', not 'completed'.
      expect(run.status).toBe('success');
      expect(run.filesCopied).toBe(3);
      expect(run.finishedAt).not.toBeNull();
      expect(collectRelativePaths(dirs.destDir).sort()).toEqual([
        'alpha.txt',
        'beta.txt',
        'gamma.txt',
      ]);
    } finally {
      await app.close();
    }
  });
});
