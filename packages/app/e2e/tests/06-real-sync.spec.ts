// ---------------------------------------------------------------------------
// SyncVault E2E — Real sync integration test (Welle D follow-up)
// ---------------------------------------------------------------------------
// Everything else in packages/app/e2e/ uses a renderer-side fetch mock
// (helpers/service-mock.ts). That isolates the UI flow from the sync
// engine, which is fast and reliable but DOES NOT PROVE THAT SYNC
// ACTUALLY WORKS. This spec fills that gap:
//
//   1. Create two real temporary directories on disk
//   2. Populate the source dir with test files (including a nested
//      subdirectory and different file sizes)
//   3. Launch Electron with the REAL embedded Fastify service (no
//      fetch mock) — the app now talks to a real sync engine backed
//      by better-sqlite3 and the real filesystem adapters
//   4. Use the renderer's fetch() (via page.evaluate) to POST a job
//      that syncs source → destination. Creating via REST instead of
//      drag-and-drop pipeline editor — but the request still goes
//      through the real service, real Zod validation, real DB writes.
//   5. Navigate to the Jobs page via keyboard shortcut Ctrl+2 and
//      click the UI Start button on the job card via its data-testid.
//   6. Poll the destination directory every 200 ms until the expected
//      files appear or the 20 s timeout expires.
//   7. Assert that every file in source has a matching file in
//      destination with identical content.
//
// Why this matters: the 24 mocked e2e tests never actually exercise
// the sync engine; the core unit tests exercise it in isolation. This
// spec is the first test that proves "I click Start and files
// actually copy" end-to-end on a real Electron app with a real FS.
//
// Teardown note: electron-main.ts before-quit handler was extended to
// call syncEngine.stop() before embeddedServer.close() so the cron
// scheduler + chokidar watchers release the event loop. Without that
// change, this spec hangs on app.close().
// ---------------------------------------------------------------------------

import { test, expect } from '@playwright/test';
import { _electron as electron } from 'playwright';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { assertServicePortFree } from '../helpers/real-sync-helper.js';

// Launch via app root so app.getVersion() reads the real SyncVault
// version — see PR #73 deep-review finding.
const APP_ROOT = path.join(__dirname, '..', '..');

// Deterministic content generator so assertions can recompute expected
// bytes instead of re-reading the source dir (which would be circular).
function contentFor(name: string, sizeKb: number): string {
  const line = `${name}:${'x'.repeat(80)}\n`;
  const reps = Math.max(1, Math.floor((sizeKb * 1024) / line.length));
  return line.repeat(reps);
}

interface TestFile {
  relPath: string;
  sizeKb: number;
}

const TEST_FILES: TestFile[] = [
  { relPath: 'readme.txt', sizeKb: 1 },
  { relPath: 'report.md', sizeKb: 8 },
  { relPath: 'docs/intro.md', sizeKb: 2 },
  { relPath: 'docs/notes/agenda.txt', sizeKb: 1 },
  { relPath: 'images/placeholder.bin', sizeKb: 32 },
];

test.describe('Real sync integration — actual filesystem round-trip', () => {
  test.setTimeout(120_000);

  // Unique tmp prefix so parallel runs and stale dirs never collide.
  const runId = `sv-real-sync-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const sourceDir = path.join(os.tmpdir(), runId, 'source');
  const destDir = path.join(os.tmpdir(), runId, 'dest');
  const userDataDir = path.join(os.tmpdir(), runId, 'userData');

  test.beforeAll(() => {
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(destDir, { recursive: true });
    mkdirSync(userDataDir, { recursive: true });

    for (const file of TEST_FILES) {
      const full = path.join(sourceDir, file.relPath);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, contentFor(file.relPath, file.sizeKb));
    }
  });

  test.afterAll(async () => {
    try {
      await rm(path.join(os.tmpdir(), runId), { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  });

  test('creates job, clicks Start in UI, verifies files land in destination', async () => {
    // Launch with NO SYNCVAULT_E2E=1 → embedded Fastify service starts
    // for real and the app talks to a real sync engine.
    // Real embedded service → it must be able to bind 7432.
    await assertServicePortFree();
    const app = await electron.launch({
      args: [APP_ROOT, `--user-data-dir=${userDataDir}`],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        ELECTRON_IS_DEV: '0',
      },
    });

    try {
      const page = await app.firstWindow();
      await page.waitForSelector('[data-testid="app-shell"]', { timeout: 30_000 });

      // ── Seed the FilePathPolicy allowlist with our tmp source + dest ──
      // Since FILE-POLICY-H1 (v0.2.2) the default allowlist is Documents /
      // Pictures / Music / Videos / Desktop / Downloads under the user's
      // home — os.tmpdir() is NOT in that set. Without this PUT the sync
      // engine rejects every path with `PathNotAllowedError` the instant
      // it touches the source, and the dest stays empty.
      await page.evaluate(
        async ({ src, dst }) => {
          const token = await window.syncvault.service.getAuthToken();
          const res = await fetch('http://127.0.0.1:7432/api/settings/allowed-roots', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ roots: [src, dst] }),
          });
          if (!res.ok) {
            const body = await res.text();
            throw new Error(`PUT /api/settings/allowed-roots failed: ${res.status} ${body}`);
          }
        },
        { src: sourceDir, dst: destDir },
      );

      // ── Create the sync job via REST API from inside the renderer ──
      const createResult = await page.evaluate(
        async ({ src, dst }) => {
          const token = await window.syncvault.service.getAuthToken();
          // Must use `127.0.0.1` not `localhost` (H-1) — the renderer CSP
          // connect-src lists only `http://127.0.0.1:7432`, so a localhost
          // request would be blocked with TypeError: Failed to fetch.
          const res = await fetch('http://127.0.0.1:7432/api/jobs', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({
              name: 'Real-sync integration test',
              description: '',
              type: 'backup',
              source: { type: 'local', path: src },
              destination: { type: 'local', path: dst },
              triggers: [{ type: 'manual' }],
              filters: {},
              options: {
                conflictStrategy: 'newer-wins',
                deleteOrphans: false,
              },
              enabled: true,
            }),
          });
          if (!res.ok) {
            const body = await res.text();
            throw new Error(`POST /api/jobs failed: ${res.status} ${body}`);
          }
          return res.json() as Promise<{ data: { id: string; name: string } }>;
        },
        { src: sourceDir, dst: destDir },
      );

      expect(createResult.data?.id).toBeTruthy();
      const jobId = createResult.data.id;

      // ── Navigate to Jobs via keyboard shortcut (locale-independent) ──
      await page.keyboard.press('Control+2');
      await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });

      // ── Click the real UI Start button on the new job card ──
      // The JobsPage useEffect fetches jobs on mount; the card appears
      // once the fetch resolves. Wait for the specific job's testid
      // rather than a generic poll so the assertion points at the
      // right jobId if this ever regresses.
      const startBtn = page.getByTestId(`job-start-${jobId}`);
      await startBtn.waitFor({ timeout: 15_000 });
      await startBtn.click();

      // ── Poll destination dir for expected files (deadline: 20 s) ──
      const deadline = Date.now() + 20_000;
      let observed: string[] = [];
      while (Date.now() < deadline) {
        observed = collectRelativePaths(destDir);
        if (observed.length >= TEST_FILES.length) break;
        await new Promise((r) => setTimeout(r, 200));
      }

      // ── Assert every source file landed in dest with correct bytes ──
      const expectedPaths = TEST_FILES.map((f) => f.relPath).sort();
      expect(observed.sort()).toEqual(expectedPaths);

      for (const file of TEST_FILES) {
        const destFull = path.join(destDir, file.relPath);
        expect(existsSync(destFull), `missing: ${file.relPath}`).toBe(true);
        const actual = readFileSync(destFull, 'utf-8');
        const expected = contentFor(file.relPath, file.sizeKb);
        expect(actual, `content mismatch: ${file.relPath}`).toBe(expected);
      }

      const totalKb = TEST_FILES.reduce((s, f) => s + f.sizeKb, 0);
      console.log(
        `REAL-SYNC: ${TEST_FILES.length} files (${totalKb} KB) synced ` +
          `${sourceDir} → ${destDir} via UI Start button`,
      );
    } finally {
      await app.close();
    }
  });
});

/** Recursively collect every file path in `root`, returned relative to root. */
function collectRelativePaths(root: string): string[] {
  const out: string[] = [];
  function walk(dir: string, prefix: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  }
  walk(root, '');
  return out;
}
