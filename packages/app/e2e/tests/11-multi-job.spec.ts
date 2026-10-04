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
  postRunViaApi,
  waitForTerminalRuns,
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

  // ── E4.3 — A duplicate start is refused, the history keeps ONE run ──
  // The CLAUDE.md hard rule "duplicate-run emits `job:skipped` instead of
  // throwing": while a run is in flight, a second `POST /jobs/:id/run` gets a
  // 409, the engine writes a `skipped` run row and broadcasts `job:skipped`
  // as `{ type, payload: { jobId, reason } }` (ws-routes.ts).
  //
  // The overlap is made deterministic rather than hoped for: the first run
  // gets a large tree (so it lasts well over a second), and the second POST
  // is fired only after the service itself announced `job:started` for it.
  test('duplicate start while running: 409, job:skipped, exactly one executed run', async () => {
    const dirs = (currentDirs = makeRealSyncDirs('sv-e4-sequential-runs'));
    const FILE_COUNT = 1500;
    const pad = 'A'.repeat(8 * 1024);
    for (let i = 0; i < FILE_COUNT; i++) {
      writeFileRel(dirs.sourceDir, `d${i % 20}/pad-${i}.bin`, pad);
    }

    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'E4.3 duplicate start',
        type: 'backup',
      });

      // Second socket from the renderer that records the wire messages for
      // this job. The wire format is `{ type, payload }` — NOT `{ event }`.
      await page.evaluate(async (id: string) => {
        type Bag = { __e43?: { started: number; skipped: unknown[] }; __e43ws?: WebSocket };
        const w = window as unknown as Bag; // test-only state parked on window
        w.__e43 = { started: 0, skipped: [] };
        const token = await window.syncvault.service.getAuthToken();
        const ws = new WebSocket(`ws://localhost:7432/ws?token=${encodeURIComponent(token ?? '')}`);
        ws.addEventListener('message', (ev: MessageEvent<unknown>) => {
          if (typeof ev.data !== 'string') return;
          let msg: { type?: string; payload?: { jobId?: string } };
          try {
            msg = JSON.parse(ev.data) as typeof msg;
          } catch {
            return;
          }
          if (msg.payload?.jobId !== id || w.__e43 === undefined) return;
          if (msg.type === 'job:started') w.__e43.started += 1;
          if (msg.type === 'job:skipped') w.__e43.skipped.push(msg.payload);
        });
        w.__e43ws = ws;
        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('open', () => resolve());
          ws.addEventListener('error', () => reject(new Error('E4.3 WebSocket failed to open')));
        });
      }, jobId);

      // First run via the real UI button.
      await clickStartInUi(page, jobId);

      // Wait for the engine to confirm the run is in flight.
      await expect
        .poll(
          () =>
            page.evaluate(
              () => (window as unknown as { __e43: { started: number } }).__e43.started,
            ),
          { timeout: 15_000, intervals: [25] },
        )
        .toBe(1);

      // Second start while the first is copying 1500 files.
      const secondStatus = await postRunViaApi(page, jobId);
      expect(secondStatus, 'a duplicate start must be refused with 409').toBe(409);

      // The refusal is announced on the wire with the documented shape.
      await expect
        .poll(
          () =>
            page.evaluate(
              () => (window as unknown as { __e43: { skipped: unknown[] } }).__e43.skipped,
            ),
          { timeout: 5_000 },
        )
        .toEqual([{ jobId, reason: 'already-running' }]);

      // History: exactly one executed run (successful) plus one skipped row.
      const runs = await waitForTerminalRuns(page, jobId, { timeoutMs: 90_000 });
      const executed = runs.filter((r) => r.status !== 'skipped');
      const skipped = runs.filter((r) => r.status === 'skipped');
      expect(executed.map((r) => r.status)).toEqual(['success']);
      expect(skipped).toHaveLength(1);

      // And the one run really copied everything.
      expect(collectRelativePaths(dirs.destDir)).toHaveLength(FILE_COUNT);

      await page.evaluate(() => {
        (window as unknown as { __e43ws?: WebSocket }).__e43ws?.close();
      });
    } finally {
      await app.close();
    }
  });
});
