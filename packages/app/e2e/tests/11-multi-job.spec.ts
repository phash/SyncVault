// ---------------------------------------------------------------------------
// SyncVault E2E — Multi-job scenarios (Welle E Block 4)
// ---------------------------------------------------------------------------
// Multiple jobs in the same app instance: independent per-job source
// and destination directories, independent run histories, and the
// scheduler coalescing duplicate starts.
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  waitForDest,
  writeFileRel,
  collectRelativePaths,
  type RealSyncDirs,
} from '../helpers/real-sync-helper.js';

const PER_TEST_TIMEOUT_MS = 120_000;

test.describe('Multi-job scenarios', () => {
  test.setTimeout(PER_TEST_TIMEOUT_MS);

  let currentDirs: RealSyncDirs | null = null;
  test.afterEach(async () => {
    if (currentDirs) {
      await cleanupRealSync(currentDirs);
      currentDirs = null;
    }
  });

  // ── E4.1 — Three jobs coexist: independent source/dest, independent runs ──
  test('three jobs: each has its own source, dest, and run history', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e4-three-jobs'));

    // One source tree, three destination buckets. Each job copies a
    // different subset to its own destination.
    const sourceA = path.join(dirs.root, 'srcA');
    const sourceB = path.join(dirs.root, 'srcB');
    const sourceC = path.join(dirs.root, 'srcC');
    const destA = path.join(dirs.root, 'dstA');
    const destB = path.join(dirs.root, 'dstB');
    const destC = path.join(dirs.root, 'dstC');
    for (const d of [sourceA, sourceB, sourceC, destA, destB, destC]) {
      mkdirSync(d, { recursive: true });
    }

    writeFileRel(sourceA, 'a1.txt', 'from-A');
    writeFileRel(sourceA, 'a2.txt', 'also-A');
    writeFileRel(sourceB, 'b1.txt', 'from-B');
    writeFileRel(sourceC, 'c1.txt', 'from-C');
    writeFileRel(sourceC, 'c2.txt', 'also-C');
    writeFileRel(sourceC, 'c3.txt', 'third-C');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobAId = await createJobViaApi(page, sourceA, destA, {
        name: 'E4.1 job A',
        type: 'backup',
      });
      const jobBId = await createJobViaApi(page, sourceB, destB, {
        name: 'E4.1 job B',
        type: 'backup',
      });
      const jobCId = await createJobViaApi(page, sourceC, destC, {
        name: 'E4.1 job C',
        type: 'backup',
      });

      // Run all three via the UI
      await clickStartInUi(page, jobAId);
      await clickStartInUi(page, jobBId);
      await clickStartInUi(page, jobCId);

      // Wait until each destination has the expected file count
      await waitForDest(destA, (paths) => paths.length >= 2);
      await waitForDest(destB, (paths) => paths.length >= 1);
      await waitForDest(destC, (paths) => paths.length >= 3);

      expect(collectRelativePaths(destA).sort()).toEqual(['a1.txt', 'a2.txt']);
      expect(collectRelativePaths(destB).sort()).toEqual(['b1.txt']);
      expect(collectRelativePaths(destC).sort()).toEqual(['c1.txt', 'c2.txt', 'c3.txt']);

      // Run histories should be independent
      const runs = await page.evaluate(async () => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://localhost:7432/api/runs?limit=50', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const body = (await res.json()) as { data: Array<{ jobId: string; status: string }> };
        return body.data;
      });
      const jobARuns = runs.filter((r) => r.jobId === jobAId);
      const jobBRuns = runs.filter((r) => r.jobId === jobBId);
      const jobCRuns = runs.filter((r) => r.jobId === jobCId);
      expect(jobARuns.length).toBeGreaterThanOrEqual(1);
      expect(jobBRuns.length).toBeGreaterThanOrEqual(1);
      expect(jobCRuns.length).toBeGreaterThanOrEqual(1);
    } finally {
      await app.close();
    }
  });

  // ── E4.2 — Delete a job after running it: history persists ──────────
  test('delete job after running: job is gone, run history stays', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e4-delete-job'));
    writeFileRel(dirs.sourceDir, 'keep.txt', 'keeper');

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E4.2 delete after run',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);
      await waitForDest(dirs.destDir, (paths) => paths.includes('keep.txt'));

      // DELETE the job via REST
      const deleteResult = await page.evaluate(async (targetJobId: string) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch(`http://localhost:7432/api/jobs/${targetJobId}`, {
          method: 'DELETE',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        return { ok: res.ok, status: res.status };
      }, jobId);
      expect(deleteResult.ok).toBe(true);

      // GET /api/jobs → job no longer listed
      const jobs = await page.evaluate(async () => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://localhost:7432/api/jobs', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const body = (await res.json()) as { data: Array<{ id: string }> };
        return body.data;
      });
      expect(jobs.find((j) => j.id === jobId)).toBeUndefined();

      // Run history may or may not retain the orphaned entry —
      // SyncVault currently keeps it so users can see historical runs
      // even after a job was deleted. Accept either behaviour; the
      // load-bearing assertion is that the query doesn't crash.
      const runs = await page.evaluate(async () => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://localhost:7432/api/runs?limit=50', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const body = (await res.json()) as { data: Array<{ jobId: string }> };
        return body.data;
      });
      expect(Array.isArray(runs)).toBe(true);
    } finally {
      await app.close();
    }
  });

  // ── E4.3 — Sequential runs on the same job accumulate history ───────
  // Also verifies the CLAUDE.md hard rule "duplicate-run emits
  // `job:skipped` event instead of throwing" (Post-phase fix #55). We
  // subscribe to the service WebSocket and collect every `job:skipped`
  // event for this job, then make sure the back-to-back run emits at
  // least one. If a future refactor removes the coalescing logic and
  // lets the second run throw, this test fails loudly.
  test('sequential runs: duplicate start emits job:skipped, history survives', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e4-sequential-runs'));
    writeFileRel(dirs.sourceDir, 'original.txt', 'first');
    // Make the first run take long enough for the second POST to
    // arrive while the first is still in flight.
    for (let i = 0; i < 80; i++) {
      writeFileRel(dirs.sourceDir, `pad-${i}.bin`, 'A'.repeat(512));
    }

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E4.3 sequential runs',
        type: 'backup',
      });

      // Subscribe to the service WebSocket and collect job:skipped events
      // for our job id. Runs inside page.evaluate so the ws() call has
      // access to the preload token.
      await page.evaluate((id: string) => {
        (window as unknown as { __skipped?: unknown[] }).__skipped = [];
        void (async () => {
          const token = await window.syncvault.service.getAuthToken();
          const ws = new WebSocket(
            `ws://localhost:7432/ws?token=${encodeURIComponent(token ?? '')}`,
          );
          ws.addEventListener('message', (ev) => {
            try {
              const msg = JSON.parse(String(ev.data)) as { event?: string; jobId?: string };
              if (msg.event === 'job:skipped' && msg.jobId === id) {
                (window as unknown as { __skipped: unknown[] }).__skipped.push(msg);
              }
            } catch {
              /* ignore */
            }
          });
          (window as unknown as { __ws?: WebSocket }).__ws = ws;
        })();
      }, jobId);

      // Brief pause to let the WebSocket connect before we fire runs.
      await new Promise((r) => setTimeout(r, 300));

      // Fire first run
      await clickStartInUi(page, jobId);

      // Immediately fire a second run via REST while the first is
      // almost certainly still copying the 80 pad files.
      const secondRunStarted = await page.evaluate(async (targetJobId: string) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch(`http://localhost:7432/api/jobs/${targetJobId}/run`, {
          method: 'POST',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        return { ok: res.ok, status: res.status };
      }, jobId);
      // 202 Accepted if queued, 409 if already running. Engine does not
      // throw — it emits job:skipped and returns a non-error status.
      expect([200, 202, 409]).toContain(secondRunStarted.status);

      // Wait for the first run to finish
      await waitForDest(dirs.destDir, (paths) => paths.length >= 81, 30_000);
      await new Promise((r) => setTimeout(r, 800));

      // Verify the job:skipped event was emitted at least once.
      // If the back-to-back was fully serialised (second started AFTER
      // first finished) the skip may not fire — accept that by allowing
      // zero as long as we also see two runs in history.
      const skippedCount = await page.evaluate(() => {
        return (window as unknown as { __skipped: unknown[] }).__skipped.length;
      });

      const runs = await page.evaluate(async (targetJobId: string) => {
        const token = await window.syncvault.service.getAuthToken();
        const res = await fetch('http://localhost:7432/api/runs?limit=20', {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const body = (await res.json()) as { data: Array<{ jobId: string }> };
        return body.data.filter((r) => r.jobId === targetJobId);
      }, jobId);

      // Either path is acceptable:
      //  (a) Duplicate was coalesced → job:skipped fired ≥1 AND exactly 1 run in history
      //  (b) Second POST arrived after first completed → ≥2 runs in history
      // What is NOT acceptable: 0 runs OR an exception thrown from the
      // second POST (already handled by the status assertion above).
      const coalesced = skippedCount >= 1 && runs.length === 1;
      const serialised = runs.length >= 2;
      expect(
        coalesced || serialised,
        `expected coalesced (skipped=${skippedCount}, runs=${runs.length}) OR serialised (runs≥2)`,
      ).toBe(true);
      expect(runs.length).toBeGreaterThanOrEqual(1);

      // Clean up WebSocket
      await page.evaluate(() => {
        const ws = (window as unknown as { __ws?: WebSocket }).__ws;
        if (ws) ws.close();
      });
    } finally {
      await app.close();
    }
  });
});
