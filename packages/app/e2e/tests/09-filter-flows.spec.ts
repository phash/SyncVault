// ---------------------------------------------------------------------------
// SyncVault E2E — Filter flows (Welle E Block 2)
// ---------------------------------------------------------------------------
// Verifies that the `FileFilter` (job.filters) is honoured end-to-end:
// real job → real scanner → real adapter → real filesystem. The scanner
// unit tests in packages/core/src/sync-engine/file-scanner.spec.ts
// cover the filter primitive in isolation; these tests prove the
// filter wiring survives every layer in between.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  writeFileRel,
  collectRelativePaths,
  existsRel,
  waitForTerminalRuns,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 90_000;

test.describe('Filter flows — include / exclude / size / hidden', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let currentDirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (currentDirs) {
      await cleanupRealSync(currentDirs);
      currentDirs = null;
    }
  });

  // ── E2.1 — include glob: only *.txt makes it through ────────────────
  test('include [*.txt]: only txt files land in destination', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e2-include'));

    writeFileRel(dirs.sourceDir, 'doc.txt', 'text file');
    writeFileRel(dirs.sourceDir, 'notes.txt', 'more text');
    writeFileRel(dirs.sourceDir, 'image.bin', Buffer.from([0xff, 0xd8]));
    writeFileRel(dirs.sourceDir, 'data.json', '{}');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E2.1 include glob',
        type: 'backup',
        filters: { include: ['*.txt'] },
      });
      await clickStartInUi(page, jobId);

      // Run must have ended before the negative assertions below mean anything.
      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs.map((r) => r.status)).toEqual(['success']);

      const final = collectRelativePaths(dirs.destDir).sort();
      expect(final).toEqual(['doc.txt', 'notes.txt']);
      expect(existsRel(dirs.destDir, 'image.bin')).toBe(false);
      expect(existsRel(dirs.destDir, 'data.json')).toBe(false);
    } finally {
      await app.close();
    }
  });

  // ── E2.2 — exclude glob: node_modules never leaves ──────────────────
  test('exclude [node_modules/**]: matching paths are skipped', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e2-exclude'));

    writeFileRel(dirs.sourceDir, 'src/app.ts', 'real source');
    writeFileRel(dirs.sourceDir, 'src/util.ts', 'real util');
    writeFileRel(dirs.sourceDir, 'node_modules/foo/index.js', 'vendor');
    writeFileRel(dirs.sourceDir, 'node_modules/bar/package.json', '{}');
    writeFileRel(dirs.sourceDir, 'package.json', '{"name":"keep"}');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E2.2 exclude node_modules',
        type: 'backup',
        filters: { exclude: ['node_modules/**', '**/node_modules/**'] },
      });
      await clickStartInUi(page, jobId);

      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs.map((r) => r.status)).toEqual(['success']);

      const final = collectRelativePaths(dirs.destDir).sort();
      expect(final).toEqual(['package.json', 'src/app.ts', 'src/util.ts']);
      // Make sure the entire vendor tree stayed out
      expect(final.some((p) => p.startsWith('node_modules/'))).toBe(false);
    } finally {
      await app.close();
    }
  });

  // ── E2.3 — minSize / maxSize: size-bounded sync ─────────────────────
  test('minSize / maxSize: files outside the range are filtered out', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e2-size'));

    // 3 files at different sizes
    writeFileRel(dirs.sourceDir, 'tiny.txt', 'x'); // 1 byte
    writeFileRel(dirs.sourceDir, 'medium.txt', 'A'.repeat(2048)); // 2 KB
    writeFileRel(dirs.sourceDir, 'big.bin', 'Z'.repeat(64 * 1024)); // 64 KB

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E2.3 size filter',
        type: 'backup',
        // Range: 1 KB .. 10 KB (inclusive)
        filters: { minSize: 1024, maxSize: 10 * 1024 },
      });
      await clickStartInUi(page, jobId);

      // Negative assertions only mean something once the run has ENDED — a
      // fixed sleep would pass while tiny/big were still on their way.
      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs.map((r) => r.status)).toEqual(['success']);

      const final = collectRelativePaths(dirs.destDir).sort();
      expect(final).toEqual(['medium.txt']);
      expect(existsRel(dirs.destDir, 'tiny.txt')).toBe(false);
      expect(existsRel(dirs.destDir, 'big.bin')).toBe(false);
    } finally {
      await app.close();
    }
  });

  // ── E2.4a — default filter skips hidden dotfiles ────────────────────
  test('includeHidden default: dotfiles are skipped', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e2-hidden-default'));

    writeFileRel(dirs.sourceDir, 'visible.txt', 'visible');
    writeFileRel(dirs.sourceDir, '.hidden', 'secret');
    writeFileRel(dirs.sourceDir, '.env', 'SECRET=1');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E2.4a hidden default',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);

      // Wait for the run to end before asserting the dotfiles are absent.
      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs.map((r) => r.status)).toEqual(['success']);

      const final = collectRelativePaths(dirs.destDir).sort();
      expect(final).toEqual(['visible.txt']);
      expect(existsRel(dirs.destDir, '.hidden')).toBe(false);
      expect(existsRel(dirs.destDir, '.env')).toBe(false);
    } finally {
      await app.close();
    }
  });

  // ── E2.4b — includeHidden: true surfaces dotfiles ───────────────────
  test('includeHidden: true: dotfiles travel to destination', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e2-hidden-on'));

    writeFileRel(dirs.sourceDir, 'visible.txt', 'visible');
    writeFileRel(dirs.sourceDir, '.hidden', 'secret');
    writeFileRel(dirs.sourceDir, '.env', 'SECRET=1');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E2.4b hidden enabled',
        type: 'backup',
        filters: { includeHidden: true },
      });
      await clickStartInUi(page, jobId);

      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs.map((r) => r.status)).toEqual(['success']);

      const final = collectRelativePaths(dirs.destDir).sort();
      expect(final).toContain('visible.txt');
      expect(final).toContain('.hidden');
      expect(final).toContain('.env');
    } finally {
      await app.close();
    }
  });
});
