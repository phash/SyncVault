// ---------------------------------------------------------------------------
// SyncVault E2E — Sicherung runs in the Verlauf (0.10.4 §A)
// ---------------------------------------------------------------------------
// The field report behind 0.10.4: a nightly Sicherung onto a NAS failed for
// weeks and nobody noticed, because a workflow run left no row in the run
// history. Both cases click Start in the real UI, then read the Verlauf the
// way the user does — and hold its numbers against the destination on disk.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  launchRealApp,
  writeFileRel,
  cleanupRealSync,
  createBackupWorkflowViaApi,
  runBackupWorkflowInUi,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 120_000;

let dirs: RealSyncDirs;
let app: ElectronApplication;
let page: Page;
let srcA: string;

async function openVerlauf(p: Page): Promise<void> {
  await p.keyboard.press('Control+3');
  await p.waitForSelector('[data-testid="page-logs"]', { timeout: 15_000 });
}

test.describe('Sicherung runs in the Verlauf', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  test.beforeEach(async () => {
    dirs = makeRealSyncDirs('sv-backup-history');
    srcA = path.join(dirs.root, 'a');
    fs.mkdirSync(srcA, { recursive: true });
    ({ app, page } = await launchRealApp(dirs.userDataDir));
  });

  test.afterEach(async () => {
    await app.close();
    await cleanupRealSync(dirs);
  });

  test('a Sicherung into an unwritable destination shows as Fehler, with its cause', async () => {
    writeFileRel(srcA, 'f.txt', 'x');
    // A FILE where the destination's parent folder should be. `mkdir` fails
    // on every platform and for every user, root included — a chmod would
    // not (Windows ignores it for folders, root ignores it everywhere).
    const blocker = path.join(dirs.destDir, 'blocker');
    fs.writeFileSync(blocker, 'not a folder');

    const id = await createBackupWorkflowViaApi(page, {
      name: 'Sicherung kaputt',
      sources: [srcA],
      destDir: path.join(blocker, 'archiv'),
      format: 'zip',
      nameTemplate: 'kaputt_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 1,
    });

    const run = await runBackupWorkflowInUi(page, id);

    // The history row: an Error, and the cause in words.
    expect(run.status).toBe('error');
    expect(run.errorMessage ?? '').toContain('blocker');
    // The disk: nothing written, the blocker untouched.
    expect(fs.readdirSync(dirs.destDir)).toEqual(['blocker']);
    expect(fs.readFileSync(blocker, 'utf8')).toBe('not a folder');

    // What the USER sees: the Verlauf row, and its cause one click away.
    await openVerlauf(page);
    const row = page.getByRole('row', { name: /Sicherung kaputt/ });
    await expect(row).toContainText('Fehler');
    await row.click();
    await expect(page.locator('.sv-detail-list__item--error dd')).toContainText('blocker');
  });

  test('a successful Sicherung shows as Erfolgreich, with the archive size', async () => {
    writeFileRel(srcA, 'f.txt', 'x');
    writeFileRel(srcA, path.join('sub', 'g.txt'), 'yy');

    const id = await createBackupWorkflowViaApi(page, {
      name: 'Sicherung gut',
      sources: [srcA],
      destDir: dirs.destDir,
      format: 'zip',
      nameTemplate: 'gut_%YYYY%MM%DD_%HH%mm%ss',
      keepCount: 3,
    });

    const run = await runBackupWorkflowInUi(page, id);
    expect(run.status).toBe('success');

    // The row's numbers are the disk's numbers.
    const archives = fs.readdirSync(dirs.destDir);
    expect(archives).toHaveLength(1);
    const size = fs.statSync(path.join(dirs.destDir, archives[0] ?? '')).size;
    expect(run.bytesTotal).toBe(size);
    expect(run.filesCopied).toBe(2);
    expect(run.filesScanned).toBe(2);

    await openVerlauf(page);
    const row = page.getByRole('row', { name: /Sicherung gut/ });
    await expect(row).toContainText('Erfolgreich');
    await expect(row).toContainText('2 / 2');
    // Below 1 KB `formatBytes` prints whole bytes — re-derived here rather
    // than imported, so the assertion does not borrow the code under test.
    expect(size).toBeLessThan(1024);
    await expect(row).toContainText(`${size} B`);
  });
});
