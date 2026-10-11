// ---------------------------------------------------------------------------
// SyncVault E2E — Arbeitsordner für Archive (0.10.4 §C)
// ---------------------------------------------------------------------------
// Real-sync, per the ENGINE-B1 rule: a Sicherung started by a UI click, with
// the work folder chosen in the UI, and every assertion against the disk —
// the archive at the destination, the ledger's SHA-256 against the hash of
// that file, and SyncVault's folder in the work folder empty again afterwards.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  launchRealApp,
  writeFileRel,
  cleanupRealSync,
  createBackupWorkflowViaApi,
  getBackupHistoryViaApi,
  listArchiveEntries,
  runBackupWorkflowInUi,
  startRunRecorder,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 180_000;

async function stagingViaApi(page: Page): Promise<{ stored: string | null; effective: string }> {
  return page.evaluate(async () => {
    const token = await window.syncvault.service.getAuthToken();
    const res = await fetch('http://127.0.0.1:7432/api/settings/backup-staging', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      throw new Error(`GET /api/settings/backup-staging failed: ${res.status} ${await res.text()}`);
    }
    return ((await res.json()) as { data: { stored: string | null; effective: string } }).data;
  });
}

/** The native folder dialog answers with `pick` — only the dialog is replaced, the IPC path is real. */
async function answerFolderDialogWith(app: ElectronApplication, pick: string): Promise<void> {
  await app.evaluate(({ dialog }, chosen) => {
    Object.assign(dialog, {
      showOpenDialog: async () => ({ canceled: false, filePaths: [chosen] }),
    });
  }, pick);
}

async function openFoldersAndAccess(page: Page): Promise<void> {
  await page.getByTestId('nav-settings').click();
  await page.waitForSelector('[data-testid="page-settings"]', { timeout: 10_000 });
  await page.getByTestId('tab-paths').click();
  await page.waitForSelector('[data-testid="backup-staging"]', { timeout: 10_000 });
}

test.describe('Arbeitsordner für Archive — real Sicherung through a local work folder', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let dirs: RealSyncDirs;
  let app: ElectronApplication;
  let page: Page;
  let src: string;
  let staging: string;

  test.beforeEach(async () => {
    dirs = makeRealSyncDirs('sv-staging');
    src = path.join(dirs.root, 'praxis');
    // Deliberately NOT created: the first packed run creates it on demand.
    staging = path.join(dirs.root, 'arbeitsordner');
    fs.mkdirSync(src, { recursive: true });
    ({ app, page } = await launchRealApp(dirs.userDataDir));
    await startRunRecorder(page);
  });

  test.afterEach(async () => {
    await app.close();
    await cleanupRealSync(dirs);
  });

  test('builds the .7z in the chosen work folder, verifies it on the destination, empties the work folder', async () => {
    writeFileRel(src, path.join('daten', 'rechnung.pdf'), Buffer.alloc(256 * 1024, 1));
    writeFileRel(src, 'notiz.txt', 'Praxisdaten');

    await answerFolderDialogWith(app, staging);
    await openFoldersAndAccess(page);
    await expect(page.getByTestId('backup-staging-default')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('backup-staging-pick').click();
    await expect(page.getByTestId('backup-staging-default')).toHaveCount(0, { timeout: 10_000 });

    // Screen and service agree, and it is the folder the user picked.
    const chosen = await stagingViaApi(page);
    expect(chosen.stored).not.toBeNull();
    expect(chosen.effective).toBe(chosen.stored);
    expect(path.basename(chosen.effective)).toBe('arbeitsordner');
    await expect(page.getByTestId('backup-staging-path')).toHaveText(chosen.effective);

    const id = await createBackupWorkflowViaApi(page, {
      name: 'praxissicherung',
      sources: [src],
      destDir: dirs.destDir,
      format: '7z',
      nameTemplate: 'praxissicherung_%YYYY%MM%DD',
      keepCount: 3,
    });
    await runBackupWorkflowInUi(page, id);

    // Destination: exactly the archive — no `.tmp`, nothing partial.
    const names = fs.readdirSync(dirs.destDir);
    expect(names).toHaveLength(1);
    const archive = path.join(dirs.destDir, names[0] ?? '');
    expect(archive.endsWith('.7z')).toBe(true);
    const entries = listArchiveEntries(archive);
    expect(entries).toContain('praxis/notiz.txt');
    expect(entries).toContain('praxis/daten/rechnung.pdf');

    // The ledger's hash is the hash of the file ON DISK.
    const onDisk = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    const history = await getBackupHistoryViaApi(page, id);
    expect(history).toHaveLength(1);
    expect(history[0]?.sha256).toBe(onDisk);

    // The work folder was really used (created on demand). Only SyncVault's
    // own locked folder stays in it (security review S-1/S-2: `SyncVault` on
    // Windows, `syncvault-<uid>` elsewhere), and that is empty again.
    const own = process.platform === 'win32' ? 'SyncVault' : `syncvault-${process.getuid?.()}`;
    expect(fs.existsSync(staging)).toBe(true);
    expect(fs.readdirSync(staging)).toEqual([own]);
    expect(fs.readdirSync(path.join(staging, own))).toEqual([]);
  });

  test('refuses a work folder inside a backup destination and names the backup', async () => {
    writeFileRel(src, 'notiz.txt', 'x');
    await createBackupWorkflowViaApi(page, {
      name: 'praxissicherung',
      sources: [src],
      destDir: dirs.destDir,
      format: 'zip',
      nameTemplate: 'praxissicherung_%YYYY%MM%DD',
      keepCount: 3,
    });
    const inside = path.join(dirs.destDir, 'arbeitsordner');

    await answerFolderDialogWith(app, inside);
    await openFoldersAndAccess(page);
    await expect(page.getByTestId('backup-staging-default')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('backup-staging-pick').click();

    await expect(page.getByTestId('backup-staging-error')).toContainText('praxissicherung', {
      timeout: 10_000,
    });
    expect((await stagingViaApi(page)).stored).toBeNull();
    await expect(page.getByTestId('backup-staging-default')).toBeVisible();
    expect(fs.existsSync(inside)).toBe(false);
  });
});
