// ---------------------------------------------------------------------------
// SyncVault E2E — legacy sync engine, review 2026-11-12
// ---------------------------------------------------------------------------
// Real-sync regressions for the engine branches the review changed. Each test
// creates the job via REST, clicks the real Start button and asserts what is
// ON DISK afterwards — not only the run status.
//
// #6   a read-only source file is copied (the staged temp used to inherit the
//      read-only mode and the ENG-6 flush failed on every run)
// #198 a file whose name is 230 characters long is copied (the staging
//      suffix pushed it past the 255-character name limit)
// #32  a folder excluded with `<dir>/**` is neither walked nor touched: its
//      destination copy survives a mirror, the rest syncs
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  waitForTerminalRuns,
  writeFileRel,
  collectRelativePaths,
  readRel,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 90_000;

test.describe('Engine review 2026-11-12 — real sync', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let currentDirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (currentDirs) {
      await cleanupRealSync(currentDirs);
      currentDirs = null;
    }
  });

  test('#6 — a read-only source file lands in the destination, still read-only', async () => {
    test.skip(process.getuid?.() === 0, 'root ignores the read-only mode');
    const dirs = (currentDirs = makeRealSyncDirs('sv-e28-readonly'));
    writeFileRel(dirs.sourceDir, 'final.pdf', 'final version');
    chmodSync(join(dirs.sourceDir, 'final.pdf'), 0o444);

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E28 read-only',
        type: 'sync-one',
      });
      await clickStartInUi(page, jobId);
      const runs = await waitForTerminalRuns(page, jobId);

      expect(runs[0]?.status).toBe('success');
      expect(readRel(dirs.destDir, 'final.pdf')).toBe('final version');
      expect(statSync(join(dirs.destDir, 'final.pdf')).mode & 0o200).toBe(0);
      expect(collectRelativePaths(dirs.destDir).filter((p) => p.includes('.svtmp-'))).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test('#198 — a file with a 230-character name is copied', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e28-longname'));
    const longName = `${'b'.repeat(230)}.txt`;
    writeFileRel(dirs.sourceDir, longName, 'long name');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E28 long name',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);
      const runs = await waitForTerminalRuns(page, jobId);

      expect(runs[0]?.status).toBe('success');
      expect(readRel(dirs.destDir, longName)).toBe('long name');
      expect(collectRelativePaths(dirs.destDir)).toEqual([longName]);
    } finally {
      await app.close();
    }
  });

  test('#32 — a mirror leaves a folder excluded with skip/** alone on both sides', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e28-prune'));
    writeFileRel(dirs.sourceDir, 'keep/a.txt', 'keep me');
    writeFileRel(dirs.sourceDir, 'skip/x.txt', 'source version');
    writeFileRel(dirs.destDir, 'skip/x.txt', 'destination version');
    writeFileRel(dirs.destDir, 'skip/only-dest.txt', 'only here');
    writeFileRel(dirs.destDir, 'orphan.txt', 'mirror deletes me');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E28 prune',
        type: 'sync-one',
        deleteOrphans: true,
        filters: { exclude: ['skip/**'] },
      });
      await clickStartInUi(page, jobId);
      const runs = await waitForTerminalRuns(page, jobId);

      expect(runs[0]?.status).toBe('success');
      expect(readRel(dirs.destDir, 'keep/a.txt')).toBe('keep me');
      expect(readRel(dirs.destDir, 'skip/x.txt')).toBe('destination version');
      expect(readRel(dirs.destDir, 'skip/only-dest.txt')).toBe('only here');
      expect(collectRelativePaths(dirs.destDir)).not.toContain('orphan.txt');
    } finally {
      await app.close();
    }
  });
});
