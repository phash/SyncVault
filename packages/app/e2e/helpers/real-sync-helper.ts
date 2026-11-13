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
import { execFileSync } from 'node:child_process';
import net from 'node:net';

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

/** The port the embedded service binds (`electron-main.ts`: `127.0.0.1:7432`). */
export const SERVICE_PORT = 7432;

/** One TCP connect attempt: true when something accepts on the port. */
function portAcceptsConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    socket.setTimeout(1_000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * Fail fast, and say why, when port 7432 is already taken.
 *
 * Without this, a stray SyncVault (a dev session, an installed service, a
 * previous test's Electron that never quit) owns the port, the freshly
 * launched app's embedded server fails to bind, and the renderer talks to the
 * STRANGER's service with the wrong token — every test then fails three
 * assertions later with a 401 or an empty destination that reads like a sync
 * bug. A short grace period covers the previous test's app still releasing
 * the socket.
 */
export async function assertServicePortFree(graceMs = 5_000): Promise<void> {
  const deadline = Date.now() + graceMs;
  for (;;) {
    if (!(await portAcceptsConnections(SERVICE_PORT))) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `port ${SERVICE_PORT} busy: another process (a running SyncVault, the installed ` +
          `service or a leftover Electron from an earlier test) is listening on ` +
          `127.0.0.1:${SERVICE_PORT}. Stop it before running the real-service e2e tests.`,
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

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
  await assertServicePortFree();
  const app = await electron.launch({
    // `--lang=de`: a fresh profile follows the system language (Review
    // 2026-11-12 #102); the specs assert German text on any host.
    args: [APP_ROOT, `--user-data-dir=${userDataDir}`, '--lang=de'],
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
    const hdr: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

    // GET existing allowlist (returns the stored or default roots).
    const getRes = await fetch('http://127.0.0.1:7432/api/settings/allowed-roots', {
      headers: hdr,
    });
    if (!getRes.ok) {
      const text = await getRes.text();
      throw new Error(`GET /api/settings/allowed-roots failed: ${getRes.status} ${text}`);
    }
    const existing = ((await getRes.json()) as { data: string[] }).data;

    // Merge + dedupe. Preserves existing entries so multiple calls accumulate.
    const merged = Array.from(new Set([...existing, ...newRoots]));

    const putRes = await fetch('http://127.0.0.1:7432/api/settings/allowed-roots', {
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
  /** Defaults to a manual trigger (started by a click on Start). */
  triggers?: Array<Record<string, unknown>>;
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
    triggers: opts.triggers ?? [{ type: 'manual' }],
    filters: opts.filters ?? {},
    options: {
      conflictStrategy: opts.conflictStrategy ?? 'newer-wins',
      deleteOrphans: opts.deleteOrphans ?? false,
    },
    enabled: true,
  };

  const id = await page.evaluate(async (payload) => {
    const token = await window.syncvault.service.getAuthToken();
    // Must use `127.0.0.1` not `localhost` (H-1) — the renderer CSP
    // connect-src lists only http://127.0.0.1:7432.
    const res = await fetch('http://127.0.0.1:7432/api/jobs', {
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

// ---------------------------------------------------------------------------
// Run-history helpers
// ---------------------------------------------------------------------------
// A sync run is asynchronous: `POST /jobs/:id/run` answers 202 long before the
// engine finishes, and a FAILED run leaves no trace in the destination at all.
// So "the destination is still empty" proves nothing until the run has
// actually ended. Every negative assertion waits for a terminal run row first.
// ---------------------------------------------------------------------------

/** One row of `GET /api/runs` (the subset the specs assert on). */
export interface RunRow {
  id: string;
  /** The owner's id — a job's, or (`kind: 'workflow'`) a Sicherung's. */
  jobId: string;
  /** 'job', or since 0.10.4 'workflow' (a Sicherung). */
  kind: 'job' | 'workflow';
  status: string;
  startedAt: number;
  finishedAt: number | null;
  filesScanned: number;
  filesCopied: number;
  bytesTotal: number;
  errorMessage: string | null;
}

/** Statuses after which the engine will not touch the run again. */
export const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'success',
  'warning',
  'error',
  'cancelled',
  'skipped',
]);

/** Every run row for `jobId`, newest first (as the service orders them). */
export async function listRunsForJobViaApi(page: Page, jobId: string): Promise<RunRow[]> {
  return page.evaluate(async (id) => {
    const token = await window.syncvault.service.getAuthToken();
    const res = await fetch('http://127.0.0.1:7432/api/runs?limit=200', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GET /api/runs failed: ${res.status} ${text}`);
    }
    const json = (await res.json()) as { data: RunRow[] };
    return json.data.filter((r) => r.jobId === id);
  }, jobId);
}

/**
 * Wait until `jobId` has at least `minRuns` executed (non-`skipped`) runs and
 * none of them is still `running`/`paused`. Returns every run row for the job.
 * Throws — never returns a half-finished snapshot — on timeout.
 */
export async function waitForTerminalRuns(
  page: Page,
  jobId: string,
  { minRuns = 1, timeoutMs = 30_000 }: { minRuns?: number; timeoutMs?: number } = {},
): Promise<RunRow[]> {
  const deadline = Date.now() + timeoutMs;
  let rows: RunRow[] = [];
  while (Date.now() < deadline) {
    rows = await listRunsForJobViaApi(page, jobId);
    const executed = rows.filter((r) => r.status !== 'skipped');
    if (executed.length >= minRuns && executed.every((r) => TERMINAL_RUN_STATUSES.has(r.status))) {
      return rows;
    }
    // The service rate-limits every client to 100 requests a minute; a
    // 150 ms poll alone used 400, so a run longer than ~15 s got a 429.
    await new Promise((r) => setTimeout(r, 750));
  }
  throw new Error(
    `job ${jobId} did not reach ${minRuns} terminal run(s) within ${timeoutMs} ms; ` +
      `last snapshot: ${JSON.stringify(rows.map((r) => r.status))}`,
  );
}

/** `POST /api/jobs/:id/run` from the renderer; returns the HTTP status. */
export async function postRunViaApi(page: Page, jobId: string): Promise<number> {
  return page.evaluate(async (id) => {
    const token = await window.syncvault.service.getAuthToken();
    const res = await fetch(`http://127.0.0.1:7432/api/jobs/${id}/run`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return res.status;
  }, jobId);
}

// ---------------------------------------------------------------------------
// Sicherung (backup workflow) REST helpers
// ---------------------------------------------------------------------------
// A Sicherung is a WORKFLOW, not a Job: `source…` → `backup` → `retention`,
// with the backup→retention edge carrying `on-success` so a failed pack can
// never trigger a prune. `JobsPage` folds workflows into the same card list
// as jobs, so the UI start control is still `job-start-<id>` and
// `clickStartInUi` above works unchanged.
// ---------------------------------------------------------------------------

export interface CreateBackupWorkflowOptions {
  name: string;
  sources: string[];
  destDir: string;
  /** 'unpacked' maps to packed:false; the others to packed:true. */
  format: '7z' | 'zip' | 'tar.gz' | 'unpacked';
  nameTemplate: string;
  keepCount: number;
  /** Defaults to a manual trigger (started by a click on Start). */
  triggers?: Array<Record<string, unknown>>;
}

/**
 * POST a Sicherung workflow through the renderer's own fetch.
 *
 * The source step config carries ONLY `path`. `SourceConfigSchema` is
 * `.strict()`, so a stray `type: 'local'` is not stripped — the whole POST
 * comes back 400. That is exactly the defect this suite found in
 * `simple-job-mapping.ts`; keeping the shapes identical here means the e2e
 * exercises the same payload the builder now sends.
 */
export async function createBackupWorkflowViaApi(
  page: Page,
  opts: CreateBackupWorkflowOptions,
): Promise<string> {
  const steps: Array<Record<string, unknown>> = opts.sources.map((p, i) => ({
    id: `source-${i + 1}`,
    type: 'source',
    config: { path: p },
    retryCount: 0,
    retryDelayMs: 5000,
  }));
  steps.push({
    id: 'backup-1',
    type: 'backup',
    config: {
      destDir: opts.destDir,
      nameTemplate: opts.nameTemplate,
      packed: opts.format !== 'unpacked',
      format: opts.format === 'unpacked' ? '7z' : opts.format,
    },
    // 0, not the builder's 3: several tests inject a deliberate failure and
    // then assert on the destination. Retries would only repeat the same
    // failure while the test waits out three 5 s delays.
    retryCount: 0,
    retryDelayMs: 0,
  });
  steps.push({
    id: 'retention-1',
    type: 'retention',
    config: { destDir: opts.destDir, keepCount: opts.keepCount },
    retryCount: 0,
    retryDelayMs: 0,
  });

  const edges = [
    ...opts.sources.map((_p, i) => ({
      id: `e-s${i + 1}`,
      from: `source-${i + 1}`,
      to: 'backup-1',
      condition: 'always',
    })),
    { id: 'e-backup', from: 'backup-1', to: 'retention-1', condition: 'on-success' },
  ];

  return createWorkflowViaApi(page, {
    name: opts.name,
    roots: [...opts.sources, opts.destDir],
    steps,
    edges,
    triggers: opts.triggers ?? [{ type: 'manual' }],
  });
}

export interface CreateWorkflowOptions {
  name: string;
  /** Folders to grant (allowlist) before the POST — every source and target. */
  roots: string[];
  steps: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
  triggers?: Array<Record<string, unknown>>;
}

/**
 * POST an arbitrary workflow (the advanced pipeline editor's save path) and
 * return its id. The payload goes through the service's real
 * `WorkflowStepSchema`, so a config key it refuses fails HERE, loudly.
 */
export async function createWorkflowViaApi(
  page: Page,
  opts: CreateWorkflowOptions,
): Promise<string> {
  await setAllowedRootsViaApi(page, opts.roots);
  const id = await page.evaluate(
    async (payload) => {
      const token = await window.syncvault.service.getAuthToken();
      // `127.0.0.1`, never localhost (H-1) — the renderer CSP connect-src lists
      // only http://127.0.0.1:7432.
      const res = await fetch('http://127.0.0.1:7432/api/workflows', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        // Never swallow this. A 400 here reads as "the run produced nothing"
        // three assertions later, which is the slowest possible way to find
        // out the payload was rejected.
        const text = await res.text();
        throw new Error(`POST /api/workflows failed: ${res.status} ${text}`);
      }
      const json = (await res.json()) as { data: { id: string } };
      return json.data.id;
    },
    {
      name: opts.name,
      description: '',
      steps: opts.steps,
      edges: opts.edges,
      triggers: opts.triggers ?? [{ type: 'manual' }],
      enabled: true,
    },
  );
  expect(id, 'workflow id returned from POST /api/workflows').toBeTruthy();
  return id;
}

/**
 * A finished Sicherung run, as its row in `GET /api/runs` records it.
 *
 * Since 0.10.4 a workflow run has a `runs` row (its `jobId` is the workflow
 * id), so "has this run finished, and how?" is answered by the same history
 * the user reads — for a FAILED run too, which the artifact ledger can say
 * nothing about. The WebSocket recorder below remains for the live-only
 * `step:log` lines.
 */
export interface FinishedBackupRun {
  runId: string;
  workflowId: string;
  status: string;
  /** Only `success` — a Warning is not a clean run (CORE-19). */
  success: boolean;
  errorMessage: string | null;
  filesScanned: number;
  filesCopied: number;
  bytesTotal: number;
}

export interface RecordedStepLog {
  runId: string;
  stepId: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

/** Shape the recorder parks on `window`. Test-only, hence not in preload.d.ts. */
interface RecorderWindow {
  __svStepLogs?: RecordedStepLog[];
  __svRecorderOpen?: boolean;
}

/**
 * Open a SECOND WebSocket from the renderer and record every `step:log` the
 * service broadcasts. The run log rows say what happened; this says it the
 * way the live log streamed it — which is what "retention never spoke" needs.
 *
 * A second socket rather than a hook into the app's own: the renderer's
 * `useWebSocket` connects during mount, long before a test gets the page, so
 * there is no un-raced moment at which to patch it. The service broadcasts to
 * every connected client, so a passive extra listener changes nothing about
 * what the app itself sees.
 *
 * `ws://127.0.0.1:7432` — the renderer CSP `connect-src` lists that exact
 * origin and NOT `localhost` (H-1).
 */
export async function startRunRecorder(page: Page): Promise<void> {
  await page.evaluate(async () => {
    // Test-only bag of state on `window`; the cast is what lets a spec read
    // it back without polluting the app's real preload typings.
    const w = window as unknown as RecorderWindow;
    if (w.__svRecorderOpen === true) return;
    w.__svStepLogs = [];

    const token = await window.syncvault.service.getAuthToken();
    const url = token
      ? `ws://127.0.0.1:7432/ws?token=${encodeURIComponent(token)}`
      : 'ws://127.0.0.1:7432/ws';
    const ws = new WebSocket(url);

    ws.addEventListener('message', (ev: MessageEvent<unknown>) => {
      if (typeof ev.data !== 'string') return;
      let msg: { type?: string; payload?: Record<string, unknown> };
      try {
        msg = JSON.parse(ev.data) as { type?: string; payload?: Record<string, unknown> };
      } catch {
        return;
      }
      const payload = msg.payload;
      if (payload === undefined || msg.type !== 'step:log') return;
      const level = payload['level'];
      w.__svStepLogs?.push({
        runId: String(payload['runId'] ?? ''),
        stepId: String(payload['stepId'] ?? ''),
        level: level === 'warn' || level === 'error' ? level : 'info',
        message: String(payload['message'] ?? ''),
      });
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => {
        w.__svRecorderOpen = true;
        resolve();
      });
      ws.addEventListener('error', () => reject(new Error('recorder WebSocket failed to open')));
    });
  });
}

/** Every step log the recorder has seen for `runId`. */
export async function recordedStepLogs(page: Page, runId: string): Promise<RecordedStepLog[]> {
  return page.evaluate((id) => {
    const w = window as unknown as RecorderWindow;
    return (w.__svStepLogs ?? []).filter((l) => l.runId === id);
  }, runId);
}

/**
 * Click the real UI Start control and wait until THIS run's row in
 * `GET /api/runs` is terminal.
 *
 * Waiting matters beyond convenience: two concurrent runs of one Sicherung
 * race for the same artifact name. The service refuses the second (recorded
 * as a `skipped` row), and every multi-run test depends on this serialising
 * them.
 */
export async function runBackupWorkflowInUi(
  page: Page,
  workflowId: string,
  timeoutMs = 60_000,
): Promise<FinishedBackupRun> {
  const executedBefore = (await listRunsForJobViaApi(page, workflowId)).filter(
    (r) => r.status !== 'skipped',
  ).length;
  await clickStartInUi(page, workflowId);
  const rows = await waitForTerminalRuns(page, workflowId, {
    minRuns: executedBefore + 1,
    timeoutMs,
  });
  // Newest first (the service's order), skipped rows left out.
  const latest = rows.find((r) => r.status !== 'skipped');
  if (latest === undefined) {
    throw new Error(`workflow ${workflowId} has no executed run after the Start click`);
  }
  expect(latest.kind, 'a Sicherung run is recorded as a workflow run').toBe('workflow');
  return {
    runId: latest.id,
    workflowId,
    status: latest.status,
    success: latest.status === 'success',
    errorMessage: latest.errorMessage,
    filesScanned: latest.filesScanned,
    filesCopied: latest.filesCopied,
    bytesTotal: latest.bytesTotal,
  };
}

export interface BackupHistoryEntry {
  id: string;
  path: string;
  kind: 'archive' | 'directory';
  /** 0.10.4 §C: SHA-256 of the archive as read back from the destination; null for older rows. */
  sha256: string | null;
  size: number;
  createdAt: number;
  exists: boolean;
  /** #98: an archive whose size differs from the ledger. */
  sizeMismatch?: boolean;
}

/** `GET /api/workflows/:id/backups` — the ledger-backed backup history. */
export async function getBackupHistoryViaApi(
  page: Page,
  workflowId: string,
): Promise<BackupHistoryEntry[]> {
  return page.evaluate(async (id) => {
    const token = await window.syncvault.service.getAuthToken();
    const res = await fetch(`http://127.0.0.1:7432/api/workflows/${id}/backups`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`GET /api/workflows/${id}/backups failed: ${res.status} ${text}`);
    }
    const json = (await res.json()) as { data: BackupHistoryEntry[] };
    return json.data;
  }, workflowId);
}

/**
 * List an archive's entry names via the same binary the app uses.
 *
 * Entry names are normalised to `/` so a test asserting `a/sub/one.txt`
 * reads the same on both platforms.
 */
export function listArchiveEntries(archivePath: string): string[] {
  const binary = process.env['SYNCVAULT_SEVENZIP_PATH'] ?? '7z';
  const out = execFileSync(binary, ['l', '-ba', '-slt', archivePath], { encoding: 'utf8' });
  return out
    .split(/\r?\n/)
    .filter((line) => line.startsWith('Path = '))
    .map((line) => line.slice('Path = '.length).split('\\').join('/'));
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type _UnusedArgs = PlaywrightTestArgs;
