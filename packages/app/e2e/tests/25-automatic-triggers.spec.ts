// ---------------------------------------------------------------------------
// SyncVault E2E — a Sicherung that is shown as automatic really runs
// (review 2026-11-12 #24 and #21, real service, real filesystem)
// ---------------------------------------------------------------------------
// Two triggers that were saved, shown on the card, and did nothing:
//
//   #24  "automatically on change" over SEVERAL folders watched only the
//        first one. A change in the second folder never started a backup.
//   #21  "at system start" on a Sicherung was never fired: only plain jobs
//        were started with the engine.
//
// Nothing is clicked here on purpose — the trigger IS the thing under test.
// Both cases assert on the destination folder, not on a status.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import {
  makeRealSyncDirs,
  writeFileRel,
  launchRealApp,
  cleanupRealSync,
  createBackupWorkflowViaApi,
  createJobViaApi,
  waitForTerminalRuns,
  listRunsForJobViaApi,
  collectRelativePaths,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test.describe('Real sync — a Sicherung over two folders starts for a change in the second', () => {
  test.setTimeout(120_000);

  let dirs: RealSyncDirs;
  let first: string;
  let second: string;

  test.beforeAll(() => {
    dirs = makeRealSyncDirs('sv-two-source-watch');
    first = path.join(dirs.sourceDir, 'praxisdaten');
    second = path.join(dirs.sourceDir, 'scans');
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    writeFileRel(first, 'kartei.txt', 'Kartei');
    writeFileRel(second, 'alt.pdf', 'alter Scan');
  });

  test.afterAll(async () => {
    await cleanupRealSync(dirs);
  });

  test('writes one backup holding both folders', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const workflowId = await createBackupWorkflowViaApi(page, {
        name: 'Zwei Ordner automatisch',
        sources: [first, second],
        destDir: dirs.destDir,
        format: 'unpacked',
        nameTemplate: 'auto_%YYYY%MM%DD_%HH%mm%ss',
        keepCount: 0,
        // What the simple builder saves for "automatically": changed + added.
        triggers: [
          { type: 'file-watcher', debounceMs: 500 },
          { type: 'file-added', debounceMs: 500 },
        ],
      });
      // Saving starts nothing; give the watcher time to arm.
      await wait(2_000);
      expect(await listRunsForJobViaApi(page, workflowId)).toEqual([]);
      expect(collectRelativePaths(dirs.destDir)).toEqual([]);

      // A change ONLY in the second folder.
      writeFileRel(second, 'befund.pdf', 'neuer Befund');

      const runs = await waitForTerminalRuns(page, workflowId, { timeoutMs: 30_000 });
      expect(runs.map((r) => r.status)).toEqual(['success']);

      const written = collectRelativePaths(dirs.destDir);
      const names = written.map((p) => path.posix.basename(p)).sort();
      expect(names).toEqual(['alt.pdf', 'befund.pdf', 'kartei.txt']);

      // One watcher for both triggers: one change is ONE run — no second
      // start, and no "skipped: already running" row in the history.
      await wait(3_000);
      const after = await listRunsForJobViaApi(page, workflowId);
      expect(after.map((r) => r.status)).toEqual(['success']);
    } finally {
      await app.close();
    }
  });
});

test.describe('Real sync — a Sicherung with the system-start trigger runs when the app starts', () => {
  test.setTimeout(180_000);

  let dirs: RealSyncDirs;

  test.beforeAll(() => {
    dirs = makeRealSyncDirs('sv-system-start-backup');
    writeFileRel(dirs.sourceDir, 'kartei.txt', 'Kartei');
    writeFileRel(dirs.sourceDir, 'sub/befund.pdf', 'Befund');
  });

  test.afterAll(async () => {
    await cleanupRealSync(dirs);
  });

  test('not when it is saved, but at the next start — and the files are there', async () => {
    let workflowId: string;
    const firstLaunch = await launchRealApp(dirs.userDataDir);
    try {
      workflowId = await createBackupWorkflowViaApi(firstLaunch.page, {
        name: 'Bei Systemstart',
        sources: [dirs.sourceDir],
        destDir: dirs.destDir,
        format: 'unpacked',
        nameTemplate: 'start_%YYYY%MM%DD_%HH%mm%ss',
        keepCount: 0,
        triggers: [{ type: 'system-start' }],
      });
      // Saving a workflow must not run it.
      await wait(2_000);
      expect(await listRunsForJobViaApi(firstLaunch.page, workflowId)).toEqual([]);
      expect(collectRelativePaths(dirs.destDir)).toEqual([]);
    } finally {
      await firstLaunch.app.close();
    }

    // The next start of the app is the trigger.
    const secondLaunch = await launchRealApp(dirs.userDataDir);
    try {
      const runs = await waitForTerminalRuns(secondLaunch.page, workflowId, {
        timeoutMs: 30_000,
      });
      expect(runs.map((r) => r.status)).toEqual(['success']);
      expect(runs[0]?.kind).toBe('workflow');

      const names = collectRelativePaths(dirs.destDir)
        .map((p) => path.posix.basename(p))
        .sort();
      expect(names).toEqual(['befund.pdf', 'kartei.txt']);
    } finally {
      await secondLaunch.app.close();
    }
  });
});

// Review 2026-11-12 #33: a job's watcher ignored only staging trees. A write
// into `.git` or to a file the job excludes started a full run that copied
// nothing. Now only a change the job would sync starts a run — and that run
// really copies it.
test.describe('Real sync — a job on change ignores what it does not sync', () => {
  test.setTimeout(120_000);

  let dirs: RealSyncDirs;

  test.beforeAll(() => {
    dirs = makeRealSyncDirs('sv-watch-ignore');
    writeFileRel(dirs.sourceDir, 'kartei.txt', 'Kartei');
    mkdirSync(path.join(dirs.sourceDir, '.git'), { recursive: true });
  });

  test.afterAll(async () => {
    await cleanupRealSync(dirs);
  });

  test('no run for .git or an excluded file; one run for a real change', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'Automatisch mit Ausschluss',
        filters: { exclude: ['*.tmp'] },
        triggers: [
          { type: 'file-watcher', debounceMs: 500 },
          { type: 'file-added', debounceMs: 500 },
        ],
      });
      await wait(2_000);

      writeFileRel(dirs.sourceDir, '.git/index', 'git');
      writeFileRel(dirs.sourceDir, 'notiz.tmp', 'Zwischenstand');
      await wait(4_000);
      expect(await listRunsForJobViaApi(page, jobId)).toEqual([]);
      expect(collectRelativePaths(dirs.destDir)).toEqual([]);

      writeFileRel(dirs.sourceDir, 'befund.pdf', 'neuer Befund');
      const runs = await waitForTerminalRuns(page, jobId, { timeoutMs: 30_000 });
      expect(runs.map((r) => r.status)).toEqual(['success']);
      expect(collectRelativePaths(dirs.destDir).sort()).toEqual(['befund.pdf', 'kartei.txt']);
    } finally {
      await app.close();
    }
  });
});
