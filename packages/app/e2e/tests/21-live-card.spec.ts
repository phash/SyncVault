// ---------------------------------------------------------------------------
// SyncVault E2E — the live job card of a running Sicherung (0.10.4 §B)
// ---------------------------------------------------------------------------
// Real 7-Zip, real files, real service. Pins:
//   - B.2/B.3: while a 7z Sicherung packs, its card names the step in words
//     ("Schritt 3 von 4: Archiv packen (7z)") and shows a REAL percent read
//     from 7-Zip's -bsp1 output — not a frozen file count.
//   - B.4: the running status dot has exactly one calm animation, and none
//     under "reduce motion" (the old global rule made endless animations
//     strobe).
// And, as in every real-sync spec: the archive really is on the disk.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Locator, Page } from 'playwright';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  launchRealApp,
  writeFileRel,
  cleanupRealSync,
  createBackupWorkflowViaApi,
  clickStartInUi,
  listArchiveEntries,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 180_000;
/**
 * Random bytes cannot be compressed away: 2 × 20 × 2.5 MB keeps 7-Zip busy
 * for several seconds on the dev host — long enough to look at the card.
 */
const FILES_PER_SOURCE = 20;
const FILE_BYTES = 2_500_000;

let dirs: RealSyncDirs;
let app: ElectronApplication;
let page: Page;
let srcA: string;
let srcB: string;

function fillSource(dir: string, prefix: string): void {
  for (let i = 0; i < FILES_PER_SOURCE; i++) {
    writeFileRel(dir, `${prefix}${i}.bin`, randomBytes(FILE_BYTES));
  }
}

async function startSevenZipBackup(): Promise<string> {
  fillSource(srcA, 'a');
  fillSource(srcB, 'b');
  const id = await createBackupWorkflowViaApi(page, {
    name: 'livecard',
    sources: [srcA, srcB],
    destDir: dirs.destDir,
    format: '7z',
    nameTemplate: 'livecard_%YYYY%MM%DD_%HH%mm%ss',
    keepCount: 3,
  });
  await clickStartInUi(page, id);
  return id;
}

/** The card of a RUNNING workflow — its Stop button exists only while it runs. */
function runningCard(id: string): Locator {
  return page.locator('.sv-job-card', { has: page.getByTestId(`job-stop-${id}`) });
}

/** Wait for the run to end (Start comes back), then prove the archive is on the disk. */
async function expectArchiveOnDisk(id: string): Promise<void> {
  await expect(page.getByTestId(`job-start-${id}`)).toBeVisible({ timeout: 120_000 });
  const archives = fs.readdirSync(dirs.destDir).filter((n) => n.endsWith('.7z'));
  expect(archives).toHaveLength(1);
  const entries = listArchiveEntries(path.join(dirs.destDir, archives[0] ?? ''));
  expect(entries).toContain('a/a0.bin');
  expect(entries).toContain(`b/b${FILES_PER_SOURCE - 1}.bin`);
}

test.describe('live job card — running 7z Sicherung', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  test.beforeEach(async () => {
    dirs = makeRealSyncDirs('sv-livecard');
    srcA = path.join(dirs.root, 'a');
    srcB = path.join(dirs.root, 'b');
    fs.mkdirSync(srcA, { recursive: true });
    fs.mkdirSync(srcB, { recursive: true });
    ({ app, page } = await launchRealApp(dirs.userDataDir));
  });

  test.afterEach(async () => {
    await app.close();
    await cleanupRealSync(dirs);
  });

  test('a running 7z Sicherung names its step and shows a real percent', async () => {
    const id = await startSevenZipBackup();

    const step = page.getByTestId(`workflow-live-step-${id}`);
    await expect(step).toContainText('Schritt 3 von 4', { timeout: 30_000 });
    await expect(step).toContainText('Archiv packen (7z)');
    await expect(step).toContainText('Läuft seit');
    // Determinate: a number from 7-Zip, not a sweep.
    await expect(page.getByTestId(`workflow-live-percent-${id}`)).toHaveText(/^\d{1,3}\s?%$/, {
      timeout: 30_000,
    });
    await expect(page.getByTestId(`workflow-live-bar-${id}`)).toHaveAttribute(
      'aria-valuenow',
      /^\d{1,3}$/,
    );
    await expect(page.getByTestId(`workflow-live-heartbeat-${id}`)).toContainText(
      'Letzte Aktivität',
    );
    // A Sicherung cannot pause, so its card does not offer it.
    await expect(runningCard(id).getByRole('button', { name: 'Pausieren' })).toHaveCount(0);

    await expectArchiveOnDisk(id);
  });

  test('the running dot breathes calmly, and stands still under reduced motion', async () => {
    const id = await startSevenZipBackup();
    const dot = runningCard(id).locator('.sv-job-card__status--running');
    await expect(dot).toBeVisible({ timeout: 30_000 });

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const calm = await dot.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        name: style.animationName,
        duration: style.animationDuration,
        iterations: style.animationIterationCount,
      };
    });
    // ONE animation: a second one stacked on top would read "a, b".
    expect(calm).toEqual({ name: 'sv-status-breathe', duration: '2s', iterations: 'infinite' });

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(() => dot.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');

    await page.emulateMedia({ reducedMotion: null });
    await expectArchiveOnDisk(id);
  });

  test('the dashboard lists the running Sicherung and counts it under "Läuft gerade"', async () => {
    const id = await startSevenZipBackup();
    await page
      .getByRole('button', { name: /Dashboard/ })
      .first()
      .click();
    const section = page.locator('#sv-running-section');
    await expect(section).toContainText('livecard', { timeout: 30_000 });
    await expect(section.getByTestId(`workflow-live-step-${id}`)).toBeVisible();
    await expect(page.getByRole('button', { name: /Läuft gerade/ })).toContainText('1');
    // The Start button lives on the Jobs page: go back to wait for the run's end.
    await page.getByTestId('nav-jobs').click();
    await expectArchiveOnDisk(id);
  });
});
