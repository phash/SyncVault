// ---------------------------------------------------------------------------
// SyncVault E2E — mirror safety (review 2026-10-04: ENG-1, ENG-2, ENG-4)
// ---------------------------------------------------------------------------
// Three engine paths that lost data while the run reported success, each
// reproduced against real folders during the review:
//
// - ENG-1: a job whose destination CONTAINS its source. The destination scan
//   listed the source files as destination "orphans" and a mirror deleted
//   them. The job must be refused when it is saved, and the user must be
//   told why — in the builder, not just by the API.
// - ENG-2: a size filter applied per side. A source file that grew past
//   `maxSize` looked deleted, so a mirror deleted its backup copy.
// - ENG-4: an empty source (an unplugged drive whose mount point still
//   exists) mirrored to an empty destination.
//
// Every assertion is about the folders on disk, after the run has ended.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  waitForTerminalRuns,
  setAllowedRootsViaApi,
  writeFileRel,
  setMtimeRel,
  readRel,
  existsRel,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';
import path from 'node:path';

const PER_TEST_TIMEOUT_MS = 90_000;

test.describe('Mirror safety — no green run that loses data', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let dirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (dirs) {
      await cleanupRealSync(dirs);
      dirs = null;
    }
  });

  test('ENG-1: the builder refuses a destination that contains the source, and says why', async () => {
    dirs = makeRealSyncDirs('sv-eng1');
    // The source lives INSIDE the folder chosen as destination.
    const source = path.join(dirs.destDir, 'Docs');
    writeFileRel(source, 'thesis.docx', 'my only copy');

    const { app, page } = await launchRealApp(dirs.userDataDir, { SYNCVAULT_SKIP_DIALOGS: '1' });
    try {
      await setAllowedRootsViaApi(page, [dirs.destDir]);
      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.getByTestId('simple-template-custom').click();
      await page.getByTestId('simple-name').fill('Nested');
      await page.getByTestId('simple-source-0').fill(source);
      await page.getByTestId('simple-destination').fill(dirs.destDir);
      await page.getByTestId('simple-when-manual').check();
      await page.getByTestId('simple-save').click();

      await expect(page.getByText(/Quellordner liegt innerhalb des Zielordners/)).toBeVisible({
        timeout: 10_000,
      });
      // Still on the builder: nothing was saved.
      await expect(page.getByTestId('simple-save')).toBeVisible();
      const jobs = await page.evaluate(async () => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://127.0.0.1:7432/api/jobs', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        return ((await res.json()) as { data: unknown[] }).data.length;
      });
      expect(jobs).toBe(0);
      expect(readRel(source, 'thesis.docx')).toBe('my only copy');
    } finally {
      await app.close();
    }
  });

  test('ENG-2: a mirror never deletes the backup of a file the size filter left out', async () => {
    dirs = makeRealSyncDirs('sv-eng2');
    // The source file grew past maxSize; the destination holds its backup.
    writeFileRel(dirs.sourceDir, 'f.txt', 'now twenty-two bytes!!');
    writeFileRel(dirs.destDir, 'f.txt', 'old');
    writeFileRel(dirs.sourceDir, 'small.txt', 'ok');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'ENG-2 mirror',
        type: 'sync-one',
        deleteOrphans: true,
        filters: { maxSize: 10 },
      });
      await clickStartInUi(page, jobId);
      await waitForTerminalRuns(page, jobId);

      expect(readRel(dirs.destDir, 'small.txt')).toBe('ok');
      expect(existsRel(dirs.destDir, 'f.txt')).toBe(true);
      expect(readRel(dirs.destDir, 'f.txt')).toBe('old');
    } finally {
      await app.close();
    }
  });

  test('ENG-2: a two-way sync never copies a stale small copy over a newer filtered-out file', async () => {
    dirs = makeRealSyncDirs('sv-eng2-two');
    writeFileRel(dirs.sourceDir, 'f.txt', 'now twenty-two bytes!!');
    writeFileRel(dirs.destDir, 'f.txt', 'old');
    // The destination copy is OLDER — it must never win.
    setMtimeRel(dirs.destDir, 'f.txt', Date.now() - 3_600_000);

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'ENG-2 two-way',
        type: 'sync-two',
        conflictStrategy: 'newer-wins',
        filters: { maxSize: 10 },
      });
      await clickStartInUi(page, jobId);
      await waitForTerminalRuns(page, jobId);

      expect(readRel(dirs.sourceDir, 'f.txt')).toBe('now twenty-two bytes!!');
    } finally {
      await app.close();
    }
  });

  test('ENG-4: an empty source never empties the destination, and the run is not green', async () => {
    dirs = makeRealSyncDirs('sv-eng4');
    writeFileRel(dirs.destDir, 'a.txt', 'backup-a');
    writeFileRel(dirs.destDir, 'sub/b.txt', 'backup-b');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'ENG-4 empty source',
        type: 'sync-one',
        deleteOrphans: true,
      });
      await clickStartInUi(page, jobId);
      const runs = await waitForTerminalRuns(page, jobId);

      expect(readRel(dirs.destDir, 'a.txt')).toBe('backup-a');
      expect(readRel(dirs.destDir, 'sub/b.txt')).toBe('backup-b');
      expect(runs[0]?.status).not.toBe('success');
    } finally {
      await app.close();
    }
  });
});
