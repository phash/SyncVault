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
import { existsSync, statSync } from 'node:fs';
import {
  makeRealSyncDirs,
  writeFileRel,
  readRel,
  launchRealApp,
  cleanupRealSync,
  createJobViaApi,
  clickStartInUi,
  waitForDest,
  waitForTerminalRuns,
  collectRelativePaths,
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

// ---------------------------------------------------------------------------
// Review 2026-11-12 #19 — the opposite case. A destination that CANNOT be
// reached (here: a path below a regular file; in the field: a drive that is
// not there) used to be read as "missing": the whole source was planned, every
// file failed at its own mkdir, and the run ended as a Warning with one error
// row per file. It must end as an Error, once, and write nothing.
// ---------------------------------------------------------------------------
test.describe('Real sync — an unreachable destination fails the run instead of every file', () => {
  test.setTimeout(120_000);

  let dirs: RealSyncDirs;
  let blocker: string;
  let unreachableDest: string;

  test.beforeAll(() => {
    dirs = makeRealSyncDirs('sv-unreachable-dest');
    // A regular FILE where a folder would have to be.
    writeFileRel(dirs.destDir, 'not-a-folder', 'I am a file');
    blocker = path.join(dirs.destDir, 'not-a-folder');
    unreachableDest = path.join(blocker, 'backup');
    writeFileRel(dirs.sourceDir, 'photo.jpg', 'IMG-BYTES');
    writeFileRel(dirs.sourceDir, 'sub/nested.txt', 'nested-content');
    writeFileRel(dirs.sourceDir, 'sub/second.txt', 'second-content');
  });

  test.afterAll(async () => {
    await cleanupRealSync(dirs);
  });

  test('ends as an Error with one reason and leaves the destination untouched', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, unreachableDest, {
        name: 'Backup to unreachable dest',
        type: 'backup',
      });

      await clickStartInUi(page, jobId);

      // A failed run leaves no trace on disk: wait for the run row itself.
      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe('error');
      expect(runs[0]?.errorMessage).toContain('Destination is not reachable');
      expect(runs[0]?.filesCopied).toBe(0);

      // One error line for the run — not one per source file.
      const runId = runs[0]?.id ?? '';
      const errorRows = await page.evaluate(async (id) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch(`http://127.0.0.1:7432/api/runs/${id}?limit=200`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error(`GET /api/runs/:id failed: ${res.status}`);
        const json = (await res.json()) as { data: { logs: Array<{ level: string }> } };
        return json.data.logs.filter((l) => l.level === 'error').length;
      }, runId);
      expect(errorRows).toBe(1);

      // On disk: the blocking file is still a file with its content, and
      // nothing else appeared in the destination.
      expect(statSync(blocker).isFile()).toBe(true);
      expect(readRel(dirs.destDir, 'not-a-folder')).toBe('I am a file');
      expect(collectRelativePaths(dirs.destDir)).toEqual(['not-a-folder']);
    } finally {
      await app.close();
    }
  });
});
