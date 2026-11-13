// ---------------------------------------------------------------------------
// SyncVault E2E — Simple Job Builder (sentence-style default) round-trip
// ---------------------------------------------------------------------------
// Proves the NEW default job-creation flow works end-to-end on a real
// Electron app + real embedded service + real filesystem:
//
//   1. Real tmp source/dest dirs; seed a nested source file.
//   2. Launch the real app (no fetch mock).
//   3. Create a job through the sentence-style SimpleJobBuilder UI
//      (name + source folder + destination folder + manual trigger),
//      not via REST — this exercises the builder's real save path
//      (createJob → real Zod → real DB).
//   4. Start the job from the Jobs page and assert the file actually
//      lands in the destination with the same relative structure.
//
// Also smoke-tests the "advanced pipeline editor" toggle so the demoted
// node editor still mounts (with the zoom/fit fix) without crashing.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import {
  makeRealSyncDirs,
  writeFileRel,
  launchRealApp,
  setAllowedRootsViaApi,
  clickStartInUi,
  waitForDest,
  readRel,
  existsRel,
  createJobViaApi,
  waitForTerminalRuns,
  cleanupRealSync,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

test.describe('SimpleJobBuilder — sentence-style job creation round-trip', () => {
  let dirs: RealSyncDirs;

  test.beforeEach(() => {
    dirs = makeRealSyncDirs('sv-simple-builder');
  });

  test.afterEach(async () => {
    await cleanupRealSync(dirs);
  });

  test('creates a job via the builder UI and actually copies the file', async () => {
    const JOB_NAME = 'Builder Backup';
    const REL = 'docs/note.txt';
    const CONTENT = 'hello from the simple builder\n';
    writeFileRel(dirs.sourceDir, REL, CONTENT);

    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      // The sync run reads/writes under os.tmpdir(), which is not in the
      // default FilePathPolicy allowlist — seed it before creating the job.
      await setAllowedRootsViaApi(page, [dirs.sourceDir, dirs.destDir]);

      // Jobs page → New job → SimpleJobBuilder.
      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.waitForSelector('[data-testid="simple-template-picker"]', { timeout: 10_000 });
      // Start from a blank "custom" template, then fill the sentence.
      await page.getByTestId('simple-template-custom').click();
      await page.waitForSelector('[data-testid="simple-name"]', { timeout: 10_000 });

      // Fill the sentence.
      await page.getByTestId('simple-name').fill(JOB_NAME);
      await page.getByTestId('simple-source-0').fill(dirs.sourceDir);
      await page.getByTestId('simple-destination').fill(dirs.destDir);
      await page.getByTestId('simple-when-manual').check();

      await page.getByTestId('simple-save').click();

      // Builder navigates back to the Jobs list on success.
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

      // Resolve the created job's id (the UI flow doesn't expose it).
      const jobId = await page.evaluate(async (name) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://127.0.0.1:7432/api/jobs', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const json = (await res.json()) as { data: Array<{ id: string; name: string }> };
        return json.data.find((j) => j.name === name)?.id ?? '';
      }, JOB_NAME);
      expect(jobId, 'created job id resolved from /api/jobs').toBeTruthy();

      // Start it from the real UI and wait for the file to land on disk.
      await clickStartInUi(page, jobId);
      const finalPaths = await waitForDest(dirs.destDir, (paths) => paths.includes(REL));
      expect(finalPaths).toContain(REL);
      expect(readRel(dirs.destDir, REL)).toBe(CONTENT);
    } finally {
      await app.close();
    }
  });

  // Review 2026-11-12 #50: a copy job made in the builder skipped every name
  // starting with a dot (.git, .ssh, .env) on a green run. A new copy job now
  // copies them; the option to leave them out says so in its own words.
  test('a new copy job copies files and folders whose name starts with a dot', async () => {
    const JOB_NAME = 'Builder Dotfiles';
    writeFileRel(dirs.sourceDir, 'visible.txt', 'v\n');
    writeFileRel(dirs.sourceDir, '.env', 'SECRET=1\n');
    writeFileRel(dirs.sourceDir, '.config/a.txt', 'a\n');

    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      await setAllowedRootsViaApi(page, [dirs.sourceDir, dirs.destDir]);
      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.waitForSelector('[data-testid="simple-template-picker"]', { timeout: 10_000 });
      await page.getByTestId('simple-template-copy-schedule').click();
      await page.waitForSelector('[data-testid="simple-name"]', { timeout: 10_000 });

      await page.getByTestId('simple-name').fill(JOB_NAME);
      await page.getByTestId('simple-source-0').fill(dirs.sourceDir);
      await page.getByTestId('simple-destination').fill(dirs.destDir);
      // The option is offered (under "Erweiterte Optionen"), and off for a
      // new copy job.
      await page.locator('details.sv-simple-job__advanced > summary').click();
      await expect(
        page.getByRole('checkbox', { name: /Punkt am Anfang|mit einem Punkt beginnt/ }),
      ).not.toBeChecked();
      // Started by a click here; the schedule is not what is under test.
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
      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs[0]?.status).toBe('success');
      expect(readRel(dirs.destDir, 'visible.txt')).toBe('v\n');
      expect(readRel(dirs.destDir, '.env')).toBe('SECRET=1\n');
      expect(readRel(dirs.destDir, '.config/a.txt')).toBe('a\n');
    } finally {
      await app.close();
    }
  });

  // Review 2026-11-12 #8: include `*.jpg` skipped a camera's `IMG_1.JPG`, and
  // the run ended green with an empty destination. Patterns ignore case now,
  // as they do in a Sicherung.
  test('an include pattern copies files whose extension is in capitals', async () => {
    const JOB_NAME = 'Builder Case Include';
    writeFileRel(dirs.sourceDir, 'IMG_1.JPG', 'jpeg\n');
    writeFileRel(dirs.sourceDir, 'fotos/img_2.jpg', 'jpeg2\n');
    writeFileRel(dirs.sourceDir, 'notes.txt', 'n\n');

    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      await setAllowedRootsViaApi(page, [dirs.sourceDir, dirs.destDir]);
      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.waitForSelector('[data-testid="simple-template-picker"]', { timeout: 10_000 });
      await page.getByTestId('simple-template-copy-schedule').click();
      await page.waitForSelector('[data-testid="simple-name"]', { timeout: 10_000 });

      await page.getByTestId('simple-name').fill(JOB_NAME);
      await page.getByTestId('simple-source-0').fill(dirs.sourceDir);
      await page.getByTestId('simple-destination').fill(dirs.destDir);
      await page.locator('details.sv-simple-job__advanced > summary').click();
      await page.locator('#simple-include').fill('*.jpg');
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
      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs[0]?.status).toBe('success');
      expect(readRel(dirs.destDir, 'IMG_1.JPG')).toBe('jpeg\n');
      expect(readRel(dirs.destDir, 'fotos/img_2.jpg')).toBe('jpeg2\n');
      expect(existsRel(dirs.destDir, 'notes.txt')).toBe(false);
    } finally {
      await app.close();
    }
  });

  test('the job card says in plain words what the saved job does and when', async () => {
    // The card used to show only the name and "Einweg-Sync"/"Workflow". It
    // now reads back the saved job — real paths, real schedule — as
    // "Spiegeln von <src> nach <dest>" + "Täglich um 03:00", never as cron.
    const JOB_NAME = 'Builder Mirror Summary';
    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      await setAllowedRootsViaApi(page, [dirs.sourceDir, dirs.destDir]);

      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.waitForSelector('[data-testid="simple-template-picker"]', { timeout: 10_000 });
      await page.getByTestId('simple-template-custom').click();
      await page.waitForSelector('[data-testid="simple-name"]', { timeout: 10_000 });

      await page.getByTestId('simple-name').fill(JOB_NAME);
      await page.getByTestId('simple-source-0').fill(dirs.sourceDir);
      await page.getByTestId('simple-mode-mirror').check();
      await page.getByTestId('simple-destination').fill(dirs.destDir);
      await page.getByTestId('simple-when-schedule').check();
      await page.getByTestId('schedule-time').fill('03:00');

      await page.getByTestId('simple-save').click();
      // Review 2026-11-12 (2) #49: a new mirror asks before it is saved.
      const question = page.getByRole('alertdialog');
      await expect(question).toContainText(dirs.destDir);
      await question.getByRole('button', { name: 'Spiegeln speichern' }).click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

      const card = page.getByRole('listitem', { name: JOB_NAME });
      await expect(card).toBeVisible({ timeout: 10_000 });

      const what = card.locator('.sv-job-card__summary-line--what');
      const expectedWhat = `Spiegeln von ${dirs.sourceDir} nach ${dirs.destDir}`;
      await expect(what).toHaveText(expectedWhat);
      // Ellipsised on a narrow card — the full sentence stays in the tooltip.
      await expect(what).toHaveAttribute('title', expectedWhat);
      await expect(card.locator('.sv-job-card__summary-line--when')).toHaveText('Täglich um 03:00');

      // No technical type label once the card says what the job does, and
      // no cron syntax anywhere on the card.
      await expect(card).not.toContainText('Einweg-Sync');
      await expect(card).not.toContainText('0 3 * * *');
    } finally {
      await app.close();
    }
  });

  test('the advanced pipeline editor still mounts from the builder link', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });
    try {
      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.waitForSelector('[data-testid="simple-template-picker"]', { timeout: 10_000 });
      await page.getByTestId('simple-template-custom').click();
      await page.waitForSelector('[data-testid="simple-advanced-link"]', { timeout: 10_000 });

      // Switch to the advanced editor (form is untouched → no confirm dialog).
      await page.getByTestId('simple-advanced-link').click();
      await page.waitForSelector('[data-testid="pipeline-editor"]', { timeout: 10_000 });
      // The drag-source sidebar renders → editor mounted without crashing.
      await expect(page.getByTestId('pipeline-canvas')).toBeVisible();
    } finally {
      await app.close();
    }
  });

  // Review 2026-11-12 #35: the leave question was the native window.confirm —
  // Playwright dismisses that on its own, so no test ever saw it, and on
  // Windows the form's fields could stay without a caret after "Abbrechen".
  test('leaving with unsaved input asks in the app dialog, and the form still types', async () => {
    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });
    const nativeDialogs: string[] = [];
    page.on('dialog', (d) => {
      nativeDialogs.push(d.message());
      void d.dismiss();
    });
    try {
      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId('jobs-new-btn').click();
      await page.getByTestId('simple-template-custom').click();
      await page.getByTestId('simple-name').fill('Halb fertig');

      await page.keyboard.press('Control+3');
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      await dialog.getByRole('button', { name: 'Abbrechen' }).click();
      await expect(dialog).toBeHidden();

      await expect(page.getByTestId('simple-job-builder')).toBeVisible();
      await page.getByTestId('simple-name').click();
      await page.keyboard.type(' – weiter');
      await expect(page.getByTestId('simple-name')).toHaveValue('Halb fertig – weiter');
      expect(nativeDialogs).toEqual([]);
    } finally {
      await app.close();
    }
  });

  // Review 2026-11-12 #2: a one-way job that never deleted opened as "Spiegeln";
  // a rename + Save stored deleteOrphans: true and the next run deleted every
  // file that only the destination had.
  test('renaming a non-deleting one-way job keeps the files only the destination has', async () => {
    writeFileRel(dirs.sourceDir, 'new.txt', 'from the source\n');
    writeFileRel(dirs.destDir, 'keep-me.txt', 'only in the destination\n');

    const { app, page } = await launchRealApp(dirs.userDataDir, {
      SYNCVAULT_SKIP_DIALOGS: '1',
    });

    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'Einweg ohne Loeschen',
        type: 'sync-one',
        deleteOrphans: false,
      });

      await page.keyboard.press('Control+2');
      const card = page.getByRole('listitem', { name: 'Einweg ohne Loeschen' });
      await expect(card).toBeVisible({ timeout: 10_000 });
      await card.getByRole('button', { name: 'Bearbeiten' }).click();

      await page.waitForSelector('[data-testid="simple-name"]', { timeout: 10_000 });
      await expect(page.getByTestId('simple-mode-copy')).toBeChecked();
      await page.getByTestId('simple-name').fill('Einweg umbenannt');
      await page.getByTestId('simple-save').click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

      await clickStartInUi(page, jobId);
      const finalPaths = await waitForDest(dirs.destDir, (paths) => paths.includes('new.txt'));
      expect(finalPaths).toContain('new.txt');
      // Judge only after the run has ended: a delete comes after the copies.
      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs.map((r) => r.status)).toContain('success');
      expect(existsRel(dirs.destDir, 'keep-me.txt')).toBe(true);
    } finally {
      await app.close();
    }
  });
});
