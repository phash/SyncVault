// ---------------------------------------------------------------------------
// SyncVault E2E — Photo-Sync, review 2026-11-12
// ---------------------------------------------------------------------------
// Real photos (a minimal JPEG with an EXIF date) in a real tmp tree, scanned
// and organised through the real UI, asserted ON DISK afterwards.
//
// #73  Scan stays disabled until a destination is given
// #3   a plan of 1200 photos is applied in parts and every file lands
// #11  a second scan of the same folder plans no copies: the destination
//      keeps exactly one file per photo (no IMG-1.jpg)
// #108 a subfolder that cannot be read is listed, the rest is planned
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  setAllowedRootsViaApi,
  writeFileRel,
  collectRelativePaths,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 120_000;
const PHOTOS = 1200;

/** SOI + APP1(Exif: IFD0 → ExifIFD → DateTimeOriginal), then `tail`. */
function exifJpeg(date: string, tail: string): Buffer {
  const tiff = Buffer.alloc(64);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x8769, 10);
  tiff.writeUInt16LE(4, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(26, 18);
  tiff.writeUInt32LE(0, 22);
  tiff.writeUInt16LE(1, 26);
  tiff.writeUInt16LE(0x9003, 28);
  tiff.writeUInt16LE(2, 30);
  tiff.writeUInt32LE(20, 32);
  tiff.writeUInt32LE(44, 36);
  tiff.writeUInt32LE(0, 40);
  tiff.write(`${date}\0`, 44, 'ascii');
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const marker = Buffer.alloc(4);
  marker.writeUInt16BE(0xffe1, 0);
  marker.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    marker,
    payload,
    Buffer.from(tail),
    Buffer.from([0xff, 0xd9]),
  ]);
}

test.describe('Photo-Sync review 2026-11-12 — real files', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let currentDirs: RealSyncDirs | null = null;
  let locked: string | null = null;
  test.afterEach(async () => {
    if (locked) chmodSync(locked, 0o755);
    locked = null;
    if (currentDirs) {
      await cleanupRealSync(currentDirs);
      currentDirs = null;
    }
  });

  test('#3 #11 #73 #108 — organise 1200 photos, then a re-scan plans no copies', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e29-photo'));
    for (let i = 0; i < PHOTOS; i++) {
      const sub = i < PHOTOS / 2 ? '100CANON' : '101CANON';
      writeFileRel(
        dirs.sourceDir,
        join('DCIM', sub, `IMG_${String(i).padStart(4, '0')}.jpg`),
        exifJpeg('2024:03:15 10:00:00', `photo ${i}`),
      );
    }
    const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0;
    if (canDenyRead) {
      writeFileRel(
        dirs.sourceDir,
        join('locked', 'hidden.jpg'),
        exifJpeg('2024:03:15 10:00:00', 'x'),
      );
      locked = join(dirs.sourceDir, 'locked');
      chmodSync(locked, 0o000);
    }

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      await setAllowedRootsViaApi(page, [dirs.root]);
      await page.keyboard.press('Control+4');
      await page.getByTestId('page-photo-sync').waitFor();

      // #73: no destination, no scan.
      await page.getByTestId('photo-source-input').fill(dirs.sourceDir);
      await expect(page.getByTestId('scan-button')).toBeDisabled();
      await page.getByTestId('photo-dest-input').fill(dirs.destDir);
      await expect(page.getByTestId('scan-button')).toBeEnabled();

      await page.getByTestId('scan-button').click();
      const execute = page.getByTestId('execute-button');
      await expect(execute).toContainText(String(PHOTOS), { timeout: 60_000 });
      if (canDenyRead) {
        // #108: the unreadable folder is listed, not fatal.
        await expect(page.getByTestId('photo-failed-notice')).toBeVisible();
      }

      // #3: 1200 moves go out in two parts; every file lands.
      await execute.click();
      await expect(page.getByTestId('execute-result')).toContainText(
        `${PHOTOS} kopiert, 0 übersprungen, 0 fehlgeschlagen von ${PHOTOS}`,
        { timeout: 60_000 },
      );
      const landed = collectRelativePaths(dirs.destDir);
      expect(landed).toHaveLength(PHOTOS);
      expect(landed.every((p) => p.startsWith('2024/03/IMG_'))).toBe(true);

      // #11: the same folder again — nothing to copy, nothing new on disk.
      await page.getByTestId('scan-button').click();
      await expect(page.getByTestId('tab-duplicates')).toContainText(String(PHOTOS), {
        timeout: 60_000,
      });
      await expect(page.getByTestId('execute-button')).toHaveCount(0);
      expect(collectRelativePaths(dirs.destDir)).toHaveLength(PHOTOS);
    } finally {
      await app.close();
    }
  });
});
