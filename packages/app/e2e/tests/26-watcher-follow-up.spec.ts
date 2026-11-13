// ---------------------------------------------------------------------------
// SyncVault E2E — a file change during a run is synced afterwards
// (review 2026-11-12 #9, real service, real filesystem)
// ---------------------------------------------------------------------------
// A job with the default "automatically on change" trigger. While a long run
// is under way, the user saves a file the run has ALREADY copied. The watcher
// fires during the run. Before the fix that trigger was dropped as "already
// running" (plus an "Übersprungen" row) and the run ended green with the old
// content at the destination — for a folder then left alone, forever.
//
// Now ONE follow-up run starts after the run has ended. The assertion is on
// the destination file's content, not on a status.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import {
  makeRealSyncDirs,
  writeFileRel,
  readRel,
  existsRel,
  launchRealApp,
  cleanupRealSync,
  createJobViaApi,
  clickStartInUi,
  listRunsForJobViaApi,
  waitForTerminalRuns,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

/** Enough small files that the run outlasts the watcher's debounce. */
const FILLER_FILES = 6_000;
const FIRST = '0000-first.txt';

test.describe('Real sync — a file saved during a run reaches the destination', () => {
  test.setTimeout(180_000);

  let dirs: RealSyncDirs;

  test.beforeAll(() => {
    dirs = makeRealSyncDirs('sv-watcher-follow-up');
    writeFileRel(dirs.sourceDir, FIRST, 'version 1');
    for (let i = 0; i < FILLER_FILES; i++) {
      writeFileRel(dirs.sourceDir, `fill/${String(i).padStart(5, '0')}.txt`, `filler ${i}`);
    }
  });

  test.afterAll(async () => {
    await cleanupRealSync(dirs);
  });

  test('one follow-up run copies the change, and no run is recorded as skipped', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'Automatisch bei Änderung',
        // What the simple builder saves for "automatically": changed + added.
        triggers: [
          { type: 'file-watcher', debounceMs: 200 },
          { type: 'file-added', debounceMs: 200 },
        ],
      });

      await clickStartInUi(page, jobId);

      // The run has copied the first file and is still going.
      const deadline = Date.now() + 60_000;
      while (!existsRel(dirs.destDir, FIRST) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(readRel(dirs.destDir, FIRST)).toBe('version 1');
      writeFileRel(dirs.sourceDir, FIRST, 'version 2 - saved during the run');
      const during = await listRunsForJobViaApi(page, jobId);
      expect(
        during.map((r) => r.status),
        'the change must land while the first run is still running',
      ).toEqual(['running']);

      // No manual start: the follow-up brings the new content. An overwrite
      // moves the old file into the undo trash before the new one is renamed
      // into place, so the name is briefly absent: read that as "not yet".
      await expect
        .poll(() => safeRead(dirs.destDir, FIRST), { timeout: 90_000, intervals: [250] })
        .toBe('version 2 - saved during the run');

      const runs = await waitForTerminalRuns(page, jobId, { minRuns: 2, timeoutMs: 60_000 });
      expect(runs.filter((r) => r.status === 'skipped')).toEqual([]);
      expect(runs.map((r) => r.status)).toEqual(['success', 'success']);

      // One follow-up, not a chain.
      await new Promise((r) => setTimeout(r, 3_000));
      expect(await listRunsForJobViaApi(page, jobId)).toHaveLength(2);
    } finally {
      await app.close();
    }
  });
});

/** `readRel`, but `null` when the file vanished between the check and the read. */
function safeRead(baseDir: string, relPath: string): string | null {
  try {
    return readRel(baseDir, relPath);
  } catch {
    return null;
  }
}
