// ---------------------------------------------------------------------------
// SyncVault E2E — Test 4: App-Screenshots für das Benutzerhandbuch
// ---------------------------------------------------------------------------
// Erzeugt realistische Screenshots aller Hauptseiten und speichert sie
// in packages/app/docs/manual/screenshots/.
//
// Ausführen:
//   cd packages/app
//   npx playwright test e2e/tests/04-screenshots.spec.ts --config e2e/playwright.config.ts
// ---------------------------------------------------------------------------

import { test } from '../fixtures/electron-app.js';
import { resetMockDb } from '../helpers/service-mock.js';
import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Screenshot output directory
// ---------------------------------------------------------------------------

const SCREENSHOTS_DIR = path.join(__dirname, '..', '..', 'docs', 'manual', 'screenshots');

// ---------------------------------------------------------------------------
// Realistic mock data
// ---------------------------------------------------------------------------

const MOCK_JOBS = [
  {
    id: 'job-001',
    name: 'Dokumente-Backup täglich',
    description: 'Tägliche Sicherung des Dokumentenordners auf externe Festplatte',
    type: 'backup',
    pipeline: { nodes: [], edges: [] },
    triggers: [{ type: 'schedule', cronExpression: '0 2 * * *' }],
    filters: {},
    options: {},
    enabled: true,
    createdAt: Date.now() - 7 * 86400000,
    updatedAt: Date.now() - 86400000,
  },
  {
    id: 'job-002',
    name: 'Fotos NAS-Sync',
    description: 'Synchronisation des Bildordners mit dem NAS-Server',
    type: 'sync-one',
    pipeline: { nodes: [], edges: [] },
    triggers: [{ type: 'fileWatcher' }],
    filters: {},
    options: {},
    enabled: true,
    createdAt: Date.now() - 14 * 86400000,
    updatedAt: Date.now() - 3600000,
  },
  {
    id: 'job-003',
    name: 'Projekt-Archiv',
    description: 'Wöchentliche Archivierung aller Entwicklungsprojekte',
    type: 'backup',
    pipeline: { nodes: [], edges: [] },
    triggers: [{ type: 'schedule', cronExpression: '0 3 * * 0' }],
    filters: {},
    options: {},
    enabled: false,
    createdAt: Date.now() - 30 * 86400000,
    updatedAt: Date.now() - 5 * 86400000,
  },
];

const MOCK_RUNS = [
  {
    id: 'run-001',
    jobId: 'job-001',
    jobName: 'Dokumente-Backup täglich',
    status: 'success',
    startedAt: Date.now() - 3600000,
    finishedAt: Date.now() - 3540000,
    filesScanned: 1248,
    filesCopied: 12,
    filesDeleted: 0,
    filesSkipped: 1236,
    bytesTotal: 524288000,
    errorMessage: null,
  },
  {
    id: 'run-002',
    jobId: 'job-002',
    jobName: 'Fotos NAS-Sync',
    status: 'success',
    startedAt: Date.now() - 7200000,
    finishedAt: Date.now() - 7100000,
    filesScanned: 5432,
    filesCopied: 34,
    filesDeleted: 2,
    filesSkipped: 5396,
    bytesTotal: 2147483648,
    errorMessage: null,
  },
  {
    id: 'run-003',
    jobId: 'job-001',
    jobName: 'Dokumente-Backup täglich',
    status: 'warning',
    startedAt: Date.now() - 86400000,
    finishedAt: Date.now() - 86340000,
    filesScanned: 1230,
    filesCopied: 5,
    filesDeleted: 0,
    filesSkipped: 1225,
    bytesTotal: 98304000,
    errorMessage: 'Datei gesperrt: C:\\Users\\User\\Documents\\locked.docx',
  },
  {
    id: 'run-004',
    jobId: 'job-003',
    jobName: 'Projekt-Archiv',
    status: 'error',
    startedAt: Date.now() - 5 * 86400000,
    finishedAt: Date.now() - 5 * 86400000 + 30000,
    filesScanned: 0,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 0,
    errorMessage: 'Zielverzeichnis nicht erreichbar: D:\\Archive',
  },
];

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

test.beforeAll(() => {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
});

test.beforeEach(async ({ page }) => {
  await resetMockDb(page);
  await page.evaluate(
    ({ jobs, runs }: { jobs: typeof MOCK_JOBS; runs: typeof MOCK_RUNS }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const db = (window as any).__mockDb;
      db.jobs = jobs;
      db.runs = runs;
    },
    { jobs: MOCK_JOBS, runs: MOCK_RUNS },
  );
});

// ---------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------

test('screen-01: Dashboard', async ({ page }) => {
  // Dashboard is the default start page
  await page.getByTestId('page-dashboard').waitFor({ timeout: 15_000 });
  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-01-dashboard.png'),
  });
});

test('screen-02: Jobs-Liste', async ({ page }) => {
  await page.getByRole('button', { name: /jobs/i }).first().click();
  await page.getByTestId('page-jobs').waitFor({ timeout: 15_000 });
  // Wait for the job list to populate (jobs use card-based listitem layout, not table rows)
  await page.getByRole('listitem').first().waitFor({ timeout: 10_000 });
  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-02-jobs.png'),
  });
});

test('screen-03: Pipeline-Editor (leer)', async ({ page }) => {
  await page.getByRole('button', { name: /jobs/i }).first().click();
  await page.getByTestId('page-jobs').waitFor({ timeout: 15_000 });
  await page.getByTestId('jobs-new-btn').waitFor({ timeout: 10_000 });
  await page.getByTestId('jobs-new-btn').click();
  await page.getByTestId('pipeline-editor').waitFor({ timeout: 15_000 });
  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-03-pipeline-empty.png'),
  });
});

test('screen-04: Pipeline-Editor (Node-Popup)', async ({ page }) => {
  // Open pipeline editor
  await page.getByRole('button', { name: /jobs/i }).first().click();
  await page.getByTestId('page-jobs').waitFor({ timeout: 15_000 });
  await page.getByTestId('jobs-new-btn').waitFor({ timeout: 10_000 });
  await page.getByTestId('jobs-new-btn').click();
  await page.getByTestId('pipeline-editor').waitFor({ timeout: 15_000 });

  // Enter a job name
  const nameInput = page.getByTestId('pipeline-job-name');
  if (await nameInput.isVisible()) {
    await nameInput.fill('Dokumente-Backup täglich');
  }

  // Click "Add folder" to open source node popup
  const addSourceBtn = page.getByTestId('pipeline-add-source');
  if (await addSourceBtn.isVisible()) {
    await addSourceBtn.click();
    await page.waitForTimeout(500);
  }

  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-04-pipeline-node.png'),
  });
});

test('screen-05: Pipeline-Editor (Validierungsfehler)', async ({ page }) => {
  // Open pipeline editor
  await page.getByRole('button', { name: /jobs/i }).first().click();
  await page.getByTestId('page-jobs').waitFor({ timeout: 15_000 });
  await page.getByTestId('jobs-new-btn').waitFor({ timeout: 10_000 });
  await page.getByTestId('jobs-new-btn').click();
  await page.getByTestId('pipeline-editor').waitFor({ timeout: 15_000 });

  // Try to save without any nodes to trigger validation
  const saveBtn = page.getByTestId('pipeline-save-btn');
  if (await saveBtn.isVisible()) {
    await saveBtn.click();
    await page.waitForTimeout(800);
  }

  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-05-pipeline-save.png'),
  });
});

test('screen-06: Verlauf & Logs', async ({ page }) => {
  await page
    .getByRole('button', { name: /history|verlauf/i })
    .first()
    .click();
  await page.getByTestId('page-logs').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(500);
  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-06-logs.png'),
  });
});

test('screen-07: Einstellungen', async ({ page }) => {
  await page
    .getByRole('button', { name: /settings|einstellungen/i })
    .first()
    .click();
  await page.getByTestId('page-settings').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(500);
  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-07-settings.png'),
  });
});

test('screen-08: Foto-Sync', async ({ page }) => {
  await page
    .getByRole('button', { name: /photo|foto/i })
    .first()
    .click();
  await page.getByTestId('page-photo-sync').waitFor({ timeout: 15_000 });
  await page.waitForTimeout(500);
  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-08-photo-sync.png'),
  });
});

test('screen-09: AI-Chat geöffnet', async ({ page }) => {
  // Navigate to Jobs page (AI chat button is there)
  await page.getByRole('button', { name: /jobs/i }).first().click();
  await page.getByTestId('page-jobs').waitFor({ timeout: 15_000 });

  // Try to open AI chat panel
  const aiBtn = page.getByTestId('ai-chat-toggle');
  if (await aiBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await aiBtn.click();
    await page.waitForTimeout(800);
  }

  await page.screenshot({
    path: path.join(SCREENSHOTS_DIR, 'screen-09-ai-chat.png'),
  });
});
