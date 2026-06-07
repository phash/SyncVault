// ---------------------------------------------------------------------------
// SyncVault E2E — backup to a not-yet-existing destination (real sync)
// ---------------------------------------------------------------------------
// Regression for the production failure observed locally:
//
//   Job "Entwickelte Bilder → Tanne6" failed:
//   Root path does not exist: W:\entwickelte bilder
//
// The first run of a backup legitimately has NO destination folder yet
// (the network share `\\tanne6\Photos` had no `entwickelte bilder` subdir).
// The sync engine must treat a missing DESTINATION as an empty tree — copy
// everything and let the executor create the folder — instead of aborting
// with an error.
//
// Real-sync (NOT the renderer fetch mock) per the stability hard rule: every
// new sync-engine branch gets a Playwright test that runs the job via the UI
// Start button and asserts against the destination filesystem. The opposite
// case — a missing SOURCE must still fail — is unit-guarded in
// packages/service/src/services/sync-engine-service.spec.ts.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import path from 'node:path';
import { existsSync } from 'node:fs';
import {
  makeRealSyncDirs,
  writeFileRel,
  readRel,
  launchRealApp,
  cleanupRealSync,
  createJobViaApi,
  clickStartInUi,
  waitForDest,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

test.describe('Real sync — missing destination is created on the first backup run', () => {
  test.setTimeout(120_000);

  let dirs: RealSyncDirs;
  // One level BELOW the allocated dest dir, deliberately never created on
  // disk — this is the folder the sync run itself must create. Mirrors the
  // real `W:\entwickelte bilder` subdir that never existed on the share.
  let missingDest: string;

  test.beforeAll(() => {
    dirs = makeRealSyncDirs('sv-missing-dest');
    missingDest = path.join(dirs.destDir, 'created-by-sync');
    writeFileRel(dirs.sourceDir, 'photo.jpg', 'IMG-BYTES');
    writeFileRel(dirs.sourceDir, 'sub/nested.txt', 'nested-content');
  });

  test.afterAll(async () => {
    await cleanupRealSync(dirs);
  });

  test('copies the source into a destination folder that did not exist yet', async () => {
    // Precondition: the destination really is absent before the run.
    expect(existsSync(missingDest)).toBe(false);

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      // Points the job's destination at the non-existent subpath. The helper
      // seeds the FilePathPolicy allowlist with [sourceDir, missingDest];
      // resolveSafePath does not require the path to exist, so the run passes
      // the policy check and reaches the engine.
      const jobId = await createJobViaApi(page, dirs.sourceDir, missingDest, {
        name: 'Backup to missing dest',
        type: 'backup',
      });

      await clickStartInUi(page, jobId);

      const observed = await waitForDest(
        missingDest,
        (paths) => paths.includes('photo.jpg') && paths.includes('sub/nested.txt'),
        20_000,
      );

      // The destination folder was created and both files copied verbatim.
      expect(observed.sort()).toEqual(['photo.jpg', 'sub/nested.txt']);
      expect(existsSync(missingDest)).toBe(true);
      expect(readRel(missingDest, 'photo.jpg')).toBe('IMG-BYTES');
      expect(readRel(missingDest, 'sub/nested.txt')).toBe('nested-content');
    } finally {
      await app.close();
    }
  });
});
