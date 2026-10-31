// ---------------------------------------------------------------------------
// SyncVault E2E — transfer speed (Jetzt / Ø) on card, dashboard and history
// ---------------------------------------------------------------------------
// Real 7-Zip, real files, real service. Pins:
//   - a running 7z Sicherung shows "Jetzt" and "Ø" plus the speed curve on its
//     card and a Ø column on the dashboard row,
//   - the run history keeps the average (Logs "Ø", not "—"),
//   - a sync job shows its run average on the card.
// And, as in every real-sync spec: the destination really holds the bytes.
// Speed is display-only: no assertion here may depend on it for correctness.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  launchRealApp,
  writeFileRel,
  cleanupRealSync,
  createBackupWorkflowViaApi,
  createJobViaApi,
  clickStartInUi,
  getBackupHistoryViaApi,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 180_000;
/** Random bytes cannot be compressed away: 2 x 12 x 2.5 MB keeps 7-Zip busy for seconds. */
const FILES_PER_SOURCE = 12;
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

/** Starts the Sicherung, waits for its end and proves the archive on disk. */
async function runBackupToEnd(id: string, whileRunning: () => Promise<void>): Promise<void> {
  // Start is visible before the run begins: wait for Stop first.
  await expect(page.getByTestId(`job-stop-${id}`)).toBeVisible({ timeout: 30_000 });
  await whileRunning();
  await expect(page.getByTestId(`job-start-${id}`)).toBeVisible({ timeout: 120_000 });

  const archives = fs.readdirSync(dirs.destDir);
  expect(archives).toHaveLength(1);
  const archive = path.join(dirs.destDir, archives[0] ?? '');
  expect(archive.endsWith('.7z')).toBe(true);
  const onDisk = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const history = await getBackupHistoryViaApi(page, id);
  expect(history).toHaveLength(1);
  expect(history[0]?.sha256).toBe(onDisk);
}

test.describe('transfer speed', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  test.beforeEach(async () => {
    dirs = makeRealSyncDirs('sv-speed');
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

  async function startSevenZip(): Promise<string> {
    fillSource(srcA, 'a');
    fillSource(srcB, 'b');
    const id = await createBackupWorkflowViaApi(page, {
      name: 'speedcheck',
      sources: [srcA, srcB],
      destDir: dirs.destDir,
      format: '7z',
      nameTemplate: 'speedcheck_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 3,
    });
    await clickStartInUi(page, id);
    return id;
  }

  test('a running Sicherung shows Jetzt and Ø on the card and the dashboard', async () => {
    const id = await startSevenZip();
    await runBackupToEnd(id, async () => {
      const card = page.locator('.sv-job-card', { has: page.getByTestId(`job-stop-${id}`) });
      const stats = card.getByTestId('transfer-stats');
      await expect(stats).toContainText(/Jetzt/, { timeout: 60_000 });
      await expect(stats).toContainText(/Ø/);
      await expect(card.locator('svg[aria-hidden="true"][viewBox="0 0 200 44"]')).toBeVisible();

      await page
        .getByRole('button', { name: /Dashboard/ })
        .first()
        .click();
      const row = page.getByTestId(`running-job-row-${id}`);
      await expect(row).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId(`running-job-avg-${id}`)).toContainText(/\d/);
      await page.getByTestId('nav-jobs').click();
    });
  });

  test('the run history keeps the average', async () => {
    const id = await startSevenZip();
    await runBackupToEnd(id, async () => undefined);

    await page.keyboard.press('Control+3');
    await page.waitForSelector('[data-testid="page-logs"]', { timeout: 10_000 });
    const cell = page.locator('[data-testid^="run-avg-"]').first();
    await expect(cell).toBeVisible({ timeout: 15_000 });
    await expect(cell).toContainText(/\d/);
    await expect(cell).not.toHaveText('—');
  });

  test('a sync job shows the run average', async () => {
    const files = new Map<string, Buffer>();
    for (let i = 0; i < 4; i++) {
      const content = randomBytes(2_500_000);
      files.set(`sync${i}.bin`, content);
      writeFileRel(srcA, `sync${i}.bin`, content);
    }
    const id = await createJobViaApi(page, srcA, dirs.destDir, {
      name: 'speedsync',
      type: 'sync-one',
    });
    await clickStartInUi(page, id);

    // While it runs, if it lasts long enough to see; always after the end.
    await expect(page.getByTestId(`job-start-${id}`)).toBeVisible({ timeout: 60_000 });
    const card = page.locator('.sv-job-card', { has: page.getByTestId(`job-start-${id}`) });
    await expect(card).toContainText(/Letzter Lauf.*Ø/, { timeout: 30_000 });

    for (const [name, content] of files) {
      expect(fs.readFileSync(path.join(dirs.destDir, name)).equals(content)).toBe(true);
    }
  });
});
