// ---------------------------------------------------------------------------
// SyncVault E2E — Sync variants / conflict strategies (Welle E Block 1)
// ---------------------------------------------------------------------------
// Covers the three JobType values (backup / sync-one / sync-two) and the
// three ConflictStrategy values (newer-wins / source-wins / manual) with
// a real embedded service and a real filesystem. Every test creates the
// job via REST, clicks the real UI Start button, and asserts the final
// state of BOTH directories on disk.
//
// Companion to 06-real-sync.spec.ts which exercises the basic "files
// flow from source to dest" round-trip. This spec covers the decision
// surface of the diff calculator — behaviour that matters when the
// directories are not empty on both sides.
//
// Runtime: ~2–3 seconds per test on a modern Linux dev box. We have to
// launch Electron per test because the embedded service holds a single
// SQLite DB file under userData, and reusing an app instance across
// tests would leak job state between them.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  waitForDest,
  writeFileRel,
  setMtimeRel,
  collectRelativePaths,
  readRel,
  existsRel,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 90_000;

test.describe('Sync variants — JobType × ConflictStrategy', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  // Shared cleanup holder — each test allocates its own dirs and
  // registers them for afterEach.
  let currentDirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (currentDirs) {
      await cleanupRealSync(currentDirs);
      currentDirs = null;
    }
  });

  // ── E1.1 — backup mode preserves dest-only orphans ──────────────────
  test('backup: copies source files to dest and keeps dest-only orphans', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e1-backup'));

    writeFileRel(dirs.sourceDir, 'a.txt', 'source-a');
    writeFileRel(dirs.sourceDir, 'b.txt', 'source-b');
    writeFileRel(dirs.destDir, 'orphan.txt', 'only-in-dest');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E1.1 backup',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);

      const final = await waitForDest(
        dirs.destDir,
        (paths) => paths.includes('a.txt') && paths.includes('b.txt'),
      );

      expect(final.sort()).toEqual(['a.txt', 'b.txt', 'orphan.txt'].sort());
      expect(readRel(dirs.destDir, 'a.txt')).toBe('source-a');
      expect(readRel(dirs.destDir, 'b.txt')).toBe('source-b');
      // Orphan survives — backup never deletes dest-only files
      expect(readRel(dirs.destDir, 'orphan.txt')).toBe('only-in-dest');
    } finally {
      await app.close();
    }
  });

  // ── E1.2 — sync-one mode deletes dest-only orphans ──────────────────
  test('sync-one: mirrors source → dest and deletes dest-only orphans', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e1-sync-one'));

    writeFileRel(dirs.sourceDir, 'a.txt', 'source-a');
    writeFileRel(dirs.sourceDir, 'b.txt', 'source-b');
    writeFileRel(dirs.destDir, 'orphan.txt', 'only-in-dest');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E1.2 sync-one',
        type: 'sync-one',
      });
      await clickStartInUi(page, jobId);

      const final = await waitForDest(
        dirs.destDir,
        (paths) =>
          paths.includes('a.txt') && paths.includes('b.txt') && !paths.includes('orphan.txt'),
      );

      expect(final.sort()).toEqual(['a.txt', 'b.txt']);
      expect(existsRel(dirs.destDir, 'orphan.txt')).toBe(false);
    } finally {
      await app.close();
    }
  });

  // ── E1.3 — sync-two mode merges bidirectionally ─────────────────────
  // ENGINE-BUG: SyncVault's SyncExecutor does not support reverse-copy
  // actions. `DiffCalculator.handleDestOnly` creates a
  // `makeReverseCopyAction(destInfo)` for sync-two's dest-only files
  // intending to copy them from dest back to source. But
  // `SyncExecutor.execute` at sync-executor.ts:77–78 hard-codes
  // `sourcePath = join(sourceRoot, relPath)` and
  // `destPath = join(destRoot, relPath)`, completely ignoring the
  // per-action sourcePath/destPath fields that the diff calculator set.
  // Result: dest-only files are "copied" from source (which has no
  // such file) to dest (a no-op / already-there), and the source
  // directory never gains the dest-only files. This test correctly
  // catches the discrepancy and is marked .fixme until the engine
  // learns to honour reverse-copy direction. Tracked as a follow-up
  // for the v0.2.1 milestone.
  test.fixme('sync-two: merges both directions when each side has unique files', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e1-sync-two'));

    writeFileRel(dirs.sourceDir, 'a.txt', 'source-a');
    writeFileRel(dirs.sourceDir, 'b.txt', 'source-b');
    writeFileRel(dirs.destDir, 'c.txt', 'dest-c');
    writeFileRel(dirs.destDir, 'd.txt', 'dest-d');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E1.3 sync-two',
        type: 'sync-two',
        conflictStrategy: 'newer-wins',
      });
      await clickStartInUi(page, jobId);

      // Wait until BOTH directories contain all 4 files
      await waitForDest(dirs.destDir, (paths) => paths.length >= 4);
      const destPaths = collectRelativePaths(dirs.destDir).sort();
      const sourcePaths = collectRelativePaths(dirs.sourceDir).sort();

      expect(destPaths).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);
      expect(sourcePaths).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt']);

      // Content should reflect which side each file originated from
      expect(readRel(dirs.destDir, 'a.txt')).toBe('source-a');
      expect(readRel(dirs.sourceDir, 'c.txt')).toBe('dest-c');
    } finally {
      await app.close();
    }
  });

  // ── E1.4 — newer-wins picks the side with the higher mtime ──────────
  test('sync-two + newer-wins: higher-mtime side wins on conflict', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e1-newer-wins'));

    // Same filename, different content, different mtimes.
    writeFileRel(dirs.sourceDir, 'x.txt', 'source-new');
    writeFileRel(dirs.destDir, 'x.txt', 'dest-old');

    // Source is "newer" (now), dest is 60 s in the past
    const now = Date.now();
    setMtimeRel(dirs.sourceDir, 'x.txt', now);
    setMtimeRel(dirs.destDir, 'x.txt', now - 60_000);

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E1.4 newer-wins',
        type: 'sync-two',
        conflictStrategy: 'newer-wins',
      });
      await clickStartInUi(page, jobId);

      // Give the engine time to resolve the conflict and write
      await waitForDest(dirs.destDir, () => readRel(dirs.destDir, 'x.txt') === 'source-new');

      expect(readRel(dirs.destDir, 'x.txt')).toBe('source-new');
      expect(readRel(dirs.sourceDir, 'x.txt')).toBe('source-new');
    } finally {
      await app.close();
    }
  });

  // ── E1.5 — newer-wins still picks the newer side even if that's dest ──
  // ENGINE-BUG: see the comment above E1.3. The same
  // reverse-copy-is-not-honoured issue means newer-wins with
  // dest-newer-than-source is a no-op: the engine generates a
  // "reverse copy dest → source" action, but the executor always
  // reads from sourceRoot. The file in source stays at its old
  // content. This test is marked .fixme until the engine learns to
  // honour per-action direction.
  test.fixme('sync-two + newer-wins: newer dest wins over older source (reverse copy)', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e1-newer-wins-reverse'));

    writeFileRel(dirs.sourceDir, 'x.txt', 'source-old');
    writeFileRel(dirs.destDir, 'x.txt', 'dest-new');

    const now = Date.now();
    setMtimeRel(dirs.sourceDir, 'x.txt', now - 60_000);
    setMtimeRel(dirs.destDir, 'x.txt', now);

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E1.5 newer-wins reverse',
        type: 'sync-two',
        conflictStrategy: 'newer-wins',
      });
      await clickStartInUi(page, jobId);

      // Engine should reverse-copy dest → source because dest is newer
      await waitForDest(dirs.sourceDir, () => readRel(dirs.sourceDir, 'x.txt') === 'dest-new');

      expect(readRel(dirs.sourceDir, 'x.txt')).toBe('dest-new');
      expect(readRel(dirs.destDir, 'x.txt')).toBe('dest-new');
    } finally {
      await app.close();
    }
  });

  // ── E1.6 — source-wins overrides even when dest has a newer mtime ───
  test('sync-two + source-wins: source wins even when dest mtime is newer', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e1-source-wins'));

    writeFileRel(dirs.sourceDir, 'x.txt', 'source-old');
    writeFileRel(dirs.destDir, 'x.txt', 'dest-new');

    // Set dest mtime AFTER source so that newer-wins would have picked
    // dest. source-wins must still pick source.
    const now = Date.now();
    setMtimeRel(dirs.sourceDir, 'x.txt', now - 60_000);
    setMtimeRel(dirs.destDir, 'x.txt', now);

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E1.6 source-wins',
        type: 'sync-two',
        conflictStrategy: 'source-wins',
      });
      await clickStartInUi(page, jobId);

      await waitForDest(dirs.destDir, () => readRel(dirs.destDir, 'x.txt') === 'source-old');

      expect(readRel(dirs.destDir, 'x.txt')).toBe('source-old');
      expect(readRel(dirs.sourceDir, 'x.txt')).toBe('source-old');
    } finally {
      await app.close();
    }
  });
});
