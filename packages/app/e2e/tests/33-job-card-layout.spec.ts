// ---------------------------------------------------------------------------
// SyncVault E2E — job card names stay readable (review 2026-11-12 #9)
// ---------------------------------------------------------------------------
// At the default 1200x800 window the job grid shows two ~445 px cards. #64
// gave the card actions words and capped them at 70 % of the header without
// letting them shrink, so the job name was cut to „D…“ — and next to
// „Fehlgeschlagen“ it got no width at all. The header now wraps: the actions
// move below the name instead. This measures the real layout at the default
// window and at the minimum width (900 px), for successful and failed cards.
// The unit-level contract is styles/job-card-layout.spec.ts.
// ---------------------------------------------------------------------------

import { test, expect, type Page } from '@playwright/test';
import { rmSync } from 'node:fs';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  postRunViaApi,
  waitForTerminalRuns,
  writeFileRel,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 90_000;
const NAMES = ['Dokumente-Backup täglich', 'Fotos NAS-Sync', 'Projekt-Archiv'] as const;

interface NameBox {
  name: string;
  clientWidth: number;
  scrollWidth: number;
  actionsInside: boolean;
}

async function measureCards(page: Page): Promise<NameBox[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-job-id]')).map((card) => {
      const name = card.querySelector<HTMLElement>('.sv-job-card__name');
      const actions = card.querySelector<HTMLElement>('.sv-job-card__actions');
      const cardRect = card.getBoundingClientRect();
      const actionsRect = actions?.getBoundingClientRect();
      return {
        name: name?.textContent ?? '',
        clientWidth: name?.clientWidth ?? 0,
        scrollWidth: name?.scrollWidth ?? 0,
        actionsInside:
          actionsRect !== undefined && actionsRect.right <= Math.ceil(cardRect.right) + 0.5,
      };
    }),
  );
}

test.describe('Job card header — the name is never cut to one letter', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let dirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (dirs) {
      await cleanupRealSync(dirs);
      dirs = null;
    }
  });

  test('1200x800 and 900x800: every name is fully visible and the actions stay in the card', async () => {
    dirs = makeRealSyncDirs('sv-card-layout');
    writeFileRel(dirs.sourceDir, 'a.txt', 'a');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const ids: string[] = [];
      for (const name of NAMES) {
        ids.push(await createJobViaApi(page, dirs.sourceDir, dirs.destDir, { name }));
      }
      // Two successful runs; the third job loses its source and fails.
      for (const id of ids.slice(0, 2)) {
        expect(await postRunViaApi(page, id)).toBeLessThan(300);
        await waitForTerminalRuns(page, id);
      }
      rmSync(dirs.sourceDir, { recursive: true, force: true });
      const failedId = ids[2] ?? '';
      expect(await postRunViaApi(page, failedId)).toBeLessThan(500);
      await waitForTerminalRuns(page, failedId).catch(() => []);

      for (const width of [1200, 900]) {
        await app.evaluate(({ BrowserWindow }, w) => {
          BrowserWindow.getAllWindows()[0]?.setSize(w, 800);
        }, width);
        await page.keyboard.press('Control+2');
        await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
        await expect(page.locator('[data-job-id]')).toHaveCount(NAMES.length, {
          timeout: 10_000,
        });

        const boxes = await measureCards(page);
        for (const box of boxes) {
          expect(NAMES).toContain(box.name);
          expect(box.clientWidth, `${box.name} at ${width}px`).toBeGreaterThanOrEqual(120);
          expect(box.scrollWidth, `${box.name} truncated at ${width}px`).toBeLessThanOrEqual(
            box.clientWidth,
          );
          expect(box.actionsInside, `${box.name} actions overflow at ${width}px`).toBe(true);
        }
      }
    } finally {
      await app.close();
    }
  });
});
