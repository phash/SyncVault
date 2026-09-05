#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — CLI
// ---------------------------------------------------------------------------

import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import path from 'node:path';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { findSevenZipInDir } from '@syncvault/core';
import { getDbPath } from '../paths.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const API_BASE = 'http://localhost:7432';

const EXIT_SUCCESS = 0;
const EXIT_ERROR = 1;
const EXIT_UNREACHABLE = 2;

// ---------------------------------------------------------------------------
// API helper
// ---------------------------------------------------------------------------

interface ApiResponse<T = unknown> {
  data?: T;
  error?: string;
  pagination?: { limit: number; offset: number };
}

// ---------------------------------------------------------------------------
// Auth token resolution (FUNC-S-01)
// ---------------------------------------------------------------------------
// The embedded/standalone service requires a bearer token on every /api/*
// route (auth is mandatory). Before this, the CLI sent no Authorization header,
// so every command except `/health` returned 401 against a real service. We
// resolve the same token the service uses, in priority order:
//   1. SYNCVAULT_TOKEN env var (explicit override for scripts/CI).
//   2. The dev sidecar file written by start.ts in development.
//   3. The `auth_token` row in the persistent settings DB (Windows Service).
// Resolution from disk is memoised; the env var is always re-checked first so
// it can override without a process restart.

let diskTokenMemo: { value: string | undefined } | undefined;

async function resolveTokenFromDisk(): Promise<string | undefined> {
  // Dev sidecar (start.ts writes the token here in development).
  try {
    const devTokenPath = path.join(
      os.homedir(),
      'AppData',
      'Roaming',
      '@syncvault',
      'app',
      'dev-auth-token',
    );
    const t = (await readFile(devTokenPath, 'utf-8')).trim();
    if (t) return t;
  } catch {
    // not in dev / sidecar absent
  }

  // Persistent settings DB (Windows Service / POSIX daemon). Open read-only so
  // we never take a write lock or run migrations against the live service DB.
  try {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(getDbPath(), { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'auth_token'").get() as
        | { value: string }
        | undefined;
      return row?.value;
    } finally {
      db.close();
    }
  } catch {
    // DB absent (service never run) or unreadable — fall through.
  }

  return undefined;
}

async function getAuthToken(): Promise<string | undefined> {
  const envToken = process.env['SYNCVAULT_TOKEN'];
  if (envToken) return envToken;
  if (!diskTokenMemo) {
    diskTokenMemo = { value: await resolveTokenFromDisk() };
  }
  return diskTokenMemo.value;
}

async function apiFetch<T = unknown>(path: string, options?: RequestInit): Promise<ApiResponse<T>> {
  const url = `${API_BASE}${path}`;
  const token = await getAuthToken();

  try {
    const res = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options?.headers,
      },
    });

    if (res.status === 204) {
      return { data: undefined as T };
    }

    const json = (await res.json()) as ApiResponse<T>;

    if (!res.ok) {
      return { error: json.error ?? `HTTP ${res.status}` };
    }

    return json;
  } catch (err: unknown) {
    if (isConnectionError(err)) {
      console.error(chalk.red('Error: SyncVault service is not reachable at ' + API_BASE));
      process.exit(EXIT_UNREACHABLE);
    }
    const message = err instanceof Error ? err.message : String(err);
    return { error: message };
  }
}

function isConnectionError(err: unknown): boolean {
  if (err instanceof TypeError && err.message.includes('fetch failed')) return true;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (
      msg.includes('econnrefused') ||
      msg.includes('econnreset') ||
      msg.includes('fetch failed')
    ) {
      return true;
    }
    // Check for cause
    const cause = (err as Error & { cause?: Error }).cause;
    if (cause instanceof Error) {
      const causeMsg = cause.message.toLowerCase();
      if (causeMsg.includes('econnrefused') || causeMsg.includes('econnreset')) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Job interfaces (for API responses)
// ---------------------------------------------------------------------------

interface JobData {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  source: { type: string; path?: string; host?: string };
  destination: { type: string; path?: string; host?: string };
  createdAt: number;
}

interface RunData {
  id: string;
  jobId: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  filesScanned?: number;
  filesCopied?: number;
  filesDeleted?: number;
  filesSkipped?: number;
  error?: string;
}

interface LogEntryData {
  id: string;
  runId: string;
  level: string;
  message: string;
  filePath?: string | null;
  timestamp: number;
}

interface HealthData {
  status: string;
  version: string;
  uptime: number;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function listJobs(): Promise<void> {
  const res = await apiFetch<JobData[]>('/api/jobs');
  if (res.error) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }

  const jobs = res.data ?? [];
  if (jobs.length === 0) {
    console.log(chalk.yellow('No jobs configured.'));
    return;
  }

  const table = new Table({
    head: ['ID', 'Name', 'Type', 'Enabled', 'Source', 'Destination'].map((h) => chalk.cyan(h)),
    colWidths: [10, 24, 10, 9, 24, 24],
    wordWrap: true,
  });

  for (const job of jobs) {
    const srcLabel =
      job.source.type === 'local' ? (job.source.path ?? '') : (job.source.host ?? job.source.type);
    const dstLabel =
      job.destination.type === 'local'
        ? (job.destination.path ?? '')
        : (job.destination.host ?? job.destination.type);

    table.push([
      job.id.slice(0, 8),
      job.name,
      job.type,
      job.enabled ? chalk.green('yes') : chalk.red('no'),
      srcLabel,
      dstLabel,
    ]);
  }

  console.log(table.toString());
}

async function runJob(jobId: string): Promise<void> {
  const res = await apiFetch<{ runId: string }>(`/api/jobs/${jobId}/run`, {
    method: 'POST',
  });

  if (res.error) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }

  console.log(chalk.green(`Job triggered. Run ID: ${res.data?.runId ?? 'unknown'}`));
}

async function showStatus(): Promise<void> {
  const res = await apiFetch<HealthData>('/health');
  if (res.error) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }

  const health = res.data;
  if (!health) {
    console.error(chalk.red('No status data received.'));
    process.exit(EXIT_ERROR);
  }

  const uptimeSeconds = Math.floor(health.uptime);
  const hours = Math.floor(uptimeSeconds / 3600);
  const minutes = Math.floor((uptimeSeconds % 3600) / 60);
  const seconds = uptimeSeconds % 60;

  const table = new Table();
  table.push(
    { [chalk.cyan('Status')]: chalk.green(health.status) },
    { [chalk.cyan('Version')]: health.version },
    { [chalk.cyan('Uptime')]: `${hours}h ${minutes}m ${seconds}s` },
  );

  console.log(table.toString());
}

async function showLogs(opts: { job?: string; limit?: string }): Promise<void> {
  const limit = opts.limit ? parseInt(opts.limit, 10) : 20;

  if (opts.job) {
    // Get runs for the specific job, then logs for the latest run
    const runsRes = await apiFetch<RunData[]>(`/api/jobs/${opts.job}/runs?limit=1`);
    if (runsRes.error) {
      console.error(chalk.red(`Error: ${runsRes.error}`));
      process.exit(EXIT_ERROR);
    }

    const runs = runsRes.data ?? [];
    if (runs.length === 0) {
      console.log(chalk.yellow('No runs found for this job.'));
      return;
    }

    const latestRun = runs[0];
    if (!latestRun) {
      console.log(chalk.yellow('No runs found for this job.'));
      return;
    }

    const runDetailRes = await apiFetch<RunData & { logs: LogEntryData[] }>(
      `/api/runs/${latestRun.id}`,
    );
    if (runDetailRes.error) {
      console.error(chalk.red(`Error: ${runDetailRes.error}`));
      process.exit(EXIT_ERROR);
    }

    const logs = (runDetailRes.data?.logs ?? []).slice(0, limit);
    printLogs(logs);
  } else {
    // Get recent runs and their logs
    const runsRes = await apiFetch<RunData[]>(`/api/runs?limit=5`);
    if (runsRes.error) {
      console.error(chalk.red(`Error: ${runsRes.error}`));
      process.exit(EXIT_ERROR);
    }

    const runs = runsRes.data ?? [];
    if (runs.length === 0) {
      console.log(chalk.yellow('No runs found.'));
      return;
    }

    const allLogs: LogEntryData[] = [];
    for (const run of runs) {
      const runDetailRes = await apiFetch<RunData & { logs: LogEntryData[] }>(
        `/api/runs/${run.id}`,
      );
      if (runDetailRes.data?.logs) {
        allLogs.push(...runDetailRes.data.logs);
      }
    }

    // Sort by timestamp descending and take limit
    allLogs.sort((a, b) => b.timestamp - a.timestamp);
    printLogs(allLogs.slice(0, limit));
  }
}

function printLogs(logs: LogEntryData[]): void {
  if (logs.length === 0) {
    console.log(chalk.yellow('No log entries found.'));
    return;
  }

  const table = new Table({
    head: ['Time', 'Level', 'Message', 'File'].map((h) => chalk.cyan(h)),
    colWidths: [22, 8, 50, 30],
    wordWrap: true,
  });

  for (const log of logs) {
    const time = new Date(log.timestamp).toISOString().replace('T', ' ').slice(0, 19);
    const level = colorLevel(log.level);
    table.push([time, level, log.message, log.filePath ?? '']);
  }

  console.log(table.toString());
}

function colorLevel(level: string): string {
  switch (level.toLowerCase()) {
    case 'error':
      return chalk.red(level);
    case 'warn':
      return chalk.yellow(level);
    case 'info':
      return chalk.blue(level);
    case 'debug':
      return chalk.gray(level);
    default:
      return level;
  }
}

// v0.2.3: Windows Service install + uninstall. `node-windows` is an
// optional dependency — we require it lazily + with a friendly error
// message when not on Windows or when the user hasn't installed it.
// The actual type definitions live in `../types/node-windows.d.ts`.
async function loadNodeWindows(): Promise<typeof import('node-windows') | null> {
  if (process.platform !== 'win32') return null;
  try {
    const mod = await import('node-windows');
    return mod;
  } catch {
    return null;
  }
}

/**
 * Convert a module's `file://` URL to the filesystem directory it lives in.
 *
 * This is the ONE place in the CLI that turns a `file://` URL into a
 * filesystem path — exported (rather than inlined in
 * `resolveServiceMainPath`) so the regression test can call the exact
 * conversion production uses with a synthetic Windows-shaped URL, since
 * this host's real `import.meta.url` never has a space in it to catch a
 * regression with.
 *
 * `fileURLToPath` — NOT raw `URL.pathname` — is REQUIRED here. On Windows,
 * `new URL(...).pathname` keeps the leading slash and leaves spaces
 * percent-encoded (`/C:/Program%20Files/...`), which is a URL path, not a
 * filesystem path. `node-windows`'s `winsw.js` then sees a string that
 * doesn't look like an absolute Windows path, treats it as relative, and
 * prepends the process's own drive — producing the doubled
 * `C:\C:\Program Files\...` that broke `syncvault service install` for
 * every default-location Windows install (`C:\Program Files\SyncVault`
 * contains a space) since v0.2.3 (`92a869c`). `fileURLToPath` strips the
 * leading slash and decodes the percent-escapes correctly.
 *
 * `options.windows` is forwarded straight to `fileURLToPath` (and picks
 * `path.win32` vs `path` for the `dirname` call) so a test can force
 * Windows semantics deterministically on any host — `fileURLToPath`'s
 * default (no `options`) follows the ACTUAL current OS, which is correct
 * for production (this path only ever runs on a real Windows Service
 * host) but means a Linux CI host can't otherwise exercise the Windows
 * branch at all.
 */
export function moduleUrlToDir(moduleUrl: string, options?: { windows?: boolean }): string {
  const modulePath = fileURLToPath(moduleUrl, options);
  return (options?.windows ? path.win32 : path).dirname(modulePath);
}

/**
 * Resolve the absolute path to the standalone service entry point.
 *
 * After `npm run build` this lives at
 * `<repo>/packages/service/dist/service-main.js`. For a packaged install
 * the electron-builder output contains the same file under the unpacked
 * resources, resolved via `SYNCVAULT_SERVICE_MAIN` env var when set.
 */
function resolveServiceMainPath(): string {
  const override = process.env['SYNCVAULT_SERVICE_MAIN'];
  if (override) return override;
  // cli.ts is at packages/service/src/cli/cli.ts → after build it's at
  // packages/service/dist/cli/cli.js. service-main.js is a sibling
  // directory away.
  const cliDir = moduleUrlToDir(import.meta.url);
  return path.join(cliDir, '..', 'service-main.js');
}

/**
 * How far up from the service entry point to look for the resources directory.
 *
 * In a packaged install `service-main.js` sits under
 * `<install>/resources/app.asar.unpacked/node_modules/@syncvault/service/dist/`
 * — six levels below `<install>/resources`. Twelve is generous headroom and
 * still terminates on any layout.
 */
const RESOURCES_SEARCH_DEPTH = 12;

/**
 * The directory holding the bundled 7-Zip binary, or null when there is none.
 *
 * S5, and it is why every 7z Sicherung failed in Windows Service mode.
 * `svc.install()` registers the service to run under the SYSTEM `node.exe`,
 * where `process.resourcesPath` is undefined (that is an Electron global) and
 * `dirname(process.execPath)/resources` does not exist. M1 correctly removed
 * the `PATH` fallback on Windows — a `PATH` scan running as LocalSystem is a
 * code-execution primitive — so `findSevenZip()` returned null and the
 * DEFAULT archive format could not work until an operator set an environment
 * variable nobody had told them about. Failing closed is right; shipping a
 * mode whose default never works is not.
 *
 * The answer is to name the directory at install time, when the CLI is still
 * running inside the installed app and can see it. Candidates are probed with
 * `findSevenZipInDir` — the same binary names the service will look for — so
 * only a directory that genuinely holds the binary is ever handed over.
 */
export function resolveBundledResourcesDir(
  scriptPath: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const candidates: string[] = [];
  const explicit = env['SYNCVAULT_RESOURCES_DIR'];
  if (explicit) candidates.push(path.resolve(explicit));
  // Set by Electron only — present when the CLI runs inside the packaged app.
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resources) candidates.push(resources);
  if (process.execPath) candidates.push(path.join(path.dirname(process.execPath), 'resources'));
  // Walk up from the entry point the service will run: in a packaged install
  // one of its ancestors IS the resources directory.
  let dir = path.dirname(path.resolve(scriptPath));
  for (let i = 0; i < RESOURCES_SEARCH_DEPTH; i++) {
    candidates.push(dir);
    candidates.push(path.join(dir, 'resources'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (findSevenZipInDir(candidate)) return candidate;
  }
  return null;
}

/**
 * The `node-windows` service definition, built where a test can read it.
 *
 * `env` entries become `<env name= value=/>` in the winsw XML that wraps the
 * service; winsw applies them to the wrapper process, and node-windows's
 * wrapper forks the script with `{ env: process.env }`
 * (`node-windows/lib/wrapper.js`), so they really do reach `service-main.js`
 * — verified against the installed package rather than assumed.
 */
export function windowsServiceOptions(
  scriptPath: string,
  env: NodeJS.ProcessEnv = process.env,
): import('node-windows').ServiceOptions {
  const resourcesDir = resolveBundledResourcesDir(scriptPath, env);
  return {
    name: 'SyncVault',
    description:
      'SyncVault backup & synchronisation service. Runs sync jobs in the background, even without a logged-in user.',
    script: scriptPath,
    nodeOptions: ['--max-old-space-size=4096'],
    stopparentfirst: true,
    // Only when there is something to point at. An entry naming a directory
    // that holds no binary would be worse than none: `findBundledSevenZip`
    // would stop at it and the startup warning would say the opposite of the
    // truth.
    ...(resourcesDir === null
      ? {}
      : { env: [{ name: 'SYNCVAULT_RESOURCES_DIR', value: resourcesDir }] }),
  };
}

async function installWindowsService(): Promise<void> {
  const nw = await loadNodeWindows();
  if (!nw) {
    if (process.platform !== 'win32') {
      console.error(
        chalk.red(
          `Service install is only supported on Windows. On Linux, use the .deb/AppImage and configure systemd separately.`,
        ),
      );
    } else {
      console.error(
        chalk.red(
          `node-windows is not installed. Run 'npm install node-windows' inside the package root and retry.`,
        ),
      );
    }
    process.exit(EXIT_ERROR);
  }

  const scriptPath = resolveServiceMainPath();
  console.log(chalk.yellow(`Installing SyncVault Windows Service...`));
  console.log(chalk.gray(`  Script: ${scriptPath}`));

  const options = windowsServiceOptions(scriptPath);
  const resourcesEntry = options.env?.find((e) => e.name === 'SYNCVAULT_RESOURCES_DIR');
  if (resourcesEntry) {
    console.log(chalk.gray(`  7-Zip resources: ${resourcesEntry.value}`));
  } else {
    // Keep M1's fail-closed behaviour, but say so HERE rather than letting an
    // operator discover it at 03:00 from a red nightly run.
    console.log(
      chalk.yellow(
        '  No bundled 7-Zip found next to this installation. 7z backups will fail in service ' +
          'mode until SYNCVAULT_RESOURCES_DIR (or SYNCVAULT_SEVENZIP_PATH) is set as a machine ' +
          'environment variable.',
      ),
    );
  }
  const svc = new nw.Service(options);

  await new Promise<void>((resolve, reject) => {
    svc.on('install', () => {
      console.log(chalk.green('Service installed.'));
      svc.start();
      resolve();
    });
    svc.on('alreadyinstalled', () => {
      console.log(chalk.yellow('Service was already installed — starting it.'));
      svc.start();
      resolve();
    });
    svc.on('error', (err) => {
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    svc.install();
  }).catch((err: Error) => {
    console.error(chalk.red(`Install failed: ${err.message}`));
    console.error(chalk.gray('  Tip: run this command from an Administrator PowerShell.'));
    process.exit(EXIT_ERROR);
  });
}

async function uninstallWindowsService(): Promise<void> {
  const nw = await loadNodeWindows();
  if (!nw) {
    console.error(
      chalk.red(`Service uninstall is only supported on Windows with node-windows installed.`),
    );
    process.exit(EXIT_ERROR);
  }

  const scriptPath = resolveServiceMainPath();
  console.log(chalk.yellow('Uninstalling SyncVault Windows Service...'));

  const svc = new nw.Service({
    name: 'SyncVault',
    description: 'SyncVault',
    script: scriptPath,
  });

  await new Promise<void>((resolve, reject) => {
    svc.on('uninstall', () => {
      console.log(chalk.green('Service uninstalled.'));
      resolve();
    });
    svc.on('error', (err) => {
      reject(err instanceof Error ? err : new Error(String(err)));
    });
    svc.uninstall();
  }).catch((err: Error) => {
    console.error(chalk.red(`Uninstall failed: ${err.message}`));
    console.error(chalk.gray('  Tip: run this command from an Administrator PowerShell.'));
    process.exit(EXIT_ERROR);
  });
}

async function manageService(action: string): Promise<void> {
  switch (action) {
    case 'install': {
      await installWindowsService();
      break;
    }
    case 'uninstall': {
      await uninstallWindowsService();
      break;
    }
    case 'status': {
      try {
        const res = await apiFetch<HealthData>('/health');
        if (res.data) {
          console.log(chalk.green('Service is running.'));
        } else {
          console.log(chalk.red('Service is not responding.'));
          process.exit(EXIT_ERROR);
        }
      } catch {
        console.log(chalk.red('Service is not reachable.'));
        process.exit(EXIT_UNREACHABLE);
      }
      break;
    }
    case 'start': {
      console.log(chalk.yellow('Starting Windows service...'));
      try {
        const { execFileSync } = await import('node:child_process');
        execFileSync('net', ['start', 'SyncVault'], { stdio: 'inherit' });
        console.log(chalk.green('Service started.'));
      } catch {
        console.error(chalk.red('Failed to start service. Run as Administrator.'));
        process.exit(EXIT_ERROR);
      }
      break;
    }
    case 'stop': {
      console.log(chalk.yellow('Stopping Windows service...'));
      try {
        const { execFileSync } = await import('node:child_process');
        execFileSync('net', ['stop', 'SyncVault'], { stdio: 'inherit' });
        console.log(chalk.green('Service stopped.'));
      } catch {
        console.error(chalk.red('Failed to stop service. Run as Administrator.'));
        process.exit(EXIT_ERROR);
      }
      break;
    }
    default:
      console.error(
        chalk.red(`Unknown service action: ${action}. Use install|uninstall|start|stop|status`),
      );
      process.exit(EXIT_ERROR);
  }
}

async function exportJobs(opts: { output?: string }): Promise<void> {
  const res = await apiFetch<JobData[]>('/api/jobs');
  if (res.error) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }

  const jobs = res.data ?? [];
  const json = JSON.stringify(jobs, null, 2);

  if (opts.output) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(opts.output, json, 'utf-8');
    console.log(chalk.green(`Exported ${jobs.length} job(s) to ${opts.output}`));
  } else {
    console.log(json);
  }
}

async function importJobs(file: string): Promise<void> {
  const { readFileSync } = await import('node:fs');

  let rawData: string;
  try {
    rawData = readFileSync(file, 'utf-8');
  } catch {
    console.error(chalk.red(`Error: Could not read file "${file}"`));
    process.exit(EXIT_ERROR);
  }

  let jobs: unknown[];
  try {
    const parsed: unknown = JSON.parse(rawData);
    if (!Array.isArray(parsed)) {
      console.error(chalk.red('Error: File must contain a JSON array of jobs.'));
      process.exit(EXIT_ERROR);
    }
    jobs = parsed;
  } catch {
    console.error(chalk.red('Error: File contains invalid JSON.'));
    process.exit(EXIT_ERROR);
  }

  let imported = 0;
  let failed = 0;

  for (const job of jobs) {
    const res = await apiFetch('/api/jobs', {
      method: 'POST',
      body: JSON.stringify(job),
    });

    if (res.error) {
      failed++;
      console.error(chalk.red(`  Failed to import job: ${res.error}`));
    } else {
      imported++;
    }
  }

  console.log(
    chalk.green(`Imported ${imported} job(s).`) +
      (failed > 0 ? chalk.red(` ${failed} failed.`) : ''),
  );

  if (failed > 0) {
    process.exit(EXIT_ERROR);
  }
}

async function createBackup(opts: { out?: string }): Promise<void> {
  const res = await apiFetch<{ backupDir: string; sizeBytes: number }>('/api/backup', {
    method: 'POST',
    body: JSON.stringify({ reason: 'cli', ...(opts.out ? { destDir: opts.out } : {}) }),
  });
  if (res.error) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }
  console.log(chalk.green(`Backup created: ${res.data?.backupDir}`));
}

async function restoreBackup(source: string): Promise<void> {
  // Restore is an OFFLINE operation: the service/app must not hold the DB.
  const health = await fetch('http://localhost:7432/health').then(
    () => true,
    () => false,
  );
  if (health) {
    console.error(
      chalk.red(
        'Refusing to restore while the SyncVault service is running.\n' +
          'Stop it first:  syncvault service stop',
      ),
    );
    process.exit(EXIT_ERROR);
  }
  const { ConfigBackupService, createConsoleLogger } = await import('@syncvault/core');
  const dbPath = getDbPath();
  try {
    const res = await ConfigBackupService.restoreBackup({
      source,
      dbPath,
      logger: createConsoleLogger('cli-restore'),
    });
    console.log(chalk.green(`Restored ${dbPath} from ${res.restoredFrom}`));
    if (res.preRestoreBackup) {
      console.log(chalk.gray(`Previous DB saved at ${res.preRestoreBackup}`));
    }
  } catch (err) {
    console.error(chalk.red(`Restore failed: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(EXIT_ERROR);
  }
}

// ---------------------------------------------------------------------------
// Completion
// ---------------------------------------------------------------------------

const SHELL_COMMANDS = [
  'list',
  'run',
  'status',
  'logs',
  'service',
  'export',
  'import',
  'backup',
  'restore',
  'completion',
] as const;

function generateCompletion(shell: string): void {
  const commands = SHELL_COMMANDS.join(' ');

  switch (shell) {
    case 'bash':
      console.log(
        [
          '# SyncVault bash completion',
          '_syncvault() {',
          '  local cur prev words cword',
          '  _init_completion 2>/dev/null || {',
          '    words=("${COMP_WORDS[@]}")',
          '    cword=$COMP_CWORD',
          '    cur="${words[$cword]}"',
          '    prev="${words[$((cword-1))]}"',
          '  }',
          `  local commands="${commands}"`,
          '  case "$prev" in',
          '    service) COMPREPLY=($(compgen -W "install uninstall start stop status" -- "$cur")) ; return ;;',
          '    completion) COMPREPLY=($(compgen -W "bash zsh powershell" -- "$cur")) ; return ;;',
          '  esac',
          '  COMPREPLY=($(compgen -W "$commands" -- "$cur"))',
          '}',
          'complete -F _syncvault syncvault',
        ].join('\n'),
      );
      break;

    case 'zsh':
      console.log(
        [
          '# SyncVault zsh completion',
          '_syncvault() {',
          '  local state',
          "  _arguments '1:command:->command'",
          '  case $state in',
          '    command)',
          '      local commands',
          '      commands=(',
          "        'list:List all configured jobs'",
          "        'run:Trigger a job run'",
          "        'status:Show service status'",
          "        'logs:Show recent logs'",
          "        'service:Manage Windows service'",
          "        'export:Export jobs as JSON'",
          "        'import:Import jobs from a JSON file'",
          "        'completion:Output shell completion script'",
          '      )',
          "      _describe 'commands' commands",
          '    ;;',
          '  esac',
          '}',
          'compdef _syncvault syncvault',
        ].join('\n'),
      );
      break;

    case 'powershell':
      console.log(
        [
          '# SyncVault PowerShell completion',
          "Register-ArgumentCompleter -Native -CommandName @('syncvault') -ScriptBlock {",
          '  param($wordToComplete, $commandAst, $cursorPosition)',
          `  $commands = @('${SHELL_COMMANDS.join("', '")}')`,
          '  $commands | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {',
          "    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)",
          '  }',
          '}',
        ].join('\n'),
      );
      break;

    default:
      console.error(
        chalk.red(`Unsupported shell: '${shell}'. Supported shells: bash, zsh, powershell`),
      );
      process.exit(EXIT_ERROR);
  }
}

// ---------------------------------------------------------------------------
// Program
// ---------------------------------------------------------------------------

export function createProgram(): Command {
  const program = new Command();

  program
    .name('syncvault')
    .description('SyncVault CLI — manage backup & sync jobs')
    .version('0.1.0');

  program
    .command('list')
    .description('List all configured jobs')
    .action(async () => {
      await listJobs();
    });

  program
    .command('run')
    .description('Trigger a job run')
    .argument('<jobId>', 'The job ID to run')
    .action(async (jobId: string) => {
      await runJob(jobId);
    });

  program
    .command('status')
    .description('Show service status')
    .action(async () => {
      await showStatus();
    });

  program
    .command('logs')
    .description('Show recent logs')
    .option('--job <id>', 'Filter logs by job ID')
    .option('--limit <n>', 'Maximum number of log entries', '20')
    .action(async (opts: { job?: string; limit?: string }) => {
      await showLogs(opts);
    });

  program
    .command('service')
    .description('Manage Windows service (install|uninstall|start|stop|status)')
    .argument('<action>', 'Action: install, uninstall, start, stop, or status')
    .action(async (action: string) => {
      await manageService(action);
    });

  program
    .command('export')
    .description('Export jobs as JSON')
    .option('--output <file>', 'Output file path (stdout if omitted)')
    .action(async (opts: { output?: string }) => {
      await exportJobs(opts);
    });

  program
    .command('import')
    .description('Import jobs from a JSON file')
    .argument('<file>', 'Path to JSON file containing jobs')
    .action(async (file: string) => {
      await importJobs(file);
    });

  program
    .command('backup')
    .description('Create a config backup (snapshot of the SyncVault DB)')
    .option('-o, --out <dir>', 'Destination directory (default: data-dir/backups)')
    .action(async (opts: { out?: string }) => {
      await createBackup(opts);
    });

  program
    .command('restore')
    .description('Restore the config DB from a backup folder or a syncvault.db file')
    .argument('<source>', 'Backup folder or syncvault.db path')
    .action(async (source: string) => {
      await restoreBackup(source);
    });

  program
    .command('completion')
    .description('Output shell completion script')
    .argument('<shell>', 'Shell type: bash, zsh, or powershell')
    .action((shell: string) => {
      generateCompletion(shell);
    });

  return program;
}

// ---------------------------------------------------------------------------
// Entry point (when run directly)
// ---------------------------------------------------------------------------

/* c8 ignore start */
const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('cli.js') || process.argv[1].endsWith('cli.ts'));

if (isMain) {
  const program = createProgram();
  program.parseAsync(process.argv).catch((err: unknown) => {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(EXIT_ERROR);
  });
}
/* c8 ignore stop */

// Re-export EXIT codes for testing
export { EXIT_SUCCESS, EXIT_ERROR, EXIT_UNREACHABLE };
