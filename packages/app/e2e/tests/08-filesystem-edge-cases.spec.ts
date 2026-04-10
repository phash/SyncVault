// ---------------------------------------------------------------------------
// SyncVault E2E — Filesystem edge cases (Welle E Block 6)
// ---------------------------------------------------------------------------
// Real-sync stress tests that exercise the filesystem adapter against
// cases that unit tests don't naturally catch:
//
//   1. A single large file (5 MB) — verifies the stream pipe doesn't
//      buffer the whole payload in memory, no content corruption.
//   2. A lot of small files (200 files) — throughput smoke + glob and
//      scan tree traversal. Smaller than the original 500 proposal
//      because each file still takes ~1 ms of filesystem overhead and
//      we don't want a 10 s test on the CI box.
//   3. Deep directory nesting (8 levels) — validates the recursive
//      scanner and path construction across drive-root boundaries.
//   4. Unicode filenames — CJK, emoji, combining accents, cyrillic.
//      NTFS, ext4, and APFS all handle these differently and the
//      adapter has to stay byte-accurate for every cell.
//
// Every test launches its own Electron instance (same reason as 07)
// and asserts against the real destination directory after syncing.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { statSync } from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  waitForDest,
  writeFileRel,
  collectRelativePaths,
  readRel,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 120_000;

test.describe('Filesystem edge cases', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let currentDirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (currentDirs) {
      await cleanupRealSync(currentDirs);
      currentDirs = null;
    }
  });

  // ── E6.1 — Large file round-trip (5 MB) ─────────────────────────────
  test('large file: 5 MB payload copies without corruption', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e6-large-file'));

    // 5 MB of deterministic, non-compressible content (base64-like) so
    // any partial write or truncation shows as a byte diff.
    const chunk = 'SyncVault-LargeFile-test-chunk-0123456789abcdef-'; // 49 chars
    const target = 5 * 1024 * 1024; // 5 MB
    const payload = chunk.repeat(Math.ceil(target / chunk.length)).slice(0, target);
    writeFileRel(dirs.sourceDir, 'big.bin', payload);

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E6.1 large file',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);

      // Wait until the dest file exists AND has the full size
      await waitForDest(
        dirs.destDir,
        (paths) => {
          if (!paths.includes('big.bin')) return false;
          try {
            return statSync(path.join(dirs.destDir, 'big.bin')).size === target;
          } catch {
            return false;
          }
        },
        30_000,
      );

      const destSize = statSync(path.join(dirs.destDir, 'big.bin')).size;
      expect(destSize, 'file size match').toBe(target);

      const actual = readRel(dirs.destDir, 'big.bin');
      expect(actual.length).toBe(target);
      // Full-string compare is slow for 5 MB but we want byte accuracy.
      // Use a cheap hash-like check first and full compare on mismatch.
      expect(actual === payload, 'file content byte-equal').toBe(true);
    } finally {
      await app.close();
    }
  });

  // ── E6.2 — Many small files ─────────────────────────────────────────
  test('many small files: 200 files synced in a single run', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e6-many-files'));

    const FILE_COUNT = 200;
    const expectedPaths: string[] = [];
    for (let i = 0; i < FILE_COUNT; i++) {
      const name = `file-${String(i).padStart(3, '0')}.txt`;
      writeFileRel(dirs.sourceDir, name, `content-${i}\n`);
      expectedPaths.push(name);
    }

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E6.2 many small files',
        type: 'backup',
      });

      const startTs = Date.now();
      await clickStartInUi(page, jobId);

      const final = await waitForDest(dirs.destDir, (paths) => paths.length >= FILE_COUNT, 60_000);
      const elapsedMs = Date.now() - startTs;

      expect(final.length).toBe(FILE_COUNT);
      expect(final.sort()).toEqual(expectedPaths.sort());

      // Spot-check content on a few random files
      for (const idx of [0, 47, 99, 173, 199]) {
        const name = `file-${String(idx).padStart(3, '0')}.txt`;
        expect(readRel(dirs.destDir, name)).toBe(`content-${idx}\n`);
      }

      console.log(`E6.2: ${FILE_COUNT} files synced in ${elapsedMs} ms`);
      // Sanity ceiling — 200 tiny files under 60 s is extremely lenient
      // on any reasonable box. If this fires, the scanner or the
      // adapter regressed.
      expect(elapsedMs).toBeLessThan(60_000);
    } finally {
      await app.close();
    }
  });

  // ── E6.3 — Deep directory nesting ───────────────────────────────────
  test('deep nesting: 8-level-deep path round-trips without truncation', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e6-deep-nesting'));

    const deepPath = 'a/b/c/d/e/f/g/h/leaf.txt';
    writeFileRel(dirs.sourceDir, deepPath, 'leaf-content');

    // Also drop a sibling at each level to prove the scanner walks
    // them all, not just the leaf branch.
    const siblings = [
      'a/sibling.txt',
      'a/b/sibling.txt',
      'a/b/c/sibling.txt',
      'a/b/c/d/sibling.txt',
      'a/b/c/d/e/sibling.txt',
      'a/b/c/d/e/f/sibling.txt',
      'a/b/c/d/e/f/g/sibling.txt',
    ];
    for (const s of siblings) writeFileRel(dirs.sourceDir, s, `at-${s.split('/').length - 1}`);

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E6.3 deep nesting',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);

      await waitForDest(
        dirs.destDir,
        (paths) => paths.includes(deepPath) && paths.length >= siblings.length + 1,
      );

      const final = collectRelativePaths(dirs.destDir);
      expect(final).toContain(deepPath);
      for (const s of siblings) expect(final).toContain(s);

      expect(readRel(dirs.destDir, deepPath)).toBe('leaf-content');
      expect(readRel(dirs.destDir, 'a/b/c/d/e/f/g/sibling.txt')).toBe('at-7');
    } finally {
      await app.close();
    }
  });

  // ── E6.4 — Unicode filenames (CJK, cyrillic, emoji, accents) ────────
  test('unicode filenames: CJK, cyrillic, emoji, combining accents all survive', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e6-unicode'));

    const unicodeFiles: Array<{ name: string; content: string }> = [
      { name: 'Grüße.txt', content: 'german-umlaut' },
      { name: 'résumé.txt', content: 'french-accents' },
      { name: 'Здравствуйте.txt', content: 'cyrillic' },
      { name: '你好.txt', content: 'chinese-simplified' },
      { name: 'こんにちは.txt', content: 'japanese-hiragana' },
      { name: 'emoji-🎉-test.txt', content: 'emoji-party' },
      { name: 'ñoño.txt', content: 'spanish-tilde' },
    ];

    for (const f of unicodeFiles) {
      writeFileRel(dirs.sourceDir, f.name, f.content);
    }

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E6.4 unicode',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);

      await waitForDest(dirs.destDir, (paths) => paths.length >= unicodeFiles.length);

      const final = collectRelativePaths(dirs.destDir).sort();
      const expected = unicodeFiles.map((f) => f.name).sort();
      expect(final).toEqual(expected);

      for (const f of unicodeFiles) {
        expect(readRel(dirs.destDir, f.name), `content of ${f.name}`).toBe(f.content);
      }
    } finally {
      await app.close();
    }
  });
});
