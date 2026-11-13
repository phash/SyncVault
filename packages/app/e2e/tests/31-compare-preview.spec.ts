// ---------------------------------------------------------------------------
// SyncVault E2E — compare preview (review 2026-11-12 #0, #10, #65)
// ---------------------------------------------------------------------------
// The "Vorschau" on a sync job card shows what the next run would do, built
// by GET /api/jobs/:id/compare from the same scan and diff as a run. It must
// change NOTHING on disk; "Jetzt synchronisieren" then runs the full plan.
// Mirror job with one new file, one changed file and one orphan: the preview
// lists the three rows with what happens in the destination column, both
// folders stay as they were and no run exists — then the run, and the disk.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  listRunsForJobViaApi,
  waitForTerminalRuns,
  writeFileRel,
  setMtimeRel,
  readRel,
  existsRel,
  collectRelativePaths,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 90_000;

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of collectRelativePaths(dir)) out[rel] = readRel(dir, rel);
  return out;
}

test.describe('Compare preview — read-only, then the real run', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let dirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (dirs) {
      await cleanupRealSync(dirs);
      dirs = null;
    }
  });

  test('mirror: the preview lists new / overwrite / delete and touches nothing; the run does it', async () => {
    dirs = makeRealSyncDirs('sv-compare');
    writeFileRel(dirs.sourceDir, 'neu.txt', 'neu');
    writeFileRel(dirs.sourceDir, 'geaendert.txt', 'neue Fassung');
    writeFileRel(dirs.destDir, 'geaendert.txt', 'alt');
    setMtimeRel(dirs.destDir, 'geaendert.txt', Date.now() - 3_600_000);
    writeFileRel(dirs.destDir, 'waise.txt', 'waise');
    const before = { source: snapshot(dirs.sourceDir), dest: snapshot(dirs.destDir) };

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'Compare mirror',
        type: 'sync-one',
        conflictStrategy: 'source-wins',
        deleteOrphans: true,
      });

      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      await page.getByTestId(`job-preview-${jobId}`).click();
      await page.waitForSelector('[data-testid="page-compare"]', { timeout: 10_000 });

      const row = (p: string): ReturnType<typeof page.getByTestId> =>
        page.getByTestId(`compare-row-${p}`);
      await expect(row('neu.txt')).toBeVisible({ timeout: 20_000 });
      // Columns: path (row header), Quelle, Ziel, Größe.
      const destCell = (p: string): ReturnType<typeof page.locator> =>
        row(p).getByRole('cell').nth(1);
      const sourceCell = (p: string): ReturnType<typeof page.locator> =>
        row(p).getByRole('cell').nth(0);
      await expect(destCell('neu.txt')).toContainText('Neu – wird angelegt');
      await expect(destCell('geaendert.txt')).toContainText('Wird überschrieben');
      await expect(destCell('waise.txt')).toContainText('Wird gelöscht');
      for (const p of ['neu.txt', 'geaendert.txt', 'waise.txt']) {
        await expect(sourceCell(p)).toContainText('bleibt unverändert');
      }
      await expect(page.getByTestId('compare-summary')).toContainText('Neu: 1');
      await expect(page.getByTestId('compare-summary')).toContainText('Überschreiben: 1');
      await expect(page.getByTestId('compare-summary')).toContainText('Löschen: 1');
      await expect(page.getByRole('checkbox')).toHaveCount(0);
      await expect(page.getByText('Dienst nicht erreichbar')).toHaveCount(0);

      // NOTHING changed: both folders as before, no run row.
      expect(snapshot(dirs.sourceDir)).toEqual(before.source);
      expect(snapshot(dirs.destDir)).toEqual(before.dest);
      expect(await listRunsForJobViaApi(page, jobId)).toEqual([]);

      await page.getByRole('button', { name: 'Jetzt synchronisieren' }).click();
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
      const runs = await waitForTerminalRuns(page, jobId);
      expect(runs[0]?.status).toBe('success');

      expect(readRel(dirs.destDir, 'neu.txt')).toBe('neu');
      expect(readRel(dirs.destDir, 'geaendert.txt')).toBe('neue Fassung');
      expect(existsRel(dirs.destDir, 'waise.txt')).toBe(false);
      expect(snapshot(dirs.sourceDir)).toEqual(before.source);
    } finally {
      await app.close();
    }
  });
});
