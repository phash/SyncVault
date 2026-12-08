// ---------------------------------------------------------------------------
// SyncVault E2E — Folder access (FilePathPolicy allowlist) from the UI
// ---------------------------------------------------------------------------
// The allowlist has been enforced since v0.2.2, but until now nothing in the
// app could change it: `PUT /api/settings/allowed-roots` existed and was
// called only by these e2e helpers. A user backing up onto an external drive
// got `PATH_NOT_ALLOWED` in the live log of a job they believed was working,
// and the message told them to pick a different folder.
//
// These tests deliberately do NOT call `setAllowedRootsViaApi`. The tmp dirs
// start outside the allowlist, exactly as `E:\T2medBackup` does on a real
// machine, and access is granted the way a user would grant it — by clicking
// the button. The assertion that matters is the last one: the file has to
// actually be on disk in the destination afterwards. A grant that updates the
// UI without convincing the sync engine would be the worst outcome of all.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  makeRealSyncDirs,
  writeFileRel,
  launchRealApp,
  setAllowedRootsViaApi,
  createJobViaApi,
  clickStartInUi,
  waitForDest,
  readRel,
  cleanupRealSync,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

/** The allowlist the service actually has right now. */
async function allowedRootsViaApi(page: import('@playwright/test').Page): Promise<string[]> {
  return page.evaluate(async () => {
    const token = await window.syncvault.service.getAuthToken();
    const res = await fetch('http://127.0.0.1:7432/api/settings/allowed-roots', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return ((await res.json()) as { data: string[] }).data;
  });
}

/**
 * Replaces the whole allowlist (the PUT semantics). `setAllowedRootsViaApi`
 * MERGES into the stored list, so it can never take a folder away again.
 */
async function replaceAllowedRootsViaApi(
  page: import('@playwright/test').Page,
  roots: string[],
): Promise<void> {
  await page.evaluate(async (next) => {
    const token = await window.syncvault.service.getAuthToken();
    const res = await fetch('http://127.0.0.1:7432/api/settings/allowed-roots', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ roots: next }),
    });
    if (!res.ok) throw new Error(`PUT /api/settings/allowed-roots: ${res.status}`);
  }, roots);
}

test.describe('Folder access — granting a folder from the UI', () => {
  let dirs: RealSyncDirs;

  test.beforeEach(() => {
    dirs = makeRealSyncDirs('sv-allowed-roots');
  });

  test.afterEach(async () => {
    await cleanupRealSync(dirs);
  });

  test('grants both folders from the job builder and the job then really copies', async () => {
    const JOB_NAME = 'Externe Platte';
    const REL = 'praxis/daten.txt';
    const CONTENT = 'this file has to reach the destination\n';
    writeFileRel(dirs.sourceDir, REL, CONTENT);

    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      // No setAllowedRootsViaApi on purpose — both tmp dirs are outside the
      // default allowlist, which is the situation under test.
      await page.getByTestId('nav-jobs').click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.waitForSelector('[data-testid="simple-template-picker"]', { timeout: 10_000 });
      await page.getByTestId('simple-template-custom').click();
      await page.waitForSelector('[data-testid="simple-name"]', { timeout: 10_000 });

      await page.getByTestId('simple-name').fill(JOB_NAME);

      // Source: the warning has to appear on its own, before anything is saved.
      await page.getByTestId('simple-source-0').fill(dirs.sourceDir);
      await expect(page.getByTestId('folder-access-notice')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('folder-access-grant').click();
      await expect(page.getByTestId('folder-access-notice')).toHaveCount(0, { timeout: 10_000 });

      // Destination: same again.
      await page.getByTestId('simple-destination').fill(dirs.destDir);
      await expect(page.getByTestId('folder-access-notice')).toBeVisible({ timeout: 10_000 });
      await page.getByTestId('folder-access-grant').click();
      await expect(page.getByTestId('folder-access-notice')).toHaveCount(0, { timeout: 10_000 });

      // Granting must not have dropped the roots the user already had.
      const roots = await allowedRootsViaApi(page);
      expect(roots).toContain(dirs.sourceDir);
      expect(roots).toContain(dirs.destDir);

      await page.getByTestId('simple-when-manual').check();
      await page.getByTestId('simple-save').click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

      const jobId = await page.evaluate(async (name) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://127.0.0.1:7432/api/jobs', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const json = (await res.json()) as { data: Array<{ id: string; name: string }> };
        return json.data.find((j) => j.name === name)?.id ?? '';
      }, JOB_NAME);
      expect(jobId, 'created job id resolved from /api/jobs').toBeTruthy();

      // The point of the whole feature: the engine accepts what the UI granted.
      await clickStartInUi(page, jobId);
      const finalPaths = await waitForDest(dirs.destDir, (paths) => paths.includes(REL));
      expect(finalPaths).toContain(REL);
      expect(readRel(dirs.destDir, REL)).toBe(CONTENT);
    } finally {
      await app.close();
    }
  });

  // Picking a folder in the dialog IS the consent. A user who picked both
  // folders, saved and went home had no backup that night: the grant was a
  // second click nobody told them they still owed.
  test('a folder picked in the dialog needs no grant click, and the job then really copies', async () => {
    const JOB_NAME = 'Gewählt im Dialog';
    const REL = 'praxis/gewaehlt.txt';
    const CONTENT = 'picked in the folder dialog\n';
    writeFileRel(dirs.sourceDir, REL, CONTENT);

    // No SYNCVAULT_SKIP_DIALOGS: the real IPC handler runs, only the native
    // dialog is replaced — it answers source first, then destination.
    const { app, page } = await launchRealApp(dirs.userDataDir);

    try {
      await app.evaluate(
        ({ dialog }, picks) => {
          const queue = [...picks];
          Object.assign(dialog, {
            showOpenDialog: async () => ({ canceled: false, filePaths: [queue.shift() ?? ''] }),
          });
        },
        [dirs.sourceDir, dirs.destDir],
      );

      await page.getByTestId('nav-jobs').click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.waitForSelector('[data-testid="simple-template-picker"]', { timeout: 10_000 });
      await page.getByTestId('simple-template-custom').click();
      await page.waitForSelector('[data-testid="simple-name"]', { timeout: 10_000 });
      await page.getByTestId('simple-name').fill(JOB_NAME);

      await page.getByTestId('simple-browse-source-0').click();
      await expect(page.getByTestId('simple-source-0')).toHaveValue(dirs.sourceDir);
      await expect
        .poll(() => allowedRootsViaApi(page), { timeout: 10_000 })
        .toContain(dirs.sourceDir);

      await page.getByTestId('simple-browse-destination').click();
      await expect(page.getByTestId('simple-destination')).toHaveValue(dirs.destDir);
      await expect
        .poll(() => allowedRootsViaApi(page), { timeout: 10_000 })
        .toContain(dirs.destDir);

      // Nothing left to click, nothing left to warn about.
      await expect(page.getByTestId('folder-access-notice')).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByTestId('folder-access-grant')).toHaveCount(0);

      await page.getByTestId('simple-when-manual').check();
      await page.getByTestId('simple-save').click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

      const jobId = await page.evaluate(async (name) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://127.0.0.1:7432/api/jobs', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const json = (await res.json()) as { data: Array<{ id: string; name: string }> };
        return json.data.find((j) => j.name === name)?.id ?? '';
      }, JOB_NAME);
      expect(jobId, 'created job id resolved from /api/jobs').toBeTruthy();

      await clickStartInUi(page, jobId);
      const finalPaths = await waitForDest(dirs.destDir, (paths) => paths.includes(REL));
      expect(finalPaths).toContain(REL);
      expect(readRel(dirs.destDir, REL)).toBe(CONTENT);
    } finally {
      await app.close();
    }
  });

  // Review 2026-11-12 #75: a Save clicked before the picked folder's notice
  // had granted it saved a job that failed every run with PATH_NOT_ALLOWED.
  test('Save right after picking still grants the folders, and the job really copies', async () => {
    const JOB_NAME = 'Schnell gespeichert';
    const REL = 'praxis/schnell.txt';
    const CONTENT = 'saved at once\n';
    writeFileRel(dirs.sourceDir, REL, CONTENT);

    const { app, page } = await launchRealApp(dirs.userDataDir);

    try {
      await app.evaluate(
        ({ dialog }, picks) => {
          const queue = [...picks];
          Object.assign(dialog, {
            showOpenDialog: async () => ({ canceled: false, filePaths: [queue.shift() ?? ''] }),
          });
        },
        [dirs.sourceDir, dirs.destDir],
      );

      await page.getByTestId('nav-jobs').click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.getByTestId('simple-template-custom').click();
      await page.waitForSelector('[data-testid="simple-name"]', { timeout: 10_000 });
      await page.getByTestId('simple-name').fill(JOB_NAME);
      await page.getByTestId('simple-when-manual').check();
      await page.getByTestId('simple-browse-source-0').click();
      await expect(page.getByTestId('simple-source-0')).toHaveValue(dirs.sourceDir);
      await page.getByTestId('simple-browse-destination').click();
      await expect(page.getByTestId('simple-destination')).toHaveValue(dirs.destDir);
      // No waiting for the notices: Save at once.
      await page.getByTestId('simple-save').click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

      const roots = await allowedRootsViaApi(page);
      expect(roots).toContain(dirs.sourceDir);
      expect(roots).toContain(dirs.destDir);

      const jobId = await page.evaluate(async (name) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://127.0.0.1:7432/api/jobs', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const json = (await res.json()) as { data: Array<{ id: string; name: string }> };
        return json.data.find((j) => j.name === name)?.id ?? '';
      }, JOB_NAME);
      expect(jobId, 'created job id resolved from /api/jobs').toBeTruthy();

      await clickStartInUi(page, jobId);
      const finalPaths = await waitForDest(dirs.destDir, (paths) => paths.includes(REL));
      expect(finalPaths).toContain(REL);
      expect(readRel(dirs.destDir, REL)).toBe(CONTENT);
    } finally {
      await app.close();
    }
  });

  test('says nothing about a folder that is already allowed', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      await setAllowedRootsViaApi(page, [dirs.sourceDir]);

      await page.getByTestId('nav-jobs').click();
      await page.getByTestId('jobs-new-btn').click();
      await page.waitForSelector('[data-testid="simple-template-picker"]', { timeout: 10_000 });
      await page.getByTestId('simple-template-custom').click();
      // Wait for the service's verdict on THIS path instead of a fixed sleep:
      // "no notice" is only meaningful once the check has actually answered.
      const checked = page.waitForResponse((res) => {
        if (!res.url().endsWith('/api/settings/allowed-roots/check')) return false;
        if (res.request().method() !== 'POST') return false;
        const sent = res.request().postData();
        if (sent === null) return false;
        try {
          return (JSON.parse(sent) as { path?: unknown }).path === dirs.sourceDir;
        } catch {
          return false;
        }
      });
      await page.getByTestId('simple-source-0').fill(dirs.sourceDir);
      const verdict = (await (await checked).json()) as { data: { status: string } };
      expect(verdict.data.status).toBe('allowed');
      await expect(page.getByTestId('folder-access-notice')).toHaveCount(0);
    } finally {
      await app.close();
    }
  });
});

test.describe('Folder access — the settings tab', () => {
  let dirs: RealSyncDirs;

  test.beforeEach(() => {
    dirs = makeRealSyncDirs('sv-allowed-roots-settings');
  });

  test.afterEach(async () => {
    await cleanupRealSync(dirs);
  });

  test('lists the real allowlist and removing a folder reaches the service', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      await setAllowedRootsViaApi(page, [dirs.sourceDir, dirs.destDir]);

      await page.getByTestId('nav-settings').click();
      await page.waitForSelector('[data-testid="page-settings"]', { timeout: 10_000 });
      await page.getByTestId('tab-paths').click();
      await page.waitForSelector('[data-testid="allowed-roots"]', { timeout: 10_000 });

      await expect(page.getByText(dirs.sourceDir, { exact: true })).toBeVisible();
      await expect(page.getByText(dirs.destDir, { exact: true })).toBeVisible();

      // Remove the destination root through the confirmation dialog.
      const rows = page.getByTestId('allowed-root-row');
      const target = rows.filter({ hasText: dirs.destDir });
      await target.getByTestId('allowed-root-remove').click();
      await page.waitForSelector('[role="alertdialog"]', { timeout: 10_000 });
      await page.getByRole('alertdialog').getByRole('button').last().click();

      await expect(page.getByText(dirs.destDir, { exact: true })).toHaveCount(0, {
        timeout: 10_000,
      });

      // The list on screen and the service's answer have to agree.
      const roots = await allowedRootsViaApi(page);
      expect(roots).toContain(dirs.sourceDir);
      expect(roots).not.toContain(dirs.destDir);
    } finally {
      await app.close();
    }
  });
  // WP10 10c: network shares are registered with credentials on Windows
  // only. Elsewhere the section says how to use a NAS instead, and offers
  // no form that could only ever be refused.
  test('the Netzwerkfreigaben section shows the platform note off Windows', async () => {
    test.skip(process.platform === 'win32', 'Windows shows the registration form instead');
    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      await page.getByTestId('nav-settings').click();
      await page.waitForSelector('[data-testid="page-settings"]', { timeout: 10_000 });
      await page.getByTestId('tab-paths').click();
      const section = page.getByTestId('network-shares');
      await expect(section).toBeVisible({ timeout: 10_000 });
      await expect(section.getByTestId('network-shares-platform-note')).toHaveText(
        'Netzwerkfreigaben bitte im System einbinden und den eingebundenen Ordner wählen.',
      );
      await expect(section.locator('input[type="password"]')).toHaveCount(0);
    } finally {
      await app.close();
    }
  });

  // Review 2026-11-12 (3) #13: the advanced editor saved folders that were
  // never granted (no check at save, and confirming the step cancelled the
  // pending grant of a picked folder). Every run then failed.
  test.describe('advanced editor', () => {
    async function openInEditor(
      page: import('@playwright/test').Page,
      name: string,
    ): Promise<void> {
      await page.keyboard.press('Control+2');
      const card = page.getByRole('listitem', { name });
      await expect(card).toBeVisible({ timeout: 10_000 });
      await card.getByRole('button', { name: 'Bearbeiten' }).click();
      await page.waitForSelector('[data-testid="simple-advanced-link"]', { timeout: 10_000 });
      await page.getByTestId('simple-advanced-link').click();
      await page.waitForSelector('[data-testid="pipeline-editor"]', { timeout: 10_000 });
    }

    test('a folder picked in a step and confirmed at once is granted on Save, and the job copies', async () => {
      const REL = 'praxis/editor.txt';
      writeFileRel(dirs.sourceDir, REL, 'from the editor\n');
      const { app, page } = await launchRealApp(dirs.userDataDir);
      try {
        // The job starts on another source; the real one is picked below.
        const oldSource = path.join(dirs.root, 'old-source');
        mkdirSync(oldSource, { recursive: true });
        const jobId = await createJobViaApi(page, oldSource, dirs.destDir, {
          name: 'Editor-Job',
        });
        // Only the destination stays granted; the new source is picked below.
        await setAllowedRootsViaApi(page, [dirs.destDir]);
        await app.evaluate(({ dialog }, pick) => {
          Object.assign(dialog, {
            showOpenDialog: async () => ({ canceled: false, filePaths: [pick] }),
          });
        }, dirs.sourceDir);

        await openInEditor(page, 'Editor-Job');
        await page.locator('.react-flow__node[data-id="node-0"]').click();
        await page.getByRole('button', { name: /Durchsuchen/ }).click();
        await expect(page.locator('#cfg-node-0-path')).toHaveValue(dirs.sourceDir);
        // At once — before the notice under the field could grant it.
        await page.getByRole('button', { name: 'Übernehmen' }).click();
        await page.getByTestId('pipeline-save').click();
        await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

        expect(await allowedRootsViaApi(page)).toContain(dirs.sourceDir);
        await clickStartInUi(page, jobId);
        const finalPaths = await waitForDest(dirs.destDir, (paths) => paths.includes(REL));
        expect(finalPaths).toContain(REL);
      } finally {
        await app.close();
      }
    });

    test('a typed folder that is not granted stops the Save with the reason', async () => {
      const { app, page } = await launchRealApp(dirs.userDataDir);
      try {
        // createJobViaApi grants both folders; take the destination away
        // again (a merge via setAllowedRootsViaApi would keep it granted).
        await createJobViaApi(page, dirs.sourceDir, dirs.destDir, { name: 'Ungranted' });
        await replaceAllowedRootsViaApi(page, [dirs.sourceDir]);
        expect(await allowedRootsViaApi(page)).not.toContain(dirs.destDir);
        await openInEditor(page, 'Ungranted');
        await page.getByTestId('pipeline-name-input').fill('Ungranted renamed');
        await page.getByTestId('pipeline-save').click();
        await expect(page.getByText(/darf einen Ordner dieser Pipeline/)).toBeVisible();
        await expect(page.getByTestId('pipeline-editor')).toBeVisible();
      } finally {
        await app.close();
      }
    });
  });
});
