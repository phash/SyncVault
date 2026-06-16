// ---------------------------------------------------------------------------
// SyncVault E2E — shared helper for real-sync tests (Welle E)
// ---------------------------------------------------------------------------
// Factors out the repeated setup dance for tests that need a real
// embedded Fastify service + real filesystem + real Electron UI:
//
//   1. Make a unique tmp directory tree (source / dest / userData)
//   2. Launch Electron without SYNCVAULT_E2E=1 so the service boots
//   3. Wait for the app-shell data-testid
//   4. POST /api/jobs via the renderer (inherits the auth header from
//      the preload). Overrides merge on top of a sensible default.
//   5. Navigate to the Jobs page via Control+2 and click the real UI
//      Start button, then poll the destination dir for expected files.
//   6. Tear down cleanly.
//
// Kept intentionally small — if a test needs something uncommon
// (intermediate assertions between start and wait, multiple runs,
// scripted conflict injection) it can still call the individual
// primitives directly.
// ---------------------------------------------------------------------------

import type { ElectronApplication, Page } from 'playwright';
import { _electron as electron } from 'playwright';
import { expect, type PlaywrightTestArgs } from '@playwright/test';
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  utimesSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

// Launch Electron with the app ROOT directory (not the main JS file) so
// it reads packages/app/package.json and `app.getVersion()` returns the
// SyncVault version instead of Electron's runtime version. See PR #73
// deep-review finding for the Electron CLI quirk.
export const APP_ROOT = path.join(__dirname, '..', '..');
/** @deprecated Use APP_ROOT. Kept for backwards compat only. */
export const MAIN_JS = path.join(__dirname, '..', '..', 'dist', 'main', 'electron-main.js');

// ---------------------------------------------------------------------------
// Directory helpers
// ---------------------------------------------------------------------------

export interface RealSyncDirs {
  runId: string;
  root: string;
  sourceDir: string;
  destDir: string;
  userDataDir: string;
}

/** Allocate a fresh tmp directory tree for one real-sync test run. */
export function makeRealSyncDirs(prefix = 'sv-real-sync'): RealSyncDirs {
  const runId = `${prefix}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const root = path.join(os.tmpdir(), runId);
  const sourceDir = path.join(root, 'source');
  const destDir = path.join(root, 'dest');
  const userDataDir = path.join(root, 'userData');
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(destDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  return { runId, root, sourceDir, destDir, userDataDir };
}

/** Write a file inside `baseDir`, creating parent dirs as needed. */
export function writeFileRel(baseDir: string, relPath: string, content: string | Buffer): void {
  const full = path.join(baseDir, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** Set the mtime / atime on a file inside `baseDir`. */
export function setMtimeRel(baseDir: string, relPath: string, epochMs: number): void {
  const full = path.join(baseDir, relPath);
  const date = new Date(epochMs);
  utimesSync(full, date, date);
}

/** Recursively collect every file path inside `root`, relative to root. */
export function collectRelativePaths(root: string): string[] {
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
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) out.push(rel);
    }
  }
  walk(root, '');
  return out;
}

/** Read a file inside `baseDir` as utf-8. */
export function readRel(baseDir: string, relPath: string): string {
  return readFileSync(path.join(baseDir, relPath), 'utf-8');
}

/** Check whether a file exists inside `baseDir`. */
export function existsRel(baseDir: string, relPath: string): boolean {
  return existsSync(path.join(baseDir, relPath));
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

/**
 * Launch Electron WITHOUT SYNCVAULT_E2E=1 so the real embedded Fastify
 * service starts. Returns the app + page, both ready to use.
 *
 * @param extraEnv - Optional extra environment variables merged on top of the
 *   base env. Useful for e.g. `{ SYNCVAULT_SKIP_DIALOGS: '1' }` to suppress
 *   native file-picker dialogs in headless e2e runs.
 */
export async function launchRealApp(
  userDataDir: string,
  extraEnv?: Record<string, string>,
): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [APP_ROOT, `--user-data-dir=${userDataDir}`],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      ELECTRON_IS_DEV: '0',
      // Intentionally NOT setting SYNCVAULT_E2E so the embedded
      // service runs for real. before-quit → syncEngine.stop() ensures
      // the cron scheduler + chokidar watchers release the event loop
      // on teardown (see electron-main.ts).
      ...extraEnv,
    },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="app-shell"]', { timeout: 30_000 });
  return { app, page };
}

/** Clean up the tmp tree created by `makeRealSyncDirs`. Best-effort. */
export async function cleanupRealSync(dirs: RealSyncDirs): Promise<void> {
  try {
    await rm(dirs.root, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

/**
 * Ensure the given absolute paths are present in the sync engine's
 * `FilePathPolicy` allowlist. Does `GET /api/settings/allowed-roots` →
 * merge with the supplied paths (de-duplicated) → `PUT` the union back.
 *
 * Why this exists: since FILE-POLICY-H1 (v0.2.2) the default allowlist is
 * `[Documents, Pictures, Music, Videos, Desktop, Downloads]` under the
 * user's home directory. Real-sync tests allocate their source + dest
 * under `os.tmpdir()` which is NOT in that default set, so without this
 * helper every sync run fails with `PathNotAllowedError` the instant it
 * touches the source — and the dest stays empty. The symptom is a silent
 * test failure because the run status + error is only visible via the
 * REST API and the helper's `waitForDest` just polls the filesystem.
 *
 * Why MERGE instead of REPLACE: multi-job tests like 11-multi-job create
 * several jobs with different tmp dirs and expect each to be allowed.
 * The underlying `PUT /api/settings/allowed-roots` endpoint has replace
 * semantics (correct for the real API contract), so a naive PUT would
 * wipe the previous test's roots. This helper hides that by doing the
 * GET → union → PUT dance so callers can just say "ensure these roots
 * are allowed, in addition to whatever else is already there".
 *
 * Callers should invoke this AFTER `launchRealApp` and BEFORE
 * `createJobViaApi`. The tests use a fresh `userDataDir` per run, so
 * nothing bleeds into other test files.
 */
export async function setAllowedRootsViaApi(page: Page, roots: string[]): Promise<void> {
  await page.evaluate(async (newRoots) => {
    const token = await window.syncvault.service.getAuthToken();
    const hdr = token ? { Authorization: `Bearer ${token}` } : {};

    // GET existing allowlist (returns the stored or default roots).
    const getRes = await fetch('http://localhost:7432/api/settings/allowed-roots', {
      headers: hdr,
    });
    if (!getRes.ok) {
      const text = await getRes.text();
      throw new Error(`GET /api/settings/allowed-roots failed: ${getRes.status} ${text}`);
    }
    const existing = ((await getRes.json()) as { data: string[] }).data;

    // Merge + dedupe. Preserves existing entries so multiple calls accumulate.
    const merged = Array.from(new Set([...existing, ...newRoots]));

    const putRes = await fetch('http://localhost:7432/api/settings/allowed-roots', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...hdr },
      body: JSON.stringify({ roots: merged }),
    });
    if (!putRes.ok) {
      const text = await putRes.text();
      throw new Error(`PUT /api/settings/allowed-roots failed: ${putRes.status} ${text}`);
    }
  }, roots);
}

// ---------------------------------------------------------------------------
// Job REST helpers (invoked inside the renderer via page.evaluate)
// ---------------------------------------------------------------------------

export type JobType = 'backup' | 'sync-one' | 'sync-two';
export type ConflictStrategy = 'newer-wins' | 'source-wins' | 'manual';

export interface CreateJobOptions {
  name?: string;
  type?: JobType;
  conflictStrategy?: ConflictStrategy;
  retryCount?: number;
  retryDelayMs?: number;
  versionBackup?: boolean;
  deleteOrphans?: boolean;
  /**
   * Optional file filter. Each field maps to `FileFilterSchema`; undefined
   * fields are omitted so the server default applies.
   */
  filters?: {
    include?: string[];
    exclude?: string[];
    minSize?: number;
    maxSize?: number;
    includeHidden?: boolean;
  };
}

/**
 * POST a new job via the embedded service REST API. Must be called from
 * inside a page context (the fetch runs in the renderer so it inherits
 * the auth-token plumbing from preload).
 *
 * Also seeds the FilePathPolicy allowlist with `sourceDir` + `destDir`
 * via `setAllowedRootsViaApi` BEFORE posting the job. Since FILE-POLICY-H1
 * the default allowlist is the user's Documents / Pictures / etc., and
 * `os.tmpdir()` is NOT in that set — without the seed the sync engine
 * rejects every run with `PathNotAllowedError` and the destination stays
 * empty.
 *
 * Returns the created job's id.
 */
export async function createJobViaApi(
  page: Page,
  sourceDir: string,
  destDir: string,
  opts: CreateJobOptions = {},
): Promise<string> {
  // Seed the allowlist — one call covers both source and dest.
  await setAllowedRootsViaApi(page, [sourceDir, destDir]);

  const body = {
    name: opts.name ?? 'Real-sync test job',
    description: '',
    type: (opts.type ?? 'backup') as JobType,
    source: { type: 'local', path: sourceDir },
    destination: { type: 'local', path: destDir },
    triggers: [{ type: 'manual' }],
    filters: opts.filters ?? {},
    options: {
      conflictStrategy: opts.conflictStrategy ?? 'newer-wins',
      retryCount: opts.retryCount ?? 0,
      retryDelayMs: opts.retryDelayMs ?? 0,
      versionBackup: opts.versionBackup ?? false,
      deleteOrphans: opts.deleteOrphans ?? false,
    },
    enabled: true,
  };

  const id = await page.evaluate(async (payload) => {
    const token = await window.syncvault.service.getAuthToken();
    // Must use `localhost` not `127.0.0.1` — the renderer CSP
    // connect-src lists only http://localhost:7432.
    const res = await fetch('http://localhost:7432/api/jobs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`POST /api/jobs failed: ${res.status} ${text}`);
    }
    const json = (await res.json()) as { data: { id: string } };
    return json.data.id;
  }, body);
  expect(id, 'job id returned from POST /api/jobs').toBeTruthy();
  return id;
}

/**
 * Navigate to the Jobs page via Control+2 and click the real UI Start
 * button on the card with matching `job-start-<id>` data-testid.
 */
export async function clickStartInUi(page: Page, jobId: string): Promise<void> {
  await page.keyboard.press('Control+2');
  await page.waitForSelector('[data-testid="page-jobs"]', { timeout: 10_000 });
  const startBtn = page.getByTestId(`job-start-${jobId}`);
  await startBtn.waitFor({ timeout: 15_000 });
  await startBtn.click();
}

/**
 * Poll a predicate over the destination directory contents until either
 * the predicate returns true or the deadline expires. Returns the final
 * snapshot of relative paths regardless of success/timeout so callers
 * can make tailored assertions.
 */
export async function waitForDest(
  destDir: string,
  predicate: (paths: string[]) => boolean,
  timeoutMs = 20_000,
  pollMs = 200,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let snapshot: string[] = [];
  while (Date.now() < deadline) {
    snapshot = collectRelativePaths(destDir);
    if (predicate(snapshot)) return snapshot;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return snapshot;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _UnusedArgs = PlaywrightTestArgs;
