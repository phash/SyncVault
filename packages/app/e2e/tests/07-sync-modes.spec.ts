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

  // ── E1.2 — sync-one mode deletes dest-only orphans (deleteOrphans=true) ──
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
        // FIND-1: orphan deletion is opt-in; a mirror must request it.
        deleteOrphans: true,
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

  // ── E1.2b — sync-one with deleteOrphans=false KEEPS dest-only files ──────
  // Regression guard for FIND-1 (silent data loss): a one-way sync that did
  // not opt into orphan deletion must never delete destination-only files.
  test('sync-one: keeps dest-only orphans when deleteOrphans=false', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e1-sync-one-keep'));

    writeFileRel(dirs.sourceDir, 'a.txt', 'source-a');
    writeFileRel(dirs.destDir, 'orphan.txt', 'must-survive');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E1.2b sync-one keep',
        type: 'sync-one',
        deleteOrphans: false,
      });
      await clickStartInUi(page, jobId);

      await waitForDest(dirs.destDir, (paths) => paths.includes('a.txt'));

      // The orphan must still be present and untouched.
      expect(existsRel(dirs.destDir, 'orphan.txt')).toBe(true);
      expect(readRel(dirs.destDir, 'orphan.txt')).toBe('must-survive');
    } finally {
      await app.close();
    }
  });

  // ── E1.3 — sync-two mode merges bidirectionally ─────────────────────
  // Was .fixme()'d before the ENGINE-B1 fix. SyncAction now carries a
  // `direction` field that SyncExecutor honours; reverse-copy actions
  // read from destRoot and write to sourceRoot, so dest-only files
  // propagate back to source correctly.
  test('sync-two: merges both directions when each side has unique files', async () => {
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
  // Was .fixme()'d before the ENGINE-B1 fix. See the comment on E1.3.
  test('sync-two + newer-wins: newer dest wins over older source (reverse copy)', async () => {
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

  // ── E1.7 — a mirror saved from the advanced editor stays a mirror ──────
  // Review 2026-11-12 #4 / #6: saving an existing job from the advanced
  // editor either failed (it was routed into a job-to-workflow conversion the
  // service refused) or — on the job path — stored it as a plain copy job
  // with deleteOrphans false. Both are checked here on disk: after a rename in
  // the advanced editor the mirror still removes the destination-only file.
  test('sync-one: a rename in the advanced editor keeps the mirror deleting orphans', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e1-advanced-mirror'));

    writeFileRel(dirs.sourceDir, 'a.txt', 'source-a');
    writeFileRel(dirs.destDir, 'orphan.txt', 'only-in-dest');

    const { app, page } = await launchRealApp(dirs.userDataDir, { SYNCVAULT_SKIP_DIALOGS: '1' });
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E1.7 mirror',
        type: 'sync-one',
        conflictStrategy: 'source-wins',
        deleteOrphans: true,
      });

      await page.keyboard.press('Control+2');
      const card = page.getByRole('listitem', { name: 'E1.7 mirror' });
      await expect(card).toBeVisible({ timeout: 10_000 });
      await card.getByRole('button', { name: 'Bearbeiten' }).click();
      await page.waitForSelector('[data-testid="simple-advanced-link"]', { timeout: 10_000 });
      await page.getByTestId('simple-advanced-link').click();
      await page.waitForSelector('[data-testid="pipeline-editor"]', { timeout: 10_000 });

      await page.getByTestId('pipeline-name-input').fill('E1.7 mirror renamed');
      await page.getByTestId('pipeline-save').click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

      const stored = await page.evaluate(async (id) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch(`http://127.0.0.1:7432/api/jobs/${id}`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const json = (await res.json()) as {
          data: { name: string; type: string; options: { deleteOrphans: boolean } };
        };
        return json.data;
      }, jobId);
      expect(stored.name).toBe('E1.7 mirror renamed');
      expect(stored.type).toBe('sync-one');
      expect(stored.options.deleteOrphans).toBe(true);

      await clickStartInUi(page, jobId);
      const final = await waitForDest(
        dirs.destDir,
        (paths) => paths.includes('a.txt') && !paths.includes('orphan.txt'),
      );
      expect(final.sort()).toEqual(['a.txt']);
      expect(existsRel(dirs.destDir, 'orphan.txt')).toBe(false);
    } finally {
      await app.close();
    }
  });
});
