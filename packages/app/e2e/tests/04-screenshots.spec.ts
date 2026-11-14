// ---------------------------------------------------------------------------
// SyncVault E2E — Test 4: App-Screenshots für das Benutzerhandbuch
// ---------------------------------------------------------------------------
// Erzeugt realistische Screenshots aller Hauptseiten und speichert sie
// in packages/app/docs/manual/screenshots/.
//
// Ausführen:
//   cd packages/app
//   npx vite build && node scripts/copy-workspace-deps.mjs
//   npx playwright test e2e/tests/04-screenshots.spec.ts --config e2e/playwright.config.ts
//
// Review 2026-11-12 #171: every step used to sit behind an `isVisible()`
// guard on test ids the app no longer has, and nothing waited for the app to
// settle. The spec stayed green while it captured the start splash, the
// "Verbindung unterbrochen" banner, "Dienst nicht erreichbar" in the sidebar
// and three identical pipeline pictures. Now every step is a hard
// expectation, every screenshot waits for a settled UI, and the pipeline
// pictures must differ.
// ---------------------------------------------------------------------------

import { test, expect } from '../fixtures/electron-app.js';
import type { Locator, Page } from 'playwright';
import { openPipelineEditorForNewJob } from '../helpers/navigation.js';
import { createHash } from 'node:crypto';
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
    triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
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
    triggers: [{ type: 'schedule', cron: '0 3 * * 0' }],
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

/**
 * Runs in the renderer after the fixture's fetch mock (init scripts run in
 * the order they were added): seeds the mock data before the first page
 * loads it, and stands in for the service's WebSocket. Without a socket the
 * app — correctly — shows "Verbindung unterbrochen" and "Dienst nicht
 * erreichbar", which is not what the manual should picture. The stand-in
 * opens and sends the `service:status` greeting the real service sends after
 * accepting the token, and nothing else.
 */
function screenshotSetup({ jobs, runs }: { jobs: unknown[]; runs: unknown[] }): void {
  const w = window as unknown as {
    __mockDb?: { jobs: unknown[]; runs: unknown[] };
    WebSocket: unknown;
  };
  if (w.__mockDb) {
    w.__mockDb.jobs = jobs;
    w.__mockDb.runs = runs;
  }
  class ScreenshotSocket extends EventTarget {
    readyState = 0;
    constructor(readonly url: string) {
      super();
      setTimeout(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
        this.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({
              type: 'service:status',
              payload: { running: true, activeJobs: [] },
            }),
          }),
        );
      }, 0);
    }
    send(): void {}
    close(): void {
      this.readyState = 3;
    }
  }
  w.WebSocket = ScreenshotSocket;
}

/** The app is up, connected and done with its start screens. */
async function waitForSettledUi(page: Page): Promise<void> {
  await expect(page.locator('#splash')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByRole('status', { name: 'Dienststatus' })).toContainText('Dienst läuft', {
    timeout: 15_000,
  });
  await expect(page.getByText('Verbindung unterbrochen')).toHaveCount(0);
  await expect(page.getByText('Dienst nicht erreichbar', { exact: true })).toHaveCount(0);
}

/**
 * The pictures THIS run took, by file name. The comparison below reads these,
 * never the files on disk: run alone (or after a capture failed) it would
 * otherwise compare pictures left from an earlier run, the committed ones
 * included, and pass without looking at this run's.
 */
const capturedThisRun = new Map<string, Buffer>();

async function capture(page: Page, file: string): Promise<void> {
  await waitForSettledUi(page);
  capturedThisRun.set(file, await page.screenshot({ path: path.join(SCREENSHOTS_DIR, file) }));
}

/**
 * `element` lies wholly inside the pipeline canvas and has stopped moving
 * (two reads 150 ms apart give the same box).
 */
async function expectSettledInsideCanvas(page: Page, element: Locator): Promise<void> {
  const canvas = page.locator('.react-flow');
  let previous = '';
  await expect
    .poll(
      async () => {
        const box = await element.boundingBox();
        const area = await canvas.boundingBox();
        if (!box || !area) return 'not rendered';
        const inside =
          box.x >= area.x &&
          box.y >= area.y &&
          box.x + box.width <= area.x + area.width &&
          box.y + box.height <= area.y + area.height;
        if (!inside) return 'outside the canvas';
        const now = JSON.stringify(box);
        const settled = now === previous;
        previous = now;
        return settled ? 'settled inside' : 'moving';
      },
      { timeout: 10_000, intervals: [150] },
    )
    .toBe('settled inside');
}

async function openJobs(page: Page): Promise<void> {
  await page.getByRole('button', { name: /jobs/i }).first().click();
  await expect(page.getByTestId('page-jobs')).toBeVisible({ timeout: 15_000 });
}

test.beforeAll(() => {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(screenshotSetup, { jobs: MOCK_JOBS, runs: MOCK_RUNS });
  await page.reload();
  await page.waitForSelector('[data-testid="app-shell"]', { timeout: 20_000 });
});

// ---------------------------------------------------------------------------
// Screenshots
// ---------------------------------------------------------------------------

test('screen-01: Dashboard', async ({ page }) => {
  // Dashboard is the default start page; its job list shows the seeded jobs.
  await expect(page.getByTestId('page-dashboard')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.sv-dashboard-job').first()).toBeVisible({ timeout: 10_000 });
  await capture(page, 'screen-01-dashboard.png');
});

test('screen-02: Jobs-Liste', async ({ page }) => {
  await openJobs(page);
  // Wait for the job list to populate (jobs use card-based listitem layout, not table rows)
  await expect(page.getByRole('listitem').first()).toBeVisible({ timeout: 10_000 });
  await capture(page, 'screen-02-jobs.png');
});

test('screen-03: Pipeline-Editor (leer)', async ({ page }) => {
  await openJobs(page);
  await openPipelineEditorForNewJob(page);
  await capture(page, 'screen-03-pipeline-empty.png');
});

test('screen-04: Pipeline-Editor (Node-Popup)', async ({ page }) => {
  await openJobs(page);
  await openPipelineEditorForNewJob(page);

  await page.getByTestId('pipeline-name-input').fill('Dokumente-Backup täglich');
  // Add a source from the palette: the new step opens its settings in place.
  await page
    .getByRole('complementary', { name: 'Bausteine' })
    .getByRole('button', { name: 'Lokaler Ordner' })
    .first()
    .click();
  const config = page.locator('.sv-pipeline-node__inline-config');
  await expect(config).toBeVisible({ timeout: 10_000 });
  // The editor re-fits the view ~260 ms after the node lands (60 ms delay +
  // 200 ms pan/zoom). Captured earlier, the picture showed the settings cut
  // off at the right window edge — the node still sat where it was placed,
  // beside the '+' placeholder at zoom 1. Wait until the panel lies wholly
  // inside the canvas and has stopped moving.
  await expectSettledInsideCanvas(page, config);
  await capture(page, 'screen-04-pipeline-node.png');
});

test('screen-05: Pipeline-Editor (Validierungsfehler)', async ({ page }) => {
  await openJobs(page);
  await openPipelineEditorForNewJob(page);

  // A source without a folder and no destination: the editor lists the
  // problems, and Save says why it does not save.
  await page.getByTestId('pipeline-name-input').fill('Dokumente-Backup täglich');
  await page
    .getByRole('complementary', { name: 'Bausteine' })
    .getByRole('button', { name: 'Lokaler Ordner' })
    .first()
    .click();
  await expectSettledInsideCanvas(page, page.locator('.sv-pipeline-node__inline-config'));
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('validation-error-panel')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('pipeline-save').click();
  await expect(page.locator('.sv-pipeline-toolbar__save-error')).toBeVisible({ timeout: 10_000 });
  // The save error makes the toolbar taller and the canvas shorter.
  await expectSettledInsideCanvas(page, page.locator('.react-flow__node-pipelineNode').first());
  await capture(page, 'screen-05-pipeline-save.png');
});

test('screen-03/04/05 show three different pictures', () => {
  const hashes = [
    'screen-03-pipeline-empty.png',
    'screen-04-pipeline-node.png',
    'screen-05-pipeline-save.png',
  ].map((file) => {
    const picture = capturedThisRun.get(file);
    expect(picture, `${file} was not captured in this run`).toBeDefined();
    return createHash('sha256')
      .update(picture ?? Buffer.alloc(0))
      .digest('hex');
  });
  expect(new Set(hashes).size, 'the pipeline screenshots are identical').toBe(3);
});

test('screen-06: Verlauf & Logs', async ({ page }) => {
  await page
    .getByRole('button', { name: /history|verlauf/i })
    .first()
    .click();
  await expect(page.getByTestId('page-logs')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('table.sv-table--runs tbody tr')).toHaveCount(MOCK_RUNS.length);
  // At the default window the nine columns fit: no sideways scroll that cuts
  // off the log buttons (it did once "Dauer" and "Ø Geschwindigkeit" came).
  const overflow = await page
    .locator('.sv-table-wrapper')
    .first()
    .evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow, 'the Verlauf table scrolls sideways').toBeLessThanOrEqual(0);
  await capture(page, 'screen-06-logs.png');
});

test('screen-07: Einstellungen', async ({ page }) => {
  await page
    .getByRole('button', { name: /settings|einstellungen/i })
    .first()
    .click();
  await expect(page.getByTestId('page-settings')).toBeVisible({ timeout: 15_000 });
  // Every tab is visible: the strip hides its scrollbar, so a tab beyond its
  // edge ("Info", once) is one a mouse user does not know about.
  const tabOverflow = await page
    .locator('.sv-tabs__bar')
    .first()
    .evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(tabOverflow, 'the Settings tabs run past the window edge').toBeLessThanOrEqual(0);
  await capture(page, 'screen-07-settings.png');
});

test('screen-08: Foto-Sync', async ({ page }) => {
  await page
    .getByRole('button', { name: /photo|foto/i })
    .first()
    .click();
  await expect(page.getByTestId('page-photo-sync')).toBeVisible({ timeout: 15_000 });
  await capture(page, 'screen-08-photo-sync.png');
});

test('screen-09: AI-Chat geöffnet', async ({ page }) => {
  // The AI assistant opens from its button on the Jobs page.
  await openJobs(page);
  await page.getByTestId('ai-fab').click();
  await expect(page.getByTestId('ai-chat-panel')).toBeVisible({ timeout: 10_000 });
  await capture(page, 'screen-09-ai-chat.png');
});
