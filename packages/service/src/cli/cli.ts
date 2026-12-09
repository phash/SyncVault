#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — CLI
// ---------------------------------------------------------------------------

import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import path from 'node:path';
import {
  constants as fsConstantsImmediate,
  existsSync as existsSyncImmediate,
  lstatSync as lstatSyncImmediate,
  mkdirSync as mkdirSyncImmediate,
  readdirSync as readdirSyncImmediate,
  readFileSync as readFileSyncImmediate,
  realpathSync as realpathSyncImmediate,
  rmSync as rmSyncImmediate,
  unlinkSync as unlinkSyncImmediate,
  writeFileSync as writeFileSyncImmediate,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ConflictStrategy,
  ConflictStrategySchema,
  JobType,
  JobTypeSchema,
  NEW_JOB_DEFAULTS,
  TriggerSchema,
  TriggerType,
  findSevenZipInDir,
  isNetworkPath,
  isPathWithinRoot,
  linkLeadsOntoShareAsync,
  newJobDeleteOrphans,
  newJobFilters,
  resolveSafePath,
  triggersForWatchEvents,
} from '@syncvault/core';
import type { ConfigRestoreRefusal } from '@syncvault/core';
import { getAppDbPath, getDbPath, resolveDataDir } from '../paths.js';
import { SERVICE_VERSION } from '../version.js';
import { writePlannedStopMarker } from '../planned-stop.js';
import { system32Binary, windowsPowerShell } from '../windows-binaries.js';
import {
  ForeignOwnedAdminDirError,
  isUserSid,
  pairingDir,
  pairingFileAclArgs,
  pairingFilePath,
  prepareAdminOnlyDir,
  preparePairingDir,
  verifyServiceIdentity,
} from '../pairing.js';
import {
  ACL_TARGET_ENV,
  aclReportScript,
  createProtectedDirectoryScript,
  grantServiceAccessArgs,
  grantsModify,
  parseSubfolderReport,
  protectedDirectoryAclScript,
  protectedSubfolderScript,
  readAclReportRetrying,
  revokeServiceAccessArgs,
  SecurityUnreadableError,
  SERVICE_ACCOUNT,
  serviceSid,
  type AclReport,
  type SubfolderReport,
} from '../windows-acl.js';
import {
  assessSubfolders,
  classifyFolders,
  classifyServiceAccount,
  collectConfiguredFolders,
  ensureWinswLogDir,
  planAccountSwitch,
  planDemandStart,
  planReconfigure,
  winswLogDir,
  pointWinswLogs,
  vetFolderForGrant,
  findDataDirAncestorRefusal,
  type DataDirAncestorRefusal,
  type DataDirVetOptions,
  VIRTUAL_TREE_RESET_MARKER,
  type FolderReadiness,
  type GrantRefusal,
  type RegisteredShareInfo,
  type GrantVetDeps,
  type PlannedCommand,
  type ServiceAccountKind,
} from '../service-account.js';
import {
  writtenByJobs,
  folderRights,
  rightFor,
  rightReason,
  type FolderRight,
  type FolderRights,
} from '../folder-rights.js';
import {
  UNINSTALL_BACKUP_ENV,
  runUninstallBackup,
  scrubbedUninstallSnapshot,
  serviceDataDirFromWinswXml,
  uninstallBackupSources,
} from '../uninstall-backup.js';
import { registerEventSource } from '../services/event-log.js';
import { hasUnsafeChars, shown } from './safe-text.js';
import {
  DesktopDbError,
  desktopConfigFolders,
  leftBehindLines,
  readDesktopConfig,
  type DesktopConfig,
} from './desktop-migration.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const API_BASE = 'http://127.0.0.1:7432'; // H-1: the bind address, never localhost (::1 first)

const EXIT_SUCCESS = 0;
const EXIT_ERROR = 1;
const EXIT_UNREACHABLE = 2;
/**
 * Review B3: `service install` — the service is installed and RUNNING, but
 * not everything was set up (desktop jobs not or not fully taken over, a
 * migrated folder the service may not use yet, a folder only its owner can
 * grant). The setup says so; it must not read as complete.
 */
export const EXIT_INSTALL_INCOMPLETE = 10;
/**
 * Review B3: `service install` — the service is registered but did NOT start
 * (or its start could not be confirmed). The setup must never call this
 * "runs as a service".
 */
export const EXIT_INSTALL_NOT_RUNNING = 11;

// ---------------------------------------------------------------------------
// API helper
// ---------------------------------------------------------------------------

interface ApiResponse<T = unknown> {
  data?: T;
  error?: string;
  /** The service's machine-readable error code, when it sent one. */
  code?: string;
  /** Zod's issues of a refused body (`Validation failed`). */
  details?: unknown[];
  pagination?: { limit: number; offset: number };
}

// ---------------------------------------------------------------------------
// Auth token resolution (FUNC-S-01)
// ---------------------------------------------------------------------------
// The embedded/standalone service requires a bearer token on every /api/*
// route (auth is mandatory). Before this, the CLI sent no Authorization header,
// so every command except `/health` returned 401 against a real service. We
// resolve the same token the service uses, in priority order:
//   1. SYNCVAULT_TOKEN env var (explicit override for scripts/CI, and for
//      a development server started with start.ts).
//   2. The `auth_token` row in the persistent settings DB (Windows Service).
// Resolution from disk is memoised; the env var is always re-checked first so
// it can override without a process restart.

let diskTokenMemo: { value: string | undefined } | undefined;

async function resolveTokenFromDisk(): Promise<string | undefined> {
  // Review 2026-11-12 #174: no dev sidecar file from the user's profile — any
  // program of that user could plant one, and an elevated CLI then failed the
  // identity check against the real service, or passed it against a listener
  // that holds the planted token. Development sets SYNCVAULT_TOKEN.

  // Persistent settings DB (Windows Service / POSIX daemon). Open read-only so
  // we never take a write lock or run migrations against the live service DB.
  try {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(getDbPath(), { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'auth_token'").get() as
        { value: string } | undefined;
      return row?.value;
    } finally {
      db.close();
    }
  } catch {
    // DB absent (service never run) or unreadable — fall through.
  }

  return undefined;
}

/**
 * What an unelevated `syncvault` prints instead of a bare 401. The token lives
 * in the service database, which standard users may not read.
 */
export const CLI_NEEDS_ELEVATION =
  'Not authorised: the SyncVault service token can only be read by administrators. Run ' +
  'this command from an elevated prompt ("Run as administrator"), or set SYNCVAULT_TOKEN.';

async function getAuthToken(): Promise<string | undefined> {
  const envToken = process.env['SYNCVAULT_TOKEN'];
  if (envToken) return envToken;
  if (!diskTokenMemo) {
    diskTokenMemo = { value: await resolveTokenFromDisk() };
  }
  return diskTokenMemo.value;
}

/**
 * SEC-10 (review 2026-10-03): before a token leaves this process, the
 * listener on 7432 must prove it holds that token. While the service is
 * stopped any local process can bind the port, and the CLI used to hand the
 * service's master token to whoever answered. Checked once per process.
 */
let identityChecked = false;

async function assertServiceIdentity(token: string): Promise<void> {
  if (identityChecked) return;
  const clientId = process.env['SYNCVAULT_CLIENT_ID'] ?? 'master';
  const verdict = await verifyServiceIdentity(API_BASE, clientId, token);
  if (verdict === 'verified') {
    identityChecked = true;
    return;
  }
  // Fail closed: a listener that could not be ASKED was not verified either,
  // and the token never goes out unverified.
  if (verdict === 'unreachable') {
    console.error(chalk.red('Error: SyncVault service is not reachable at ' + API_BASE));
    process.exit(EXIT_UNREACHABLE);
  }
  // Field feedback 2026-12: the usual listener that cannot prove it holds the
  // service token is the desktop app. Say so when its credential-free /health
  // says so — the token stays here either way.
  const who = await probeListener();
  console.error(
    chalk.red(
      who.listener === 'app'
        ? (await notTheServiceLines('app')).join('\n')
        : SERVICE_IDENTITY_FAILED,
    ),
  );
  process.exit(EXIT_ERROR);
}

/** Printed when the listener on 7432 cannot prove it is the SyncVault service. */
export const SERVICE_IDENTITY_FAILED =
  'Refusing to send the SyncVault token: the program answering on port 7432 could not prove ' +
  'it is the SyncVault service (it may be the desktop app with its own database, or another ' +
  'program using the port). Check "syncvault service status".';

// ---------------------------------------------------------------------------
// Who answers on 7432? (field feedback 2026-12)
// ---------------------------------------------------------------------------
// The desktop app runs its own server on the same port, with its own database
// and its own token. An elevated `syncvault list` against it used to say
// "run from an elevated prompt". Only the public /health is asked here — it is
// never sent a credential — and its answer only chooses a MESSAGE: no token is
// released on its word (that is `assertServiceIdentity`'s job).

/** What answers /health on 7432, or `nothing` when no one listens. */
export type Listener = 'service' | 'app' | 'other';

/** Classify a /health body. Anything that does not identify as SyncVault is `other`. */
export function classifyListener(body: unknown): Listener {
  if (!isRecord(body) || body['status'] !== 'ok') return 'other';
  if (body['mode'] === 'service') return 'service';
  if (body['mode'] === 'app') return 'app';
  return 'other';
}

interface ListenerProbe {
  listener: Listener | 'nothing';
  /** The /health body when it identified as SyncVault. */
  health: HealthData | null;
}

/** Ask the public /health who answers. Never sends a credential, never throws. */
async function probeListener(): Promise<ListenerProbe> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/health`, { signal: AbortSignal.timeout(5_000) });
  } catch (err: unknown) {
    // A timeout is someone listening who does not answer like SyncVault.
    return { listener: isConnectionError(err) ? 'nothing' : 'other', health: null };
  }
  const body: unknown = await res.json().catch(() => null);
  const listener = res.ok ? classifyListener(body) : 'other';
  return { listener, health: listener === 'other' ? null : healthOf(body) };
}

function healthOf(body: unknown): HealthData | null {
  if (!isRecord(body)) return null;
  const { status, version, uptime, mode, serviceAccount } = body;
  if (typeof status !== 'string') return null;
  return {
    status,
    version: typeof version === 'string' ? version : 'unknown',
    uptime: typeof uptime === 'number' ? uptime : 0,
    ...(typeof mode === 'string' ? { mode } : {}),
    ...(typeof serviceAccount === 'string' ? { serviceAccount } : {}),
  };
}

/** Printed when something other than SyncVault answers on 7432. */
export const FOREIGN_LISTENER =
  'The program answering on port 7432 did not identify itself as SyncVault, so the SyncVault ' +
  'service is not what answers there. Check "syncvault service status".';

/**
 * What to tell an operator whose CLI reached the desktop app. The service
 * hint comes from the same SCM read as `syncvault service status`.
 */
export function desktopAppAnswersLines(
  platform: NodeJS.Platform,
  scmState: ScmState | null,
): string[] {
  const lines = [
    'The SyncVault desktop app is answering on port 7432, not the SyncVault Windows service. ' +
      'The command line controls only the Windows service; the jobs of the desktop app are ' +
      'managed in the app itself.',
  ];
  if (platform !== 'win32') return lines;
  if (scmState === 'not-installed') {
    lines.push(
      'The SyncVault Windows service is not installed. To run backups without a logged-in ' +
        'user, install it from an elevated prompt:',
      '  syncvault service install',
    );
  } else if (scmState === 'stopped') {
    lines.push(
      'The SyncVault Windows service is installed but not running:',
      '  syncvault service start',
    );
  }
  return lines;
}

async function notTheServiceLines(listener: 'app' | 'other'): Promise<string[]> {
  if (listener === 'other') return [FOREIGN_LISTENER];
  const scmState = process.platform === 'win32' ? await readScmState(WINDOWS_SERVICE_KEY) : null;
  return desktopAppAnswersLines(process.platform, scmState);
}

/**
 * Review B5: `exitOnUnreachable: false` returns a lost service as an error
 * instead of ending the process — `service install` must still pair and
 * print its summary after a migration step failed.
 */
interface ApiFetchMode {
  exitOnUnreachable?: boolean;
}

async function apiFetch<T = unknown>(
  path: string,
  options?: RequestInit,
  mode: ApiFetchMode = {},
): Promise<ApiResponse<T>> {
  const url = `${API_BASE}${path}`;
  const unreachable = (): ApiResponse<T> => {
    if (mode.exitOnUnreachable === false) {
      return { error: 'SyncVault service is not reachable at ' + API_BASE };
    }
    console.error(chalk.red('Error: SyncVault service is not reachable at ' + API_BASE));
    process.exit(EXIT_UNREACHABLE);
  };
  // /health is public and is never sent a credential: it is also what we ask
  // BEFORE the listener has been verified.
  const token = path === '/health' ? undefined : await getAuthToken();
  if (token !== undefined) await assertServiceIdentity(token);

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

    if (res.status === 401 && token === undefined) {
      // The service database — and with it the token — is readable only by
      // SYSTEM and Administrators (it controls a service running as SYSTEM).
      // But first: is it the service that refused? (field feedback 2026-12)
      const who = await probeListener();
      if (who.listener === 'service') return { error: CLI_NEEDS_ELEVATION };
      if (who.listener === 'nothing') return unreachable();
      return { error: (await notTheServiceLines(who.listener)).join('\n') };
    }
    if (!res.ok) {
      return {
        error: json.error ?? `HTTP ${res.status}`,
        ...(typeof json.code === 'string' ? { code: json.code } : {}),
        ...(Array.isArray(json.details) ? { details: json.details } : {}),
      };
    }

    return json;
  } catch (err: unknown) {
    if (isConnectionError(err)) return unreachable();
    const message = err instanceof Error ? err.message : String(err);
    return { error: message };
  }
}

/** A refused or failed API request, thrown where the caller decides (review B5). */
class CliApiError extends Error {
  constructor(readonly response: ApiResponse) {
    super(response.error ?? 'unknown error');
    this.name = 'CliApiError';
  }
}

/** The exiting form of a {@link CliApiError}: print the service's message, exit 1. */
function exitOnApiError(err: unknown): never {
  if (err instanceof CliApiError) printApiError(err.response);
  else console.error(chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
  process.exit(EXIT_ERROR);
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
  source: JobLocationData;
  destination: JobLocationData;
  createdAt: number;
}

/** A job's location as the API sends it: a local folder, or `unsupported`. */
interface JobLocationData {
  type: string;
  path?: string;
  /** `unsupported` only: the removed type the job was stored with (`ftp`, `sftp`). */
  adapter?: string;
}

/** The list column of a location: the folder, else the type (and the old one). */
function locationLabel(location: JobLocationData): string {
  if (location.type === 'local') return location.path ?? '';
  return location.adapter === undefined ? location.type : `${location.type} (${location.adapter})`;
}

interface RunData {
  id: string;
  /** The owner's id: a job's, or — `kind: 'workflow'` — a workflow's. */
  jobId: string;
  kind?: string;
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
  /** 'service' for the Windows service, 'app' for the desktop app's own server. */
  mode?: string;
  serviceAccount?: string;
}

interface WorkflowData {
  id: string;
  name: string;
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
    const srcLabel = locationLabel(job.source);
    const dstLabel = locationLabel(job.destination);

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

/** `ref`: full id, unique id prefix (4+) or exact name — see {@link resolveEntry}. */
async function runJob(ref: string): Promise<void> {
  const { id } = await resolveEntry('job', ref);
  const res = await apiFetch<{ runId: string }>(`/api/jobs/${encodeURIComponent(id)}/run`, {
    method: 'POST',
  });

  if (res.error) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }

  console.log(chalk.green(`Job triggered. Run ID: ${res.data?.runId ?? 'unknown'}`));
}

async function showStatus(): Promise<void> {
  // /health answers its body directly (no `{ data }` envelope): through
  // apiFetch every status ended in "No status data received.".
  const who = await probeListener();
  if (who.listener === 'nothing') {
    console.error(chalk.red('Error: SyncVault service is not reachable at ' + API_BASE));
    console.error(
      chalk.red(
        'Nothing is answering on port 7432: neither the SyncVault service nor the desktop app ' +
          'is running.',
      ),
    );
    process.exit(EXIT_UNREACHABLE);
  }
  if (who.listener === 'other' || who.health === null) {
    console.error(chalk.red(FOREIGN_LISTENER));
    process.exit(EXIT_ERROR);
  }

  const health = who.health;
  const uptimeSeconds = Math.floor(health.uptime);
  const hours = Math.floor(uptimeSeconds / 3600);
  const minutes = Math.floor((uptimeSeconds % 3600) / 60);
  const seconds = uptimeSeconds % 60;

  const table = new Table();
  table.push(
    {
      [chalk.cyan('Answering')]:
        who.listener === 'service' ? 'SyncVault service' : 'SyncVault desktop app',
    },
    { [chalk.cyan('Status')]: chalk.green(health.status) },
    { [chalk.cyan('Version')]: health.version },
    { [chalk.cyan('Uptime')]: `${hours}h ${minutes}m ${seconds}s` },
  );
  if (health.serviceAccount !== undefined) {
    table.push({ [chalk.cyan('Service account')]: health.serviceAccount });
  }

  if (who.listener === 'app') {
    // The desktop app's token is not ours to send; its jobs live in the app.
    console.log(table.toString());
    console.error(chalk.yellow((await notTheServiceLines('app')).join('\n')));
    process.exit(EXIT_ERROR);
  }

  const jobsRes = await apiFetch<JobData[]>('/api/jobs');
  if (jobsRes.error) {
    console.log(table.toString());
    console.error(chalk.yellow(`Jobs and runs not shown: ${jobsRes.error}`));
    return;
  }
  const jobs = jobsRes.data ?? [];
  const workflowsRes = await apiFetch<WorkflowData[]>('/api/workflows');
  const workflows = workflowsRes.data ?? [];
  const runsRes = await apiFetch<RunData[]>('/api/runs?limit=1');

  table.push(
    {
      [chalk.cyan('Jobs')]: `${jobs.length} (${jobs.filter((j) => j.enabled).length} enabled)`,
    },
    {
      [chalk.cyan('Workflows')]: workflowsRes.error
        ? `not shown: ${workflowsRes.error}`
        : String(workflows.length),
    },
    {
      [chalk.cyan('Last run')]: runsRes.error
        ? `not shown: ${runsRes.error}`
        : describeLastRun(runsRes.data?.[0], jobs, workflows),
    },
  );
  console.log(table.toString());
}

function describeLastRun(
  run: RunData | undefined,
  jobs: readonly JobData[],
  workflows: readonly WorkflowData[],
): string {
  if (!run) return 'none yet';
  const owners: ReadonlyArray<{ id: string; name: string }> =
    run.kind === 'workflow' ? workflows : jobs;
  const name = owners.find((o) => o.id === run.jobId)?.name ?? run.jobId.slice(0, 8);
  return `${name}: ${run.status}, started ${new Date(run.startedAt).toLocaleString()}`;
}

async function showLogs(opts: { job?: string; limit?: string }): Promise<void> {
  const limit = opts.limit ? parseInt(opts.limit, 10) : 20;

  if (opts.job) {
    // Get runs for the specific job, then logs for the latest run
    let runsRes = await apiFetch<RunData[]>(`/api/jobs/${opts.job}/runs?limit=1`);
    if (runsRes.error) {
      // 0.10.4: a Sicherung's id is a workflow id — the job route answers 404.
      const wfRes = await apiFetch<RunData[]>(`/api/workflows/${opts.job}/runs?limit=1`);
      if (!wfRes.error) runsRes = wfRes;
    }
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
/**
 * How an explicit SYNCVAULT_SERVICE_MAIN folder is vetted — a seam for the
 * install specs, which run with `process.platform` stubbed to win32 on a host
 * without icacls.
 */
export const serviceMainOverride: { trust: (dir: string) => boolean } = {
  trust: (dir) => explicitResourcesDirIsTrusted(dir),
};

export function resolveServiceMainPath(
  env: NodeJS.ProcessEnv = process.env,
  versions: NodeJS.ProcessVersions & { electron?: string } = process.versions,
  trust: (dir: string) => boolean = serviceMainOverride.trust,
): string {
  // cli.ts is at packages/service/src/cli/cli.ts → after build it's at
  // packages/service/dist/cli/cli.js. service-main.js is a sibling
  // directory away.
  const bundled = path.join(moduleUrlToDir(import.meta.url), '..', 'service-main.js');
  const override = env['SYNCVAULT_SERVICE_MAIN'];
  if (!override) return bundled;
  // Review 2026-11-12 #61: the elevated install inherits the administrator's
  // user environment (HKCU\Environment, writable by any program of that
  // user), and the SCM runs the registered script with service rights on
  // every start. A packaged install always registers its own; elsewhere only
  // a script in a folder no standard user can change.
  const resolved = path.resolve(override);
  if (versions.electron === undefined && trust(path.dirname(resolved))) return resolved;
  console.error(
    chalk.yellow(
      `  Ignoring SYNCVAULT_SERVICE_MAIN (${resolved}): ` +
        (versions.electron === undefined
          ? 'it, or a folder above it, can be changed by a standard user, and the service would ' +
            'run it with full rights.'
          : 'a packaged install always registers its own service-main.js.'),
    ),
  );
  return bundled;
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
  trustExplicit: (dir: string) => boolean = explicitResourcesDirIsTrusted,
): string | null {
  // Review 2026-11-12 #111: the installation's OWN folders first. The
  // elevated install inherits the administrator's user environment, so a
  // SYNCVAULT_RESOURCES_DIR set there (HKCU\Environment, writable by any
  // program of that user) would hand the service a 7za.exe it runs as
  // LocalSystem / the virtual account.
  const candidates: string[] = [];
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
  // Only when the installation has none (a manual or dev setup): an explicit
  // directory, and only one that no standard user can change.
  const explicit = env['SYNCVAULT_RESOURCES_DIR'];
  if (explicit) {
    const explicitDir = path.resolve(explicit);
    if (findSevenZipInDir(explicitDir)) {
      if (trustExplicit(explicitDir)) return explicitDir;
      console.error(
        chalk.yellow(
          `  Ignoring SYNCVAULT_RESOURCES_DIR (${explicitDir}): it, or a folder above it, can be ` +
            'changed by a standard user, and the service would run its 7-Zip with full rights.',
        ),
      );
    }
  }
  return null;
}

/**
 * The default vet for an explicit SYNCVAULT_RESOURCES_DIR on Windows: the same
 * chain check an elevated grant needs (owned by SYSTEM / Administrators /
 * TrustedInstaller up to the root, no one else may delete, re-own or
 * re-permission it). Off Windows there is no service to hand it to.
 */
function explicitResourcesDirIsTrusted(dir: string): boolean {
  if (process.platform !== 'win32') return true;
  return vetFolderForGrant(dir, resourcesDirVetDeps()) === null;
}

/**
 * {@link grantVetDepsNow} without the path policy: the question for a
 * resources folder is who can CHANGE it, not whether a job may sync it. The
 * OS denylist refuses `C:\Program Files` — exactly the admin-only place such
 * a folder belongs.
 */
export function resourcesDirVetDeps(): GrantVetDeps {
  return { ...grantVetDepsNow(), policyAllows: () => true };
}

/**
 * Review 2026-11-12 #62 (owner decision R3 #62): before any privileged ACL
 * write on the data dir — its creation included — the folders above it must
 * be ones no standard user can rename or re-permission. Prints the refusal
 * and returns false when they are not.
 */
function dataDirAncestorsSafe(dataDir: string, options: DataDirVetOptions = {}): boolean {
  const verdict = findDataDirAncestorRefusal(dataDir, resourcesDirVetDeps(), options);
  if (verdict === null) return true;
  console.error(chalk.red(dataDirAncestorRefusalText(dataDir, verdict)));
  return false;
}

/**
 * The refusal {@link dataDirAncestorsSafe} prints (CLI output; the setup's
 * service-install.log). 0.12.0 VM smoke: an ACL read that timed out under
 * load is refused too, but said as such — not as a user-writable folder.
 */
export function dataDirAncestorRefusalText(
  dataDir: string,
  verdict: DataDirAncestorRefusal,
): string {
  if (verdict.refusal === 'security-unreadable') {
    return (
      `Refusing: could not read the permissions of ${verdict.folder}` +
      (verdict.cause !== undefined ? ` (${verdict.cause})` : '') +
      `, a folder above the data directory ${dataDir}, so it is not known whether the ` +
      'administrator permissions written there could be redirected. Nothing was changed — ' +
      'try again (once the machine is less busy).'
    );
  }
  return (
    `Refusing: a folder above the data directory ${dataDir} (${verdict.folder}) ` +
    (verdict.refusal === 'link' || verdict.refusal === 'link-in-path'
      ? 'is, or passes through, a symbolic link or junction'
      : verdict.refusal === 'missing'
        ? 'does not exist yet, and a standard user may create it first (as a junction)'
        : 'can be renamed or re-permissioned by a standard user') +
    ', so the administrator permissions written to it could be redirected. Move the data ' +
    'directory below an administrator-only folder (the default is %ProgramData%\\SyncVault), ' +
    'or remove the Modify / Full control rights of Users and Authenticated Users on that folder.'
  );
}

/**
 * The directory `node-windows` should treat as its working root, or `null`
 * when its own default is already a real, writable directory.
 *
 * DEFECT 2 (found by running the signed 0.9.0 installer in a Windows 11 VM).
 * `node-windows` keeps its winsw wrapper, the generated service XML and the
 * service's stdout/stderr logs in a `daemon` folder that it creates NEXT TO
 * the service script (`daemon.js`'s `_directory` defaults to
 * `path.dirname(config.script)`). In a packaged install the script is
 * `…\resources\app.asar\node_modules\@syncvault\service\dist\service-main.js`
 * — a path INSIDE an asar archive, which is a single file. Electron's asar
 * shim answers `mkdirSync` on such a path with `ENOTDIR, not a directory`,
 * thrown out of an `fs.exists` callback where nothing can catch it, so
 * `syncvault service install` died with an uncaught exception in EVERY
 * packaged install regardless of the v0.9.0 `fileURLToPath` fix.
 *
 * The fix is NOT to unpack `@syncvault/service`. Unpacking the entry point
 * would move `service-main.js` out of the archive but leave every one of its
 * imports (`@syncvault/core`, fastify, better-sqlite3, winston, …) resolvable
 * only from inside it — Electron's `_nodeModulePaths` patch confines module
 * resolution under `resources/`, so an unpacked `service-main.js` would have
 * to drag its entire transitive dependency tree out of the asar with it. The
 * service is meant to run FROM the archive (Electron reads it fine under
 * `ELECTRON_RUN_AS_NODE=1`); only node-windows's scratch directory has to be
 * a real one. So we point that at the directory holding `app.asar`, i.e.
 * `<install>\resources` — already admin-only (the install root), already
 * removed by the uninstaller, and where `resolveBundledResourcesDir` proved
 * on the real VM run that it can find its own bearings.
 *
 * Returns the PARENT of the `daemon` folder, because that is what
 * `Service#directory(dir)` takes — node-windows appends `daemon` itself.
 * `null` means "leave node-windows alone": a dev checkout
 * (`packages/service/dist/service-main.js`) already sits in a real directory.
 *
 * Matching is on a full path segment ending in `.asar`, so
 * `…/app.asar.unpacked/…` — a real directory — correctly yields `null`.
 * Pure string work, no `path` module: the packaged path is always a Windows
 * path and this has to be testable on a Linux host.
 */
export function resolveServiceDaemonRoot(scriptPath: string): string | null {
  const asarSegment = /[\\/][^\\/]+\.asar(?=[\\/]|$)/i.exec(scriptPath);
  if (asarSegment === null) return null;
  const parent = scriptPath.slice(0, asarSegment.index);
  return parent === '' ? null : parent;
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
  // `NodeJS.ProcessVersions` has no `electron` key — Electron adds it at
  // runtime. The intersection names that without an assertion, and keeps
  // the parameter injectable so a Linux test can exercise both branches.
  versions: NodeJS.ProcessVersions & { electron?: string } = process.versions,
): import('node-windows').ServiceOptions {
  const resourcesDir = resolveBundledResourcesDir(scriptPath, env);
  const daemonRoot = resolveServiceDaemonRoot(scriptPath);
  const envEntries: Array<{ name: string; value: string }> = [];
  // Only when there is something to point at. An entry naming a directory
  // that holds no binary would be worse than none: `findBundledSevenZip`
  // would stop at it and the startup warning would say the opposite of the
  // truth.
  if (resourcesDir !== null) {
    envEntries.push({ name: 'SYNCVAULT_RESOURCES_DIR', value: resourcesDir });
  }
  // DEFECT 2, second half. `winsw.js` writes `<executable>process.execPath</executable>`
  // into the service XML — and in a packaged install the CLI runs under
  // Electron, so `process.execPath` is `SyncVault.exe`, not `node.exe` (there
  // IS no node.exe in an electron-builder output). Started by the SCM without
  // this variable, `SyncVault.exe wrapper.js …` would boot the GUI app in
  // session 0 instead of a Node process. `ELECTRON_RUN_AS_NODE=1` is what
  // makes the same binary behave as Node — including reading `wrapper.js` and
  // `service-main.js` out of `app.asar`, which plain Node cannot do. Harmless
  // when the host is a real node.exe (dev), so it is keyed off the CLI's own
  // runtime rather than off the packaging layout.
  if (versions.electron !== undefined) {
    envEntries.push({ name: 'ELECTRON_RUN_AS_NODE', value: '1' });
  }
  // F11: an administrator who installs with SYNCVAULT_DATA_DIR set gets a
  // service that USES that directory — the winsw logpath below and
  // `reconfigure`'s preparation already point there. Without the entry the
  // service ran on %ProgramData%\SyncVault while everything else had been
  // prepared somewhere else.
  const dataDirOverride = env['SYNCVAULT_DATA_DIR'];
  if (dataDirOverride) {
    envEntries.push({ name: 'SYNCVAULT_DATA_DIR', value: dataDirOverride });
  }
  return {
    name: 'SyncVault',
    description:
      'SyncVault backup & synchronisation service. Runs sync jobs in the background, even without a logged-in user.',
    script: scriptPath,
    nodeOptions: ['--max-old-space-size=4096'],
    stopparentfirst: true,
    // node-windows writes `<workingdirectory>` from `workingDirectory`
    // (camelCase) and otherwise from the cwd of whoever ran the install — a
    // user's PowerShell prompt (the field's 0.11.2 XML: C:\Users\Administrator),
    // which the service account cannot read and which may not exist tomorrow.
    // Until WP9 this key was lowercase and silently ignored. The daemon root
    // when there is one, else the service's own data dir — never the cwd.
    workingDirectory: daemonRoot ?? serviceDataDir(env),
    // winsw logs go into the data dir, never next to the wrapper: the service
    // account must not be able to modify files an administrator executes.
    logpath: winswLogDir(serviceDataDir(env)),
    ...(envEntries.length === 0 ? {} : { env: envEntries }),
  };
}

/**
 * The service data dir as `resolveDataDir` would compute it on Windows, from
 * `env` — the known-folder root the setup hands over first (review B7).
 */
function serviceDataDir(env: NodeJS.ProcessEnv): string {
  const override = env['SYNCVAULT_DATA_DIR'];
  if (override) return override;
  return machineServiceDefaultDataDir(env);
}

/**
 * Build a `node-windows` Service whose scratch directory is guaranteed to be
 * a real, writable one — see `resolveServiceDaemonRoot`.
 *
 * `Service#directory(dir)` both SETS node-windows's `_directory` and returns
 * the resulting `<dir>/daemon` path. Setting it here rather than passing the
 * directory to `install(dir)` is deliberate: `install()` consults
 * `this.exists` (and therefore `this.directory()`) BEFORE it applies its own
 * `dir` argument, and `uninstall()` takes no directory argument at all — so
 * the argument form would look in the wrong place for both the
 * already-installed check and the removal.
 */
function createWindowsService(
  nw: typeof import('node-windows'),
  options: import('node-windows').ServiceOptions,
): { service: import('node-windows').Service; daemonDir: string | null } {
  const service = new nw.Service(options);
  const daemonRoot = resolveServiceDaemonRoot(options.script);
  if (daemonRoot === null) return { service, daemonDir: null };
  return { service, daemonDir: service.directory(daemonRoot) };
}

/**
 * Replace node-windows's `elevate()` with a direct, observable `exec`.
 *
 * DEFECT 2, third half — the one that would have turned the two fixes above
 * into a SILENT no-op. `daemon.js#execute()` runs the decisive
 * `"<daemon>/syncvault.exe" install` through `binaries.js#elevate`, which is
 * `exec('"<pkg>/bin/elevate/elevate.cmd" ' + cmd)`. Two things are wrong with
 * that here:
 *
 *   1. `elevate.cmd` lives inside `app.asar`. Electron's asar shim can fake a
 *      filesystem for `fs`, but `cmd.exe` is a separate process and sees only
 *      a file called `app.asar` — the command cannot run at all.
 *   2. `elevate.cmd` is `start wscript … ShellExecute(…, "runas", 0)`:
 *      fire-and-forget, hidden window, no exit code. That is why
 *      `execute()`'s callback ignores its arguments — so node-windows emits
 *      `install` and reports success whether or not anything was registered.
 *
 * `syncvault service install` is documented as an Administrator-prompt
 * command and node-windows gates it on `isAdminUser` anyway, so the UAC
 * re-launch buys nothing and costs the error. A plain `exec` of the same
 * command runs in the already-elevated console and reports failures.
 *
 * The patch is applied to the module's CommonJS exports object, which is the
 * very object `daemon.js` holds as `wincmd` (`node-windows.js` does
 * `module.exports = require('./binaries')`, then hangs `Service` and the
 * `cmd.js` helpers off it). An ES module namespace is read-only, so patching
 * `nw.elevate` directly would throw. Should a future node-windows break that
 * aliasing, `verifyServiceRegistered` below turns it back into a loud error
 * rather than a false success.
 */
export function createDirectElevate(
  run: import('node-windows').ExecLike,
  report: (message: string) => void,
): import('node-windows').ElevateFn {
  return (cmd, options, callback) => {
    const done = typeof options === 'function' ? options : callback;
    const execOptions = typeof options === 'object' && options !== null ? options : {};
    run(cmd, execOptions, (err, stdout, stderr) => {
      if (err) {
        report(`${cmd}\n${stderr.trim() === '' ? err.message : stderr.trim()}`);
      }
      if (done) done(err, stdout, stderr);
    });
  };
}

async function useDirectElevation(nw: typeof import('node-windows')): Promise<void> {
  const { exec } = await import('node:child_process');
  const cjs = nw.default;
  if (cjs === undefined || typeof cjs.elevate !== 'function') return;
  cjs.elevate = createDirectElevate(exec, (message) => {
    console.error(chalk.red(`  Elevated command failed: ${message}`));
  });
}

/**
 * Ask the Service Control Manager whether the service is really registered.
 *
 * node-windows cannot tell us (see `createDirectElevate`), and a backup tool
 * that prints "Service installed." over a machine with no service is exactly
 * the silent-misbehaviour failure mode this project refuses to ship. `sc
 * query` exits non-zero (1060, "service does not exist") when it is absent —
 * an exit code, so this stays correct on a non-English Windows.
 */
/**
 * The name the Service Control Manager actually knows the service by.
 *
 * NOT the display name. winsw uses its `<id>` element as the service name and
 * `<name>` only as the display name; node-windows fills `<id>` from `_exe`,
 * which is `id + '.exe'`, where `id` is the display name stripped of non-word
 * characters and lower-cased. `SyncVault` therefore registers as
 * `syncvault.exe`.
 *
 * This matters because `sc query` takes the SERVICE name while `net start`
 * accepts either — so querying the display name returns 1060 ("does not
 * exist") for a service that is registered and startable. Asking the wrong
 * name made `service install` report a failed install, and exit non-zero
 * before ever starting the service it had just correctly registered.
 *
 * Read the value node-windows will really use rather than reconstructing it;
 * the derivation is only the last resort.
 */
export function scmServiceName(
  service: { id?: unknown; _exe?: unknown },
  displayName: string,
): string {
  if (typeof service._exe === 'string' && service._exe.length > 0) return service._exe;
  if (typeof service.id === 'string' && service.id.length > 0) return `${service.id}.exe`;
  return `${displayName.replace(/[^\w]/gi, '').toLowerCase()}.exe`;
}

/**
 * The display name the service is registered under, and the SCM key that
 * follows from it. `net` accepts either; `sc` and Win32_Service take the key.
 */
const WINDOWS_SERVICE_DISPLAY_NAME = 'SyncVault';
const WINDOWS_SERVICE_KEY = scmServiceName({}, WINDOWS_SERVICE_DISPLAY_NAME);

/** What the SCM says about the service, as far as we could tell. */
export type ScmState = 'running' | 'stopped' | 'not-installed' | 'unknown';

/**
 * Turn (what the SCM says, what the port says) into what the operator is told.
 *
 * `service status` used to ask `/health` and nothing else. The DESKTOP APP
 * binds the same port and serves the same `/health`, so with the app open and
 * the service stopped the command answered "Service is running." — a
 * confident yes to the only question it exists to answer, on a machine where
 * no scheduled backup would run. On Windows the SCM is the authority on
 * whether the SERVICE is up; the health probe only says something is on the
 * port.
 */
export function describeServiceStatus(input: {
  platform: NodeJS.Platform;
  scmState: ScmState | null;
  healthOk: boolean;
}): { ok: boolean; lines: string[] } {
  const { platform, scmState, healthOk } = input;

  // No SCM to ask (Linux/macOS, or `sc` unavailable): the probe is all we have,
  // and an unreadable SCM is not by itself evidence that the service is down.
  if (platform !== 'win32' || scmState === null || scmState === 'unknown') {
    return healthOk
      ? { ok: true, lines: ['Service is running.'] }
      : { ok: false, lines: ['Service is not responding.'] };
  }

  if (scmState === 'not-installed') {
    return {
      ok: false,
      lines: [
        'The SyncVault Windows Service is not installed.',
        ...(healthOk
          ? [
              'Something IS answering on the service port - almost certainly the SyncVault ' +
                'desktop app, which runs its own copy of the server. Backups only run without ' +
                'a logged-in user once the service itself is installed:',
              '  syncvault service install',
            ]
          : []),
      ],
    };
  }

  if (scmState === 'stopped') {
    return {
      ok: false,
      lines: [
        'The SyncVault Windows Service is NOT running.',
        ...(healthOk
          ? [
              'Something else is answering on the service port - almost certainly the SyncVault ' +
                'desktop app, which serves the same endpoint from a different database. Do not ' +
                'read that as a running service:',
              '  syncvault service start',
            ]
          : ['  syncvault service start']),
      ],
    };
  }

  return healthOk
    ? { ok: true, lines: ['Service is running.'] }
    : {
        ok: false,
        lines: [
          'The SyncVault Windows Service is running but is not answering on its port.',
          'Check the service log in %ProgramData%\\SyncVault\\logs.',
        ],
      };
}

/**
 * The PowerShell that reads a service's state, and the parser for its output.
 *
 * NOT `sc query`. `sc.exe` writes through the machine's language pack — a
 * running service prints `STATUS : 4  WIRD AUSGEFÜHRT` on a German Windows —
 * so matching its text reports a running service as stopped everywhere the
 * display language is not English. `windowsHardeningCommands` avoids the same
 * trap by passing SIDs instead of `Users`/`Benutzer`.
 *
 * `Win32_Service.State` is a fixed English WMI enumeration and does not move
 * with the display language.
 */
export function scmStateCommand(serviceName: string): string[] {
  return win32ServicePropertyCommand(serviceName, 'State');
}

/**
 * `Win32_Service.<property>` of `serviceName`. The name is spliced into a WQL
 * filter inside PowerShell, so it is REFUSED unless it is a plain service key
 * (letters, digits, `.`, `_`, `-`) — no quoting scheme to get wrong. It is
 * always ours (`syncvault.exe`), never the operator's.
 */
function win32ServicePropertyCommand(
  serviceName: string,
  property: 'State' | 'StartName',
): string[] {
  if (!/^[\w.-]+$/.test(serviceName)) throw new Error(`Not a service key: ${serviceName}`);
  return [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `(Get-CimInstance Win32_Service -Filter "Name='${serviceName}'" -ErrorAction SilentlyContinue).${property}`,
  ];
}

/** The PowerShell that reads which account a service runs as (F5/F6). */
export function serviceAccountCommand(serviceName: string): string[] {
  return win32ServicePropertyCommand(serviceName, 'StartName');
}

/**
 * Map WMI's `State` to a verdict.
 *
 * Empty output is a FACT — `-Filter` matched no service — and must read as
 * `not-installed` rather than `unknown`, because `unknown` deliberately
 * suppresses the advice `describeServiceStatus` would otherwise give.
 * Anything that is neither a known state nor empty is `unknown`: a probe that
 * returned something unexpected has not answered the question.
 */
export function parseScmState(out: string): ScmState {
  const state = out.trim();
  if (state === '') return 'not-installed';
  if (state === 'Running') return 'running';
  // The rest of the WMI enumeration. All of them mean "not serving requests".
  if (
    state === 'Stopped' ||
    state === 'Paused' ||
    state === 'Start Pending' ||
    state === 'Stop Pending' ||
    state === 'Continue Pending' ||
    state === 'Pause Pending' ||
    state === 'Unknown'
  ) {
    return 'stopped';
  }
  return 'unknown';
}

/**
 * Whether the SCM no longer knows `name` — polled for the stop timeout, as a
 * deletion completes only once nothing holds the service (#63). An
 * unreadable state is not "gone".
 */
async function waitForServiceGone(name: string): Promise<boolean> {
  let state = await readScmState(name);
  const deadline = Date.now() + serviceTiming.stopTimeoutMs;
  while (state !== 'not-installed' && Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, serviceTiming.intervalMs));
    state = await readScmState(name);
  }
  return state === 'not-installed';
}

/** Ask the SCM for the state of `name`. Never throws. */
function readScmState(name: string): Promise<ScmState> {
  const raw = readScmRawState(name);
  // The probe itself failed (no PowerShell, a timeout, an access error).
  // That is not evidence about the service — `describeServiceStatus` falls
  // back to the health probe for `unknown`.
  return Promise.resolve(raw === null ? 'unknown' : parseScmState(raw));
}

/** WMI's raw `State` string ('' when absent), or null when it could not be read. */
function readScmRawState(name: string): string | null {
  try {
    return String(
      execFileSync(windowsPowerShell(), scmStateCommand(name), {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      }) ?? '',
    ).trim();
  } catch {
    return null;
  }
}

/**
 * Per attempt (two attempts). 30 s was too short: in the VM the setup's
 * `service install` on a loaded host gave up twice and refused as "unknown".
 */
export const SERVICE_ACCOUNT_READ_TIMEOUT_MS = 90_000;

/** Which account the service runs as, read BEFORE anything changes it. */
function readServiceAccount(name: string): { kind: ServiceAccountKind; startName: string } {
  // Review 2026-11-12 #187: a slow WMI on a loaded domain controller must not
  // turn into "unknown" — 90 s per attempt, and one retry before giving up.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const out = String(
        execFileSync(windowsPowerShell(), serviceAccountCommand(name), {
          encoding: 'utf8',
          windowsHide: true,
          timeout: SERVICE_ACCOUNT_READ_TIMEOUT_MS,
        }) ?? '',
      ).trim();
      return { kind: classifyServiceAccount(out), startName: out };
    } catch {
      // Tried again below, then reported as unknown.
    }
  }
  return { kind: 'unknown', startName: '' };
}

/**
 * Review 2026-11-12 #187: an account that could not be read is not
 * LocalSystem. Going on would make a failed switch "roll back" a virtual or
 * custom-account service to LocalSystem — so nothing is changed at all.
 */
function refuseUnknownAccount(): never {
  console.error(chalk.red(UNKNOWN_ACCOUNT_TEXT));
  process.exit(EXIT_ERROR);
}

const UNKNOWN_ACCOUNT_TEXT =
  'Could not read the current service account; nothing was changed. Try again, or check ' +
  'Services (services.msc).';

async function verifyServiceRegistered(
  name: string,
): Promise<'registered' | 'missing' | 'unknown'> {
  const { execFileSync } = await import('node:child_process');
  try {
    execFileSync(system32Binary('sc.exe'), ['query', name], { stdio: 'ignore' });
    return 'registered';
  } catch (err: unknown) {
    // Separate "sc said no such service" (a numeric exit status — 1060) from
    // "sc could not be started at all" (a spawn error, no status). Reporting a
    // failed install because the CHECK failed would be its own false alarm.
    if (err !== null && typeof err === 'object' && 'status' in err) {
      return typeof err.status === 'number' ? 'missing' : 'unknown';
    }
    return 'unknown';
  }
}

/**
 * Review 2026-11-12 #89 / #94: the service logs on as an account an
 * administrator chose (a domain account that may write to the NAS). Its
 * password cannot be read back, so re-registering or switching would lose it
 * for good. Owner decision: keep it — nothing is changed unless `--force`.
 */
function refuseCustomAccount(startName: string, command: 'install' | 'reconfigure'): never {
  const account = startName || 'a custom account';
  console.error(
    chalk.red(
      `The SyncVault service logs on as ${account}. Nothing was changed: ` +
        (command === 'install'
          ? 're-registering it would replace that account (and its password, which cannot be ' +
            'restored) with LocalSystem or NT SERVICE\\syncvault.exe.'
          : `switching to ${SERVICE_ACCOUNT} would replace that account (and its password, ` +
            'which cannot be restored).'),
    ),
  );
  console.error(
    chalk.gray(
      `  To keep ${account}, do nothing — the service runs as it is. To replace it anyway, ` +
        `re-run "syncvault service ${command} --force", then check the account in Services ` +
        '(services.msc).',
    ),
  );
  process.exit(EXIT_ERROR);
}

interface InstallOptions {
  /** Re-register over a custom service account (#89). */
  force?: boolean;
  /** WP7: take the desktop app's jobs over — `true` = this user's app database. */
  migrateDesktopJobs?: boolean | string;
  /** WP8 (setup option): take them over only when this user's app database exists. */
  migrateDesktopJobsIfPresent?: boolean;
  /** WP7: pair the installing user (default); `--no-pair` sets false. */
  pair?: boolean;
}

async function installWindowsService(opts: InstallOptions = {}): Promise<void> {
  const force = opts.force === true;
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

  // WP7: the desktop app holds port 7432 — the service could not start next
  // to it. Not killed: it may be syncing, and it may be another user's.
  // `--force` does not override this.
  await refuseWhileDesktopAppRuns();
  // WP7: decided (and the app database read) before anything changes.
  const desktop = await chooseDesktopMigration(opts.migrateDesktopJobs, {
    ifPresent: opts.migrateDesktopJobsIfPresent === true,
  });
  const after = (account: 'virtual' | 'localsystem'): Promise<void> =>
    afterInstall({ account, desktop, pair: opts.pair !== false });

  // #62: never register (and later harden, as LocalSystem) a data dir whose
  // parents a standard user can swap.
  const explicitDataDir = process.env['SYNCVAULT_DATA_DIR'];
  if (process.platform === 'win32' && explicitDataDir && !dataDirAncestorsSafe(explicitDataDir)) {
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
  await useDirectElevation(nw);
  const { service: svc, daemonDir } = createWindowsService(nw, options);
  if (daemonDir !== null) {
    console.log(chalk.gray(`  Service files: ${daemonDir}`));
  }

  // F6: what an existing service runs as — read BEFORE the re-registration
  // below, which registers it as LocalSystem and so erases the answer.
  const scmKey = scmServiceName(svc as unknown as { id?: unknown; _exe?: unknown }, options.name);
  const previousAccount = readServiceAccount(scmKey);
  // The re-registration erases the answer: refuse while it cannot be read (#187).
  if (previousAccount.kind === 'unknown') refuseUnknownAccount();
  // #89: a custom account is kept — refused before anything changes.
  if (previousAccount.kind === 'other' && !force) {
    refuseCustomAccount(previousAccount.startName, 'install');
  }

  // SVC-12: an existing registration is NOT left as it is. Its winsw XML
  // carries the script path, working directory and environment of whatever
  // version installed it — after an update or a move those point at files
  // that no longer exist, and "already installed — starting it" started a
  // service that could not run. Re-register so everything is current.
  const outcome = await runServiceAction(svc, 'install', ['install', 'alreadyinstalled']).catch(
    (err: Error) => {
      console.error(chalk.red(`Install failed: ${err.message}`));
      console.error(chalk.gray('  Tip: run this command from an Administrator PowerShell.'));
      process.exit(EXIT_ERROR);
    },
  );
  if (outcome === 'alreadyinstalled') {
    console.log(
      chalk.yellow('Service was already installed — re-registering it so its paths are current.'),
    );
    const reRegisterFailed = (err: unknown): never => {
      console.error(
        chalk.red(`Re-registering failed: ${err instanceof Error ? err.message : String(err)}`),
      );
      console.error(chalk.gray('  Tip: run this command from an Administrator PowerShell.'));
      process.exit(EXIT_ERROR);
    };
    await runServiceAction(svc, 'uninstall', ['uninstall']).catch(reRegisterFailed);
    // Review 2026-11-12 #63: with services.msc (or a monitoring tool) holding
    // the service, DeleteService only MARKS it. winsw's install then fails
    // (1072), node-windows still says 'install', and the service disappears
    // for good once that handle closes. Wait until it is really gone.
    if (!(await waitForServiceGone(scmKey))) {
      console.error(
        chalk.red(
          `Install failed: the old "${scmKey}" service is still registered — it is marked for ` +
            'deletion while another program holds it. Close Services (services.msc), Task ' +
            'Manager and any monitoring tool (or restart Windows), then run ' +
            '"syncvault service install" again.',
        ),
      );
      process.exit(EXIT_ERROR);
    }
    await runServiceAction(svc, 'install', ['install']).catch(reRegisterFailed);
  }

  // node-windows emits `install` whether or not the SCM registration actually
  // happened — ask the SCM itself before telling the user it worked. Ask about
  // the name the SCM was given (`syncvault.exe`), not the display name: the
  // display name returns 1060 for a perfectly registered service.
  const scmName = scmKey;
  const registration = await verifyServiceRegistered(scmName);
  if (registration === 'missing') {
    console.error(chalk.red(`Install failed: Windows does not know a "${scmName}" service.`));
    console.error(
      chalk.gray(
        '  The wrapper files were written, but registering them with the Service Control ' +
          'Manager did not take. Run this command from an Administrator PowerShell and check ' +
          'the messages above.',
      ),
    );
    process.exit(EXIT_ERROR);
  }
  if (registration === 'unknown') {
    console.log(
      chalk.yellow(
        `  Could not run "sc query ${scmName}" to confirm the registration — check ` +
          'Services (services.msc) yourself.',
      ),
    );
  }
  console.log(chalk.green('Service installed.'));
  // Field feedback 2026-12: failed runs go to the Application event log
  // (source SyncVault). The installer registers the source too; this covers a
  // manual setup. A failure costs the event log entries, never the install.
  if (!(await registerEventSource())) {
    console.log(
      chalk.yellow(
        '  Could not register the "SyncVault" event source — failed runs will not appear in ' +
          'the Windows event log.',
      ),
    );
  }
  // SEC-6: never start it as LocalSystem — switch to the virtual account and
  // prepare what that account cannot prepare itself, first. An existing
  // virtual service stays virtual (F6).
  // #89 follow-up: --force replaces a custom account here, nothing more —
  // the readiness gate still keeps the service on LocalSystem (not-ready).
  const account = await reconfigureService({
    fromInstall: true,
    previousAccount,
    ...(force ? { replaceAccount: true } : {}),
  });
  if (previousAccount.kind === 'other') {
    // #89: --force was given; say by name what was replaced.
    console.error(
      chalk.yellow(
        `  The previous service account ${previousAccount.startName || '(custom)'} was replaced ` +
          `(now ${account === 'not-ready' ? 'LocalSystem' : SERVICE_ACCOUNT}). Set it again in ` +
          'Services (services.msc) if the service needs it.',
      ),
    );
  }
  if (account === 'switched-running') {
    // Started and confirmed (fresh /health, stability window) by reconfigure (#5).
    console.log(chalk.green('Service is running.'));
    await after('virtual');
    return;
  }
  if (account === 'not-ready') {
    console.error(chalk.yellow('  Starting the service as LocalSystem for now.'));
  }
  // F2: winsw refuses to start without its <logpath> folder, and on the
  // not-ready path nothing has created it yet. Nothing runs as the service
  // account at this point (the registration was just (re)written).
  try {
    ensureWinswLogDirAt(serviceDataDir(process.env));
  } catch (err) {
    console.error(
      chalk.red(
        `Cannot create the service log folder: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    console.error(chalk.red('The service was installed but NOT started.'));
    process.exit(EXIT_INSTALL_NOT_RUNNING);
  }
  // Started only once the SCM has confirmed the registration — starting a
  // service that does not exist is another way to print success over nothing.
  const startedAt = Date.now();
  svc.start();

  // SVC-12 + F1: `svc.start()` is fire-and-forget (node-windows runs `net
  // start` and ignores the result), and SCM "running" is only the winsw
  // wrapper. A service that crashes on start — a refused data directory (S4),
  // a taken port — is a non-zero exit with a pointer to the log, not
  // "installed".
  const verdict = await confirmRunningService(scmName, startedAt);
  if (verdict.ok) {
    console.log(chalk.green('Service is running.'));
    if (verdict.scm === 'unknown') {
      console.log(
        chalk.yellow(
          `  Could not read the state of "${scmName}" from Windows — it answers on its port; ` +
            'check Services (services.msc) if in doubt.',
        ),
      );
    }
    await after(account === 'switched' ? 'virtual' : 'localsystem');
    return;
  }
  const runsAs = account === 'switched' ? SERVICE_ACCOUNT : 'LocalSystem';
  // M18: a domain policy may refuse the virtual account the "Log on as a
  // service" right (error 1069) — or a local user squats port 7432. Falling
  // back to LocalSystem automatically would let anyone who can make one start
  // fail downgrade a fresh install to the account this exists to avoid
  // (security review), so it is said, not done.
  console.error(
    chalk.yellow(
      `The service did not start as ${runsAs} (${verdict.reason}).` +
        (account === 'switched'
          ? ' If the "Log on as a service" policy is the cause, fix it and run "syncvault service start";'
          : '') +
        ' Check that no other program (the SyncVault desktop app) uses port 7432.',
    ),
  );
  console.error(chalk.red('The service was installed but did not start.'));
  console.error(
    chalk.gray(
      '  Check the service log in %ProgramData%\\SyncVault\\logs and the Windows event log, ' +
        'then run:  syncvault service start',
    ),
  );
  if (desktop !== null) {
    console.error(
      chalk.yellow(
        "  The desktop app's jobs were NOT taken over. Once the service runs, run " +
          '"syncvault service install --migrate-desktop-jobs" again (names already there are ' +
          'skipped).',
      ),
    );
  }
  process.exit(EXIT_INSTALL_NOT_RUNNING);
}

// ---------------------------------------------------------------------------
// service install: the desktop app (field feedback 2026-12, WP7)
// ---------------------------------------------------------------------------

/** What `service install` does after the service runs. Mutable only so specs can stand in. */
export const installSteps = {
  pair: (sid: string, name?: string): Promise<number> => pairUser(sid, name),
  migrate: (config: DesktopConfig): Promise<MigrationResult> => migrateDesktopConfig(config),
};

/** Printed when the desktop app answers on 7432 at `service install`. */
const DESKTOP_APP_RUNNING_TEXT =
  'The SyncVault desktop app is running and holds port 7432 — the service cannot start next ' +
  'to it. Close the app first (tray icon → "Beenden"; also in the sessions of other users ' +
  'logged on to this computer), then run "syncvault service install" again. Nothing was ' +
  'changed.';

async function refuseWhileDesktopAppRuns(): Promise<void> {
  const who = await probeListener();
  if (who.listener !== 'app') return;
  console.error(chalk.red(DESKTOP_APP_RUNNING_TEXT));
  process.exit(EXIT_ERROR);
}

/**
 * Which desktop app database to take over, read now — before the service is
 * touched, so a bad path changes nothing. An explicit `--migrate-desktop-jobs`
 * that cannot be read refuses the install; without it, an interactive
 * console is asked (default no) when this user's app has jobs or workflows,
 * and anything else only gets a hint.
 */
export async function chooseDesktopMigration(
  flag: boolean | string | undefined,
  opts: { ifPresent?: boolean } = {},
): Promise<DesktopConfig | null> {
  // WP8: the setup's service option has no console and, on a fresh install,
  // usually no app database. Missing = nothing to take over; a database that
  // exists is taken over like `--migrate-desktop-jobs` (unreadable refuses).
  if (opts.ifPresent === true && (flag === undefined || flag === false)) {
    const dbPath = getAppDbPath();
    if (!existsSyncImmediate(dbPath)) {
      console.log(
        chalk.gray(`  There is no desktop app database (${dbPath}) — nothing to take over.`),
      );
      return null;
    }
    flag = true;
  }
  if (flag !== undefined && flag !== false) {
    const dbPath = typeof flag === 'string' ? path.resolve(flag) : getAppDbPath();
    const ownDefault = sameSpelling(dbPath, getAppDbPath());
    // Security review on T3: a FOREIGN database is read only from the
    // administrators-only import folder; any other path is refused before it
    // is touched (opening follows a planted junction: NTLM to its target).
    if (typeof flag === 'string' && !ownDefault) await vetForeignImport(flag);
    // Review round 2 (R1): a database on a network path is not even opened —
    // reading it would log this administrator on to that server (NTLM).
    if (typeof flag === 'string' && (await foreignDbOnNetworkPath(flag))) {
      console.error(
        chalk.red(
          `Refusing to read the desktop app database ${shown(flag)}: it is on a network path ` +
            '(or its drive cannot be checked), and ' +
            'opening it would log this administrator on to that server. Copy it into a local ' +
            'folder first. Nothing was changed.',
        ),
      );
      process.exit(EXIT_ERROR);
    }
    try {
      // Round 3, T3: an explicit path is read from a private copy made
      // through one handle, re-checked once open — never opened by path again.
      const config =
        typeof flag === 'string'
          ? await readDesktopDbCopy(dbPath, (p) => foreignDbOnNetworkPath(p))
          : readDesktopConfig(dbPath);
      // R1: any other database than this user's own app database is FOREIGN —
      // it vouches for nothing (see `foreignMigrationStep`). Round 4, U7: an
      // explicit path other than the own one is vetted into the import folder
      // above, so it can never be the own database by another name.
      const foreign = typeof flag === 'string' && !ownDefault;
      return foreign ? { ...config, foreign: true, effectiveRoots: [] } : { ...config, foreign };
    } catch (err) {
      console.error(
        chalk.red(
          `Cannot take over the desktop app's jobs from ${dbPath}: ` +
            `${err instanceof Error ? err.message : String(err)}. Nothing was changed.`,
        ),
      );
      process.exit(EXIT_ERROR);
    }
  }
  const dbPath = getAppDbPath();
  if (!existsSyncImmediate(dbPath)) return null;
  let config: DesktopConfig;
  try {
    config = readDesktopConfig(dbPath);
  } catch (err) {
    const why = err instanceof DesktopDbError ? err.message : String(err);
    console.log(chalk.yellow(`  Could not read the desktop app's jobs (${dbPath}): ${why}.`));
    return null;
  }
  const found = config.jobs.length + config.workflows.length;
  if (found === 0) return null;
  const what = `${config.jobs.length} job(s) and ${config.workflows.length} workflow(s)`;
  if (!cliPrompt.interactive()) {
    console.log(
      chalk.yellow(
        `  The desktop app of this user has ${what} (${dbPath}) — they are not taken over. ` +
          'To take them over: syncvault service install --migrate-desktop-jobs',
      ),
    );
    return null;
  }
  const answer = await cliPrompt.ask(
    `The desktop app of this user has ${what} (${dbPath}). Take them over into the service? [y/N] `,
  );
  return /^(y|yes|j|ja)$/i.test(answer.trim()) ? config : null;
}

/** How {@link foreignDbOnNetworkPath} looks at the disk (injected by specs). */
export interface DbLocationProbe {
  platform: NodeJS.Platform;
  /** The realpath of a drive root (`X:\`): UNC form for a mapped network drive. */
  driveRoot(root: string): Promise<string>;
  /** The policy's link walk (lstat + readlink, never following). */
  linkLeadsOntoShare(p: string): Promise<boolean>;
}

const nodeDbLocationProbe = (): DbLocationProbe => ({
  platform: process.platform,
  driveRoot: async (root) => (await import('node:fs')).promises.realpath(root),
  linkLeadsOntoShare: (p) => linkLeadsOntoShareAsync(p),
});

/**
 * R1: a UNC / device spelling, or a local path whose links lead onto a share.
 * Round 3, T3: a path on a MAPPED network drive too (the link walk skips
 * mapped drives — their links are the server's): the drive root is resolved
 * first, asynchronously. Fails closed: a drive root or link walk that cannot
 * be answered counts as a network path. Exported for specs.
 */
export async function foreignDbOnNetworkPath(
  raw: string,
  probe: DbLocationProbe = nodeDbLocationProbe(),
): Promise<boolean> {
  const p = raw.trim();
  if (p.startsWith('\\\\') || p.startsWith('//') || isNetworkPath(p)) return true;
  if (probe.platform !== 'win32') return false;
  const resolved = path.win32.resolve(p);
  if (resolved.startsWith('\\\\')) return true;
  try {
    if (/^[A-Za-z]:\\/.test(resolved)) {
      const root = await probe.driveRoot(`${resolved.charAt(0).toUpperCase()}:\\`);
      if (root.startsWith('\\\\')) return true;
    }
    return await probe.linkLeadsOntoShare(resolved);
  } catch {
    return true;
  }
}

/**
 * Round 3, T3: read an explicitly named app database without opening it by
 * path more than once. `onNetwork` is asked, one handle is opened, then
 * `onNetwork` is asked AGAIN and the path must still name the
 * opened file (same device + inode): a junction swapped in between the check
 * and the open is refused. The bytes are copied through that handle into a
 * private folder (the elevated administrator's own temp, `0600`), which is
 * what SQLite opens; the copy is removed afterwards. A `-wal` beside it is
 * copied the same way (an app that is running keeps recent changes there).
 * Exported for specs.
 */
export async function readDesktopDbCopy(
  dbPath: string,
  onNetwork: (p: string) => Promise<boolean>,
): Promise<DesktopConfig> {
  const fsp = (await import('node:fs')).promises;
  const os = await import('node:os');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'syncvault-migrate-'));
  try {
    const copy = path.join(dir, 'syncvault.db');
    const copyThroughHandle = async (from: string, to: string): Promise<boolean> => {
      const refusedNetwork = new Error(`${from} leads onto a network path — refused`);
      if (await onNetwork(from)) throw refusedNetwork;
      let handle: import('node:fs/promises').FileHandle;
      try {
        handle = await fsp.open(from, 'r');
      } catch (err) {
        const missing = err instanceof Error && 'code' in err && err.code === 'ENOENT';
        if (from !== dbPath && missing) return false;
        throw err;
      }
      try {
        const opened = await handle.stat();
        if (await onNetwork(from)) {
          throw new Error(`${from} leads onto a network path once opened — refused`);
        }
        const now = await fsp.stat(from);
        if (!opened.isFile() || now.dev !== opened.dev || now.ino !== opened.ino) {
          throw new Error(`${from} changed while it was being opened — refused`);
        }
        await fsp.writeFile(to, await handle.readFile(), { flag: 'wx', mode: 0o600 });
        return true;
      } finally {
        await handle.close();
      }
    };
    await copyThroughHandle(dbPath, copy);
    await copyThroughHandle(`${dbPath}-wal`, `${copy}-wal`);
    return { ...readDesktopConfig(copy), dbPath };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

/** `a` and `b` spelt alike (resolved; case-insensitive on Windows) — no I/O. */
function sameSpelling(a: string, b: string): boolean {
  const norm = (p: string): string =>
    process.platform === 'win32' ? path.win32.resolve(p).toLowerCase() : path.resolve(p);
  return norm(a) === norm(b);
}

/**
 * Security review on T3 (second pass): vetting an arbitrary folder chain kept
 * leaking (a stat before the vetting, create-child rights on the folder, a
 * planted `-wal`). A FOREIGN database is read ONLY from the administrators-
 * only import folder `<ProgramData>\SyncVault-import`, prepared by
 * `prepareAdminOnlyDir` before anything else is touched. Mutable only so
 * specs can stand in the machine.
 */
export interface ForeignImportDeps {
  /** The machine's ProgramData (known folder, never the user's env var). */
  programData: () => string;
  /** Creates / verifies the import folder: admin-only, no link, owner checked. Throws. */
  prepare: (dir: string) => void;
  /** Owner and reparse state of `file`; null when they cannot be read. */
  facts: (file: string) => Promise<{ adminOwned: boolean; reparsePoint: boolean } | null>;
  /** Path syntax of the machine. */
  win32: boolean;
}

export const foreignDbImport: ForeignImportDeps = {
  programData: () => machineProgramData(),
  prepare: (dir) => {
    if (process.platform === 'win32') {
      const deps = adminOnlyDirDeps();
      prepareAdminOnlyDir(dir, deps);
      // Like preparePairingDir, but refused instead of deleted: an entry an
      // unprivileged account made, or a link, was not placed by an administrator.
      const strangers = importFolderStrangers(dir, {
        list: (d) => readdirSyncImmediate(d).map((name) => path.win32.join(d, name)),
        isLink: deps.isLink,
        ownerOf: (p) => deps.securityOf(p)?.owner ?? null,
        readFailure: (p) => securityReadFailures.get(p) ?? null,
      });
      if (strangers.length > 0) {
        throw new Error(
          `it holds entries not placed by an administrator (links or other owners): ` +
            `${strangers.map((x) => shown(x)).join(', ')} — remove them`,
        );
      }
      return;
    }
    mkdirSyncImmediate(dir, { recursive: true, mode: 0o700 });
  },
  facts: importFileFacts,
  win32: process.platform === 'win32',
};

/**
 * Entries of the import folder that are links or not owned by SYSTEM /
 * Administrators (owner unreadable counts as foreign). Lists only.
 */
export function importFolderStrangers(
  dir: string,
  deps: {
    list: (dir: string) => string[];
    isLink: (p: string) => boolean;
    ownerOf: (p: string) => string | null;
    /** Why the last `ownerOf(p)` was null (`timeout`, …), when known. */
    readFailure?: (p: string) => string | null;
  },
): string[] {
  return deps.list(dir).filter((entry) => {
    if (deps.isLink(entry)) return true;
    const owner = deps.ownerOf(entry);
    // VM smoke before 0.12.0: unreadable (timeout) is not a stranger's entry.
    if (owner === null) throw new SecurityUnreadableError(entry, deps.readFailure?.(entry) ?? null);
    return !['S-1-5-18', 'S-1-5-32-544'].includes(owner);
  });
}

/** The import folder below {@link ForeignImportDeps.programData}. */
export function foreignDbImportDir(deps: ForeignImportDeps = foreignDbImport): string {
  const join = deps.win32 ? path.win32.join : path.posix.join;
  return join(deps.programData(), 'SyncVault-import');
}

/**
 * Lexical only, no I/O: true when `raw` is exactly `<importDir>\<name>.db` —
 * absolute, no UNC or device form, no `..` / `.` segment, no subfolder, a
 * plain file name (no stream, no wildcard, no control character, no trailing
 * dot or space).
 */
export function isForeignImportPath(raw: string, importDir: string, win32: boolean): boolean {
  const p = win32 ? raw.replace(/\//g, '\\') : raw;
  const sep = win32 ? '\\' : '/';
  if (win32 ? !/^[A-Za-z]:\\/.test(p) : !p.startsWith('/') || p.startsWith('//')) return false;
  const parts = p.split(sep);
  if (parts.some((x, i) => x === '..' || x === '.' || (x === '' && i > 0))) return false;
  const name = parts[parts.length - 1] ?? '';
  if (!/^[^\\/:*?"<>|]+\.db$/i.test(name) || /[. ]$/.test(name) || hasUnsafeChars(name)) {
    return false;
  }
  const folder = parts.slice(0, -1).join(sep);
  const want = (win32 ? path.win32.normalize(importDir) : path.posix.normalize(importDir)).replace(
    /[\\/]+$/,
    '',
  );
  return win32 ? folder.toLowerCase() === want.toLowerCase() : folder === want;
}

/**
 * Refuses (exit 1) a foreign database unless it is a closed, regular,
 * administrator-owned `.db` file directly in the import folder. A path
 * elsewhere is refused before it is touched at all.
 */
async function vetForeignImport(raw: string): Promise<void> {
  const deps = foreignDbImport;
  let importDir = '%ProgramData%\\SyncVault-import';
  let known = true;
  try {
    importDir = foreignDbImportDir(deps);
  } catch {
    known = false;
  }
  const refuse = (why: string): never => {
    console.error(
      chalk.red(
        `Refusing to read ${shown(raw)}: ${why} Copy the CLOSED database (no -wal / -shm file ` +
          `beside it) into the administrators-only folder ${importDir}\\ and run again with that ` +
          'path. Nothing was changed.',
      ),
    );
    process.exit(EXIT_ERROR);
  };
  if (!known) refuse('the ProgramData folder of this computer could not be determined.');
  if (!isForeignImportPath(raw, importDir, deps.win32)) {
    // Windows: our own folder, so the copy instruction works; the foreign
    // path is not touched.
    if (deps.win32) {
      try {
        deps.prepare(importDir);
      } catch {
        // Named anyway.
      }
    }
    refuse(
      'a database other than your own desktop app database is read only from the import ' +
        'folder — anywhere else (a user folder, a network path, a link) opening it could log ' +
        'this administrator on to another computer. For your own desktop app database pass ' +
        'no path: syncvault service install --migrate-desktop-jobs.',
    );
  }
  try {
    deps.prepare(importDir);
  } catch (err) {
    refuse(
      `the import folder could not be prepared as administrators-only (${
        err instanceof Error ? err.message : String(err)
      }).`,
    );
  }
  const facts = await deps.facts(raw);
  if (facts === null) refuse('it is missing or its owner could not be read.');
  else if (facts.reparsePoint) refuse('it is a link (reparse point).');
  else if (!facts.adminOwned) refuse('it is not owned by SYSTEM or Administrators.');
  const fsp = (await import('node:fs')).promises;
  for (const side of ['-wal', '-shm', '-journal']) {
    try {
      await fsp.lstat(`${raw}${side}`);
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') continue;
    }
    refuse(`a ${side} file lies beside it (the database is open or was not closed cleanly).`);
  }
}

export interface MachineProgramDataHost {
  platform: NodeJS.Platform;
  /** Never read for the folder (U6) — present so specs prove that. */
  env: NodeJS.ProcessEnv;
  /** `[Environment]::GetFolderPath('CommonApplicationData')`. */
  knownFolder: () => string;
  /** The real form of a drive root (a mapped network drive answers UNC). */
  driveRoot: (root: string) => string;
}

const nodeMachineProgramDataHost = (): MachineProgramDataHost => ({
  platform: process.platform,
  env: process.env,
  knownFolder: () =>
    execFileSync(
      windowsPowerShell(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Console]::Out.Write([Environment]::GetFolderPath('CommonApplicationData'))",
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 30_000 },
    ).trim(),
  driveRoot: (root) => realpathSyncImmediate.native(root),
});

/**
 * ProgramData, always asked from Windows (CSIDL_COMMON_APPDATA). Round 4, U6:
 * never `SV_MACHINE_DATA_DIR` or `%ProgramData%` — HKCU\Environment can set
 * either for the elevated administrator, and the import folder below it is
 * the one place a foreign database is trusted from. A known folder on a
 * mapped network drive is refused. Off Windows: the data dir's parent.
 * Exported for specs.
 */
export function machineProgramData(
  host: MachineProgramDataHost = nodeMachineProgramDataHost(),
): string {
  if (host.platform !== 'win32') return path.dirname(resolveDataDir());
  const out = host.knownFolder();
  if (!/^[A-Za-z]:\\/.test(out)) throw new Error('ProgramData could not be determined');
  const root = host.driveRoot(`${out.charAt(0).toUpperCase()}:\\`);
  if (root.startsWith('\\\\') || root.startsWith('//')) {
    throw new Error(`ProgramData (${shown(out)}) lies on a network drive — refused`);
  }
  return out;
}

/**
 * Windows: owner (read from an open handle that does not follow a reparse
 * point) and the ReparsePoint attribute; off Windows: lstat.
 */
async function importFileFacts(
  file: string,
): Promise<{ adminOwned: boolean; reparsePoint: boolean } | null> {
  if (process.platform !== 'win32') {
    try {
      const st = await (await import('node:fs')).promises.lstat(file);
      if (!st.isFile() && !st.isSymbolicLink()) return null;
      return {
        adminOwned: st.uid === 0 || st.uid === process.getuid?.(),
        reparsePoint: st.isSymbolicLink(),
      };
    } catch {
      return null;
    }
  }
  try {
    // A link is refused before anything that follows one runs.
    const st = await (await import('node:fs')).promises.lstat(file);
    if (st.isSymbolicLink()) return { adminOwned: false, reparsePoint: true };
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  try {
    const out = execFileSync(
      windowsPowerShell(),
      ['-NoProfile', '-NonInteractive', '-Command', importFileFactsScript()],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
        env: { ...process.env, [ACL_TARGET_ENV]: file },
      },
    );
    const attr = /^ATTR (\d+)$/m.exec(out)?.[1];
    if (attr === undefined) return null;
    // FILE_ATTRIBUTE_DIRECTORY 0x10, FILE_ATTRIBUTE_REPARSE_POINT 0x400.
    if ((Number(attr) & 0x400) !== 0) return { adminOwned: false, reparsePoint: true };
    if ((Number(attr) & 0x10) !== 0) return null;
    const owner = /^OWNER (S-[\d-]+)$/m.exec(out)?.[1];
    if (owner === undefined) return null;
    return {
      adminOwned: ['S-1-5-18', 'S-1-5-32-544'].includes(owner),
      reparsePoint: (Number(attr) & 0x400) !== 0,
    };
  } catch {
    return null;
  }
}

/**
 * In: `SV_ACL_TARGET`. Out: `ATTR <int>`, then `OWNER <sid>` unless the entry
 * is a reparse point. The attributes are read first and without following a
 * link (`File.GetAttributes`); `Get-Item` / `GetAccessControl`, which follow
 * one, run only for a non-reparse entry. Changes nothing.
 */
export function importFileFactsScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    `$a = [int][System.IO.File]::GetAttributes($env:${ACL_TARGET_ENV})`,
    "'ATTR ' + $a",
    'if ($a -band 0x400) { exit 0 }',
    `$i = Get-Item -LiteralPath $env:${ACL_TARGET_ENV} -Force`,
    "'OWNER ' + $i.GetAccessControl().GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
  ].join('; ');
}

/** `whoami /user` of this (elevated) prompt: the account that installs. */
function readInstallingUser(): { sid: string; name: string } | null {
  try {
    const out = String(
      execFileSync(system32Binary('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      }) ?? '',
    );
    const match = /"([^"]*)","(S-1-[\d-]+)"/.exec(out);
    if (match?.[1] === undefined || match[2] === undefined || !isUserSid(match[2])) return null;
    return { name: match[1], sid: match[2] };
  } catch {
    return null;
  }
}

/**
 * Before any token goes to the new service: does the listener prove it holds
 * it? Never exits — a failure only means the follow-up steps are skipped.
 */
async function verifyInstalledService(): Promise<boolean> {
  const token = await getAuthToken();
  if (token === undefined) {
    console.error(chalk.yellow('  Could not read the service token from its database.'));
    return false;
  }
  const clientId = process.env['SYNCVAULT_CLIENT_ID'] ?? 'master';
  const verdict = await verifyServiceIdentity(API_BASE, clientId, token);
  if (verdict === 'verified') {
    identityChecked = true;
    return true;
  }
  console.error(
    chalk.yellow(`  The program on port 7432 did not prove it is the new service (${verdict}).`),
  );
  return false;
}

/**
 * After the service runs: take the desktop app's jobs over (if chosen), grant
 * what the service account may get, pair the installing user, and print one
 * summary. Pairing problems never fail the install; an incomplete migration
 * does (review B3: {@link EXIT_INSTALL_INCOMPLETE}, after the pairing and the
 * summary) — entries not taken over, a migrated folder the service may not
 * use yet, a folder only its owner can grant, a failed step (review B5: the
 * migration reports, never exits). A partial migration must not read as a
 * complete one.
 */
async function afterInstall(ctx: {
  account: 'virtual' | 'localsystem';
  desktop: DesktopConfig | null;
  pair: boolean;
}): Promise<void> {
  const summary: string[] = [
    `Service:  running as ${ctx.account === 'virtual' ? SERVICE_ACCOUNT : 'LocalSystem'}`,
  ];
  let incomplete = false;
  const pairWanted = ctx.pair && ctx.account === 'virtual';
  const user = pairWanted ? readInstallingUser() : null;
  const apiOk =
    ctx.desktop !== null || (pairWanted && user !== null) ? await verifyInstalledService() : false;

  if (ctx.desktop !== null) {
    if (!apiOk) {
      incomplete = true;
      summary.push(
        'Migrated: nothing — the service could not be verified. Run "syncvault service install ' +
          '--migrate-desktop-jobs" again once it answers (names already there are skipped).',
      );
    } else {
      console.log(chalk.bold("Taking over the desktop app's jobs..."));
      let r: MigrationResult | null = null;
      try {
        r = await installSteps.migrate(ctx.desktop);
      } catch (err) {
        incomplete = true;
        summary.push(
          `Failed:   taking the desktop app's jobs over: ${err instanceof Error ? err.message : String(err)}. ` +
            'Run "syncvault service install --migrate-desktop-jobs" again (names already there ' +
            'are skipped).',
        );
      }
      if (r !== null) {
        const done = await migrationSummary(ctx.desktop, r, ctx.account);
        summary.push(...done.lines);
        if (done.incomplete) incomplete = true;
      }
    }
  }

  if (!ctx.pair) {
    summary.push('Paired:   nobody (--no-pair)');
  } else if (ctx.account !== 'virtual') {
    summary.push(
      'Paired:   nobody — the service runs as LocalSystem. Harden it first ' +
        '("syncvault service reconfigure"), then: syncvault service pair --user-sid <SID>',
    );
  } else if (user === null) {
    summary.push(
      'Paired:   nobody — the installing user could not be read (whoami). Pair by hand: ' +
        'syncvault service pair --user-sid <SID>  ("whoami /user" shows the SID)',
    );
  } else if (!apiOk) {
    summary.push(
      `Paired:   nobody — the service could not be verified. Pair by hand: ` +
        `syncvault service pair --user-sid ${user.sid}`,
    );
  } else {
    const code = await installSteps.pair(user.sid, user.name);
    summary.push(
      code === EXIT_SUCCESS
        ? `Paired:   ${user.name} (${user.sid}) — the account that ran this prompt`
        : `Paired:   nobody — pairing failed (exit ${code}). Run: ` +
            `syncvault service pair --user-sid ${user.sid}`,
    );
  }

  console.log('');
  console.log(chalk.bold('Summary'));
  for (const line of summary) console.log(`  ${line}`);
  if (incomplete) {
    console.error(
      chalk.yellow(
        'The service is installed and running, but not everything is set up — see the summary ' +
          `(exit ${EXIT_INSTALL_INCOMPLETE}).`,
      ),
    );
    process.exit(EXIT_INSTALL_INCOMPLETE);
  }
}

/**
 * The summary lines of a migration, after the grants for its folders, and
 * whether it left something the service cannot run yet (review B3/B4/B5).
 */
async function migrationSummary(
  desktop: DesktopConfig,
  r: MigrationResult,
  account: 'virtual' | 'localsystem',
): Promise<{ lines: string[]; incomplete: boolean }> {
  const skipped = r.jobs.skipped + r.workflows.skipped;
  const failed = r.jobs.failed + r.workflows.failed;
  const lines: string[] = [
    `Migrated: ${r.jobs.imported} job(s), ${r.workflows.imported} workflow(s)` +
      (skipped > 0 ? `; ${skipped} skipped (name already in the service)` : '') +
      (failed > 0 ? `; ${failed} FAILED (see above)` : ''),
    ...leftBehindLines(desktop).map((l) => `          ${l}`),
    '          The desktop app uses the service from now on (with the service installed it ' +
      'never runs its own jobs); its own list stays in its database, unused.',
  ];
  if (r.allowlistAdded.length > 0) {
    lines.push(`Allowed:  from the app's folder list: ${r.allowlistAdded.map(shown).join(', ')}`);
  }
  if (r.foldersAdded.length > 0) {
    lines.push(`Allowed:  job folders the app allowed: ${r.foldersAdded.map(shown).join(', ')}`);
  }
  // Review round 2 (R1): a foreign database allows and grants nothing
  // unless an interactive console confirmed the full list.
  let notAllowed = r.notAllowed;
  let foreignIncomplete = false;
  let rightsDone: { lines: string[]; incomplete: boolean } | null = null;
  if (desktop.foreign === true) {
    const step = await foreignMigrationStep(
      desktop.dbPath,
      r.pending ?? { roots: [], folders: [] },
      {
        previewGrants: async (folders) =>
          account === 'virtual'
            ? (
                await assessAndGrantFolders(await grantVetDeps(), {
                  dryRun: true,
                  extraFolders: folders,
                })
              ).wouldGrant
            : [],
        applyGrants: async (folders) => {
          rightsDone = await grantMigratedFolders(account, new Set(folders));
          return rightsDone;
        },
      },
    );
    lines.push(...step.lines.filter((l) => !(rightsDone?.lines.includes(l) ?? false)));
    foreignIncomplete = step.incomplete;
    notAllowed = notAllowed.filter(
      (f) => !step.allowed.some((root) => sameEntry(root, f) || isPathWithinRoot(f, root)),
    );
    // Nothing granted without the confirmation: the readiness is still said.
    rightsDone ??= await grantMigratedFolders(account, new Set());
  }
  if (r.allowlistRefused.length > 0) {
    lines.push(
      `          not taken over from the app's folder list (the service refuses them): ` +
        r.allowlistRefused.map(shown).join(', '),
    );
  }
  if (notAllowed.length > 0) {
    lines.push(
      'Folders:  not allowed for the service yet — the jobs fail until you run:',
      `          syncvault allow ${notAllowed.map(shown).join(' ')}`,
    );
  }
  for (const error of r.errors) {
    lines.push(
      `Failed:   ${error}. Run "syncvault service install --migrate-desktop-jobs" again ` +
        '(names already there are skipped).',
    );
  }
  const rights = rightsDone ?? (await grantMigratedFolders(account));
  lines.push(...rights.lines);
  const incomplete =
    failed > 0 ||
    notAllowed.length > 0 ||
    r.errors.length > 0 ||
    rights.incomplete ||
    foreignIncomplete;
  return { lines, incomplete };
}

/** What a foreign database asks for: allowlist entries and NTFS grants. */
export interface ForeignMigrationDeps {
  /**
   * The grants the service's folders would get (a dry run), the folders of
   * the foreign entries to switch on included (`folders`; they are off yet).
   */
  previewGrants(
    folders: readonly string[],
  ): Promise<ReadonlyArray<{ folder: string; right: string }>>;
  /** Grants exactly these folders; returns the summary lines. */
  applyGrants(folders: readonly string[]): Promise<{ lines: string[]; incomplete: boolean }>;
}

/**
 * Review round 2 (R1): a database that is not the installing user's own app
 * database vouches for nothing — anybody can hand an administrator one. Its
 * jobs and workflows are imported switched OFF (round 3, T1: a foreign
 * `delete` Sicherung on an already allowed folder would otherwise run). Its
 * allowlist entries, the folders of its entries, the NTFS grants they would
 * get and the entries to switch on are LISTED, every one, and applied only
 * after an interactive "y" — entries are switched on before the grants, which
 * count switched-on entries only (T2). Without a console, or with any other
 * answer, nothing is applied and the install is incomplete (exit
 * {@link EXIT_INSTALL_INCOMPLETE}); the summary names what was not done.
 * Security review S3: every string is printed through `shown`, and an item
 * holding a control or bidi character is refused outright (named, escaped,
 * never applied — not even after "y"). `allowed`: the entries actually added.
 */
export async function foreignMigrationStep(
  dbPath: string,
  pending: ForeignPending,
  deps: ForeignMigrationDeps,
): Promise<{ lines: string[]; incomplete: boolean; allowed: string[] }> {
  const toEnableAll = pending.enable ?? [];
  const refused: string[] = [];
  const keep = <T>(
    list: readonly T[],
    texts: (item: T) => string[],
    label: (item: T) => string,
  ): T[] =>
    list.filter((item) => {
      if (!texts(item).some(hasUnsafeChars)) return true;
      refused.push(label(item));
      return false;
    });
  const toEnable = keep(
    toEnableAll,
    (e) => [e.name, ...e.folders],
    (e) => `switch on ${e.kind} ${shown(e.name)} (${e.folders.map(shown).join(', ')})`,
  );
  // Round 4, U4: a refused entry is never switched on — its folders are
  // neither allowed (unless a kept entry uses them too) nor previewed for a grant.
  const refusedFolders = toEnableAll
    .filter((e) => !toEnable.includes(e))
    .flatMap((e) => e.folders)
    .filter((f) => !toEnable.some((e) => e.folders.some((k) => sameEntry(k, f))));
  const grantsAll = await deps.previewGrants(toEnable.flatMap((e) => e.folders));
  const roots = keep(
    pending.roots,
    (r) => [r],
    (r) => `allow ${shown(r)}`,
  );
  const folders = keep(
    pending.folders.filter((f) => !refusedFolders.some((r) => sameEntry(r, f))),
    (f) => [f],
    (f) => `allow ${shown(f)}`,
  );
  const grants = keep(
    grantsAll,
    (g) => [g.folder],
    (g) => `grant on ${shown(g.folder)}`,
  );
  const refusedLines =
    refused.length === 0
      ? []
      : [
          'Refused:  names holding control or direction characters (shown escaped), never ' +
            'applied — check that database:',
          ...refused.map((item) => `          refused: ${item}`),
        ];
  const items = [
    ...roots.map((r) => `allow (from its folder list): ${shown(r)}`),
    ...folders.map((f) => `allow (a folder of its jobs): ${shown(f)}`),
    ...toEnable.map((e) => `switch on ${e.kind} ${shown(e.name)}`),
    ...grants.map((g) => `grant ${g.right} to ${SERVICE_ACCOUNT} on ${shown(g.folder)}`),
  ];
  if (items.length === 0) {
    return { lines: refusedLines, incomplete: refused.length > 0, allowed: [] };
  }
  const interactive = cliPrompt.interactive();
  let confirmed = false;
  if (interactive) {
    console.log(
      chalk.yellow(
        `${shown(dbPath)} is not your own desktop app database. Its jobs and workflows were ` +
          'taken over switched OFF; before they can run it asks for:',
      ),
    );
    for (const item of items) console.log(`    ${item}`);
    for (const line of refusedLines) console.log(line);
    const answer = await cliPrompt.ask('Allow, switch on and grant ALL of the above? [y/N] ');
    confirmed = /^(y|yes|j|ja)$/i.test(answer.trim());
  }
  if (!confirmed) {
    return {
      lines: [
        `Not done: ${shown(dbPath)} is not this user's own app database, so nothing was allowed, ` +
          `switched on or granted (${interactive ? 'not confirmed' : 'no console to confirm it'}):`,
        ...items.map((item) => `          not done: ${item}`),
        ...refusedLines,
        '          Once you trust them: syncvault allow "<folder>", switch the entries on (app, ' +
          'syncvault job set <job> --enabled true or syncvault workflow set <workflow> ' +
          '--enabled true), then "syncvault service reconfigure" ' +
          'grants the folders.',
      ],
      incomplete: true,
      allowed: [],
    };
  }
  const lines: string[] = [...refusedLines];
  let incomplete = refused.length > 0;
  const allowed: string[] = [];
  const mode: ApiFetchMode = { exitOnUnreachable: false };
  const toAllow = [...roots, ...folders];
  if (toAllow.length > 0) {
    try {
      const now = await requestAllowedRoots(mode);
      const add = toAllow.filter((root) => !now.roots.some((r) => sameEntry(r, root)));
      if (add.length > 0) await requestPutAllowedRoots([...now.roots, ...add], mode);
      allowed.push(...toAllow);
      lines.push(`Allowed:  (confirmed) ${toAllow.map(shown).join(', ')}`);
    } catch (err) {
      incomplete = true;
      lines.push(
        `Failed:   allowing ${toAllow.map(shown).join(', ')}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  // T1: switched on before the grants — the grants count switched-on entries only.
  for (const entry of toEnable) {
    const res = await apiFetch(
      `/api/${entry.kind}s/${encodeURIComponent(entry.id)}`,
      { method: entry.kind === 'job' ? 'PUT' : 'PATCH', body: JSON.stringify({ enabled: true }) },
      mode,
    );
    if (res.error === undefined) {
      lines.push(`Enabled:  (confirmed) ${entry.kind} ${shown(entry.name)}`);
    } else {
      incomplete = true;
      lines.push(`Failed:   switching on ${entry.kind} ${shown(entry.name)}: ${res.error}`);
    }
  }
  if (grants.length > 0) {
    const done = await deps.applyGrants(grants.map((g) => g.folder));
    lines.push(...done.lines);
    if (done.incomplete) incomplete = true;
  }
  return { lines, incomplete, allowed };
}

/**
 * The folder rights the migrated jobs need: the same readiness check and
 * grants as `service reconfigure` (one implementation). As LocalSystem there
 * is nothing to grant yet — the hardening checks them.
 */
async function grantMigratedFolders(
  account: 'virtual' | 'localsystem',
  only?: ReadonlySet<string>,
): Promise<{ lines: string[]; incomplete: boolean }> {
  if (account !== 'virtual') {
    return {
      lines: [
        'Rights:   the service runs as LocalSystem; "syncvault service reconfigure" checks and ' +
          'grants the folders when it hardens the service.',
      ],
      incomplete: false,
    };
  }
  let readiness: FolderReadiness & { grantsMade: FolderGrant[] };
  try {
    readiness = await assessAndGrantFolders(
      await grantVetDeps(),
      only === undefined ? {} : { only },
    );
  } catch (err) {
    return {
      lines: [
        `Rights:   could not check the folders (${err instanceof Error ? err.message : String(err)}). ` +
          'Run "syncvault service reconfigure" to check them.',
      ],
      incomplete: true,
    };
  }
  const lines: string[] = [];
  const list = (label: string, folders: readonly string[]): void => {
    if (folders.length > 0) lines.push(`Rights:   ${label}: ${folders.map(shown).join(', ')}`);
  };
  // Review round 2 (R1): every grant made is named.
  for (const g of readiness.grantsMade) {
    lines.push(`Rights:   granted ${g.right} to ${SERVICE_ACCOUNT} on ${shown(g.folder)}`);
  }
  list('need a grant by their owner (SyncVault app, "Dienst härten")', readiness.needsUserGrant);
  list(NETWORK_SHARE_UNREGISTERED_TEXT, readiness.network);
  list(`${NETWORK_SHARE_READY_TEXT} (${NETWORK_SHARE_TEST_HINT})`, readiness.networkShares);
  list(SHARE_PASSWORD_AGAIN_TEXT, readiness.sharePasswordAgain);
  list('do not exist — create them or fix the job', readiness.missing);
  list(
    `subfolders with their own permissions, unreachable for ${SERVICE_ACCOUNT}`,
    readiness.protectedChildren,
  );
  list(
    'folders or subfolders whose permissions could not be read — try again',
    readiness.unchecked,
  );
  if (lines.length === 0) lines.push(`Rights:   ${SERVICE_ACCOUNT} can reach every job folder.`);
  // Review B3/B4: a folder only its owner can grant fails its jobs until then.
  return { lines, incomplete: readiness.needsUserGrant.length > 0 };
}

/**
 * Call `action()` on a node-windows service and resolve with the first of
 * `events` it emits; reject on `error`. node-windows reports through events
 * only, and registers listeners cumulatively — each call adds its own.
 *
 * Review 2026-11-12 #90: node-windows emits NOTHING when winsw writes to
 * stderr (it only logs "Error:"), and a pending promise lets the process exit
 * 0. After `serviceTiming.actionTimeoutMs` this rejects instead.
 */
/**
 * WP9 (field report): node-windows 1.0.0-beta.8 left a debug
 * `console.log({ loc: 'winsw.js ~line 77', xml, config })` in `winsw.js`, so
 * `service install` printed the whole service definition. Mute exactly that
 * call — an object whose `loc` names winsw.js — and let everything else
 * (node-windows' own error lines included) through. Returns the restore,
 * which leaves a console.log replaced in the meantime alone.
 */
export function muteWinswDebugLog(): () => void {
  const original = console.log;
  const filtered = (...args: unknown[]): void => {
    if (isWinswDebugLog(args)) return;
    original.apply(console, args);
  };
  console.log = filtered;
  return () => {
    if (console.log === filtered) console.log = original;
  };
}

function isWinswDebugLog(args: readonly unknown[]): boolean {
  const first = args[0];
  return (
    args.length === 1 &&
    typeof first === 'object' &&
    first !== null &&
    'loc' in first &&
    typeof first.loc === 'string' &&
    first.loc.startsWith('winsw.js')
  );
}

function runServiceAction<
  E extends 'install' | 'uninstall' | 'alreadyinstalled' | 'alreadyuninstalled',
>(
  svc: import('node-windows').Service,
  action: 'install' | 'uninstall',
  events: readonly E[],
): Promise<E> {
  return new Promise<E>((resolve, reject) => {
    let settled = false;
    // WP9: node-windows builds the winsw XML (and logs it) inside the action,
    // asynchronously — muted until the action has reported, whichever way.
    const restoreLog = muteWinswDebugLog();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      restoreLog();
      reject(new Error(`node-windows did not report a result for "${action}"`));
    }, serviceTiming.actionTimeoutMs);
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      restoreLog();
      fn();
    };
    for (const event of events) {
      svc.on(event, () => settle(() => resolve(event)));
    }
    svc.on('error', (err) =>
      settle(() => reject(err instanceof Error ? err : new Error(String(err)))),
    );
    try {
      svc[action]();
    } catch (err) {
      settle(() => reject(err instanceof Error ? err : new Error(String(err))));
    }
  });
}

/**
 * Poll the SCM until the service is running, it is definitively not there,
 * or `timeoutMs` passes. `unknown` (no PowerShell, access denied) ends the
 * wait at once: more polling cannot turn an unreadable state into an answer.
 * Exported for tests.
 */
export async function waitForServiceRunning(
  read: () => Promise<ScmState>,
  options: { timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<ScmState> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const sleep =
    options.sleep ?? ((ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms)));
  let waited = 0;
  for (;;) {
    const state = await read();
    if (state === 'running' || state === 'unknown' || state === 'not-installed') return state;
    if (waited >= timeoutMs) return state;
    await sleep(intervalMs);
    waited += intervalMs;
  }
}

/**
 * How long the CLI waits for the service lifecycle. Mutable only so the specs
 * can run the real install/reconfigure paths without real waits.
 */
export const serviceTiming = {
  /** SCM `running` after `net start`. */
  startTimeoutMs: 30_000,
  /** `/health` answering as the service, after the SCM said `running`. */
  healthTimeoutMs: 45_000,
  /** Must STILL be running and answering after this long. */
  stabilityMs: 10_000,
  /** SCM `Stopped` after `net stop`. */
  stopTimeoutMs: 30_000,
  /** node-windows reporting the result of install/uninstall (#90). */
  actionTimeoutMs: 60_000,
  intervalMs: 1_000,
};

export type ServiceConfirmation = { ok: true; scm: ScmState } | { ok: false; reason: string };

/**
 * F1 (review 2026-10-04): SCM `running` only means the winsw WRAPPER is up.
 * node-windows' wrapper.js restarts a dying service-main every few seconds,
 * so a service that crashes on every start (refused data dir, taken port,
 * missing log folder) stays `running` to the SCM — and install/reconfigure
 * reported success while the rollback never fired. Success now needs the
 * service ITSELF: `/health` answering as `mode: 'service'` (the desktop app
 * answers the same port with `mode: 'app'`), and still so after a stability
 * window long enough for a crash-restart cycle to show. Exported for tests.
 */
export async function confirmServiceHealthy(
  readScm: () => Promise<ScmState>,
  probeHealth: () => Promise<boolean>,
  options: {
    startTimeoutMs: number;
    healthTimeoutMs: number;
    stabilityMs: number;
    intervalMs: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<ServiceConfirmation> {
  const sleep =
    options.sleep ?? ((ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms)));
  const scm = await waitForServiceRunning(readScm, {
    timeoutMs: options.startTimeoutMs,
    intervalMs: options.intervalMs,
    sleep,
  });
  if (scm === 'stopped' || scm === 'not-installed') {
    return { ok: false, reason: `Windows reports the service as ${scm}` };
  }
  let healthy = await probeHealth();
  for (let waited = 0; !healthy && waited < options.healthTimeoutMs;) {
    await sleep(options.intervalMs);
    waited += options.intervalMs;
    if (scm !== 'unknown' && (await readScm()) !== 'running') {
      return { ok: false, reason: 'the service stopped while starting' };
    }
    healthy = await probeHealth();
  }
  if (!healthy) {
    return {
      ok: false,
      reason:
        'the service did not answer on its port (the Windows wrapper may be running while the ' +
        'service itself keeps crashing)',
    };
  }
  await sleep(options.stabilityMs);
  if (scm !== 'unknown' && (await readScm()) !== 'running') {
    return { ok: false, reason: 'the service stopped again shortly after starting' };
  }
  if (!(await probeHealth())) {
    return { ok: false, reason: 'the service stopped answering shortly after starting' };
  }
  return { ok: true, scm };
}

/**
 * A `/health` body from the service process started at or after `startedAt`.
 * Found in the Windows 11 VM: winsw's stop aborted half-way and left the OLD
 * service-main running on the port; every new start failed, yet /health kept
 * answering "ok, service" — from the orphan. Its `uptime` gives it away.
 * Exported for tests.
 */
export function isFreshServiceHealth(body: unknown, startedAt: number, now: number): boolean {
  if (body === null || typeof body !== 'object') return false;
  const { status, mode, uptime } = body as { status?: unknown; mode?: unknown; uptime?: unknown };
  if (status !== 'ok' || mode !== 'service' || typeof uptime !== 'number') return false;
  // 2 s for clock granularity between our timestamp and the process start.
  return now - uptime * 1_000 >= startedAt - 2_000;
}

/** `/health` answers as a service process started after `startedAt`. Never throws. */
async function probeServiceHealth(startedAt: number): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/health`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return false;
    return isFreshServiceHealth(await res.json(), startedAt, Date.now());
  } catch {
    return false;
  }
}

/**
 * Production wiring of {@link confirmServiceHealthy}. `startedAt` is taken
 * BEFORE the start command: only a process younger than that counts.
 */
function confirmRunningService(scmName: string, startedAt: number): Promise<ServiceConfirmation> {
  return confirmServiceHealthy(
    () => readScmState(scmName),
    () => probeServiceHealth(startedAt),
    serviceTiming,
  );
}

/**
 * Poll the SCM until the service is really `Stopped` (not `Stop Pending` —
 * `parseScmState` folds that into "stopped" because it no longer serves).
 * Exported for tests.
 */
export async function waitForServiceStopped(
  readRaw: () => string | null,
  options: { timeoutMs: number; intervalMs: number; sleep?: (ms: number) => Promise<void> },
): Promise<boolean> {
  const sleep =
    options.sleep ?? ((ms: number): Promise<void> => new Promise<void>((r) => setTimeout(r, ms)));
  for (let waited = 0; ; waited += options.intervalMs) {
    const raw = readRaw();
    if (raw === 'Stopped' || raw === '') return true;
    if (waited >= options.timeoutMs) return false;
    await sleep(options.intervalMs);
  }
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

  // Review 2026-11-12 #162: like the NSIS uninstaller (#190) — take the
  // service account's grant off every configured folder. A later install
  // computes the same SID and would regain them all silently. The list is
  // read now, while the winsw XML still names the data dir; the grants go
  // only once the SCM confirms the service is gone — a running sync keeps
  // its access, and a failed uninstall leaves a working service.
  const grantedFolders = process.platform === 'win32' ? await readGrantedFolders() : null;

  await useDirectElevation(nw);
  // Same options as install, so `_directory` (and therefore the daemon folder
  // this has to delete) resolves to the same place it was created in.
  const { service: svc } = createWindowsService(nw, windowsServiceOptions(scriptPath));

  // Review 2026-11-12 #90: node-windows' result is not the answer — it skips
  // ('alreadyuninstalled') whenever the wrapper FILES are gone, and says
  // nothing at all when winsw writes to stderr. The SCM decides.
  try {
    await runServiceAction(svc, 'uninstall', ['uninstall', 'alreadyuninstalled']);
  } catch (err) {
    console.error(
      chalk.yellow(`  node-windows: ${err instanceof Error ? err.message : String(err)}`),
    );
  }
  const scmName = WINDOWS_SERVICE_KEY;
  let deleted = false;
  if ((await readScmState(scmName)) !== 'not-installed') {
    deleted = true;
    // Still registered (or unreadable): remove it by its key. Judged by the
    // SCM afterwards, never by sc.exe's localized output.
    for (const args of [
      ['stop', scmName],
      ['delete', scmName],
    ]) {
      try {
        execFileSync(system32Binary('sc.exe'), args, { stdio: 'ignore', windowsHide: true });
      } catch {
        // Decided by the state below.
      }
    }
  }
  let after = await readScmState(scmName);
  // `sc stop` returns while the service is still STOP_PENDING, and `sc
  // delete` only marks a service that has not stopped yet: the SCM removes it
  // once it stops. Give that the stop timeout before calling it a failure.
  if (deleted) {
    const deadline = Date.now() + serviceTiming.stopTimeoutMs;
    while (after !== 'not-installed' && Date.now() < deadline) {
      await new Promise<void>((r) => setTimeout(r, serviceTiming.intervalMs));
      after = await readScmState(scmName);
    }
  }
  if (after === 'not-installed') {
    if (grantedFolders !== null) await revokeGrantsOn(grantedFolders);
    removePairingDir();
    console.log(chalk.green('Service uninstalled.'));
    return;
  }
  if (after === 'unknown') {
    console.error(
      chalk.red(
        `Could not confirm that the "${scmName}" service is gone. Check with ` +
          `"sc.exe query ${scmName}" from an Administrator PowerShell.`,
      ),
    );
  } else {
    console.error(
      chalk.red(
        `Uninstall failed: Windows still has a "${scmName}" service. If it is marked for ` +
          'deletion, restart Windows; otherwise run this command from an Administrator ' +
          'PowerShell.',
      ),
    );
  }
  process.exit(EXIT_ERROR);
}

/**
 * Run `cmd`, printing what it is for. Throws with the label on failure so the
 * caller can say WHICH step of an administrator's reconfigure failed.
 */
async function runPlanned(cmd: PlannedCommand): Promise<void> {
  const { execFileSync } = await import('node:child_process');
  try {
    execFileSync(cmd.file, cmd.args, {
      // Captured, so a failure says WHAT the tool answered (sc.exe's reason
      // for refusing an account change was invisible behind stdio: 'ignore').
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10 * 60_000,
      // Values such as the data dir travel as environment variables, never
      // spliced into a privileged script.
      ...(cmd.env === undefined ? {} : { env: { ...process.env, ...cmd.env } }),
    });
    console.log(chalk.gray(`  ✓ ${cmd.label}`));
  } catch (err) {
    const output = err as { stdout?: unknown; stderr?: unknown };
    const detail = [output.stdout, output.stderr]
      .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      .map((x) => x.trim())
      .join(' | ');
    const message = err instanceof Error ? (err.message.split('\n')[0] ?? '') : String(err);
    throw new Error(`${cmd.label}: ${message}${detail === '' ? '' : ` — ${detail}`}`, {
      cause: err,
    });
  }
}

/** WP10 10d: a UNC job folder on no registered share, or one without password. */
const NETWORK_SHARE_UNREGISTERED_TEXT =
  'network folder on no share registered with user and password — register the share in the ' +
  'SyncVault app (Settings › Folders & access › Network shares)';
/** WP10 10d: a UNC job folder below a share registered with credentials. */
const NETWORK_SHARE_READY_TEXT =
  'network share with stored user and password, reached as that user (no grant needed)';
/** Review A4: a share whose password another account protected (DPAPI). */
const SHARE_PASSWORD_AGAIN_TEXT =
  'network share whose password was saved under another Windows account — enter the password ' +
  'again after the switch (SyncVault app: Settings › Folders & access › Network shares); until ' +
  'then its runs fail with NETWORK_SHARE_SECRET_UNREADABLE';
const NETWORK_SHARE_TEST_HINT =
  'Not checked here — the password is readable only by the service. Check it in the SyncVault ' +
  'app: Settings › Folders & access › Network shares › "Verbindung testen" (Test connection).';

const GRANT_REFUSAL_TEXT: Record<GrantRefusal, string> = {
  'not-absolute': 'not an absolute local path',
  protected: 'is a protected system location',
  missing: 'does not exist',
  'not-a-folder': 'is not a folder',
  link: 'is a symbolic link or junction',
  'link-in-path': 'passes through a symbolic link or junction',
  'user-owned':
    "belongs to a standard user — that user's SyncVault app grants it, without administrator rights",
  'security-unreadable': 'its permissions could not be read — try again',
  'network-share':
    'is on a network share — no NTFS permission is granted on the NAS from here; register the ' +
    'share with its user and password in the SyncVault app (Settings › Folders & access › ' +
    'Network shares)',
};

/** Owner SID of `p`, via the same Get-Acl report the service uses. */
function readOwnerSid(p: string): string | null {
  return readSecurity(p)?.owner ?? null;
}

/** Why the last {@link readSecurity} of a path failed (0.12.0 VM smoke). */
const securityReadFailures = new Map<string, string>();

/**
 * Owner + ACEs of `p` via the Get-Acl report the service also uses — 90 s,
 * one retry on a timeout (`readAclReportRetrying`), else null (fail closed).
 */
function readSecurity(p: string): AclReport | null {
  const { report, failure } = readAclReportRetrying((timeout) =>
    execFileSync(
      windowsPowerShell(),
      ['-NoProfile', '-NonInteractive', '-Command', aclReportScript()],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout,
        env: { ...process.env, [ACL_TARGET_ENV]: p },
      },
    ),
  );
  if (failure === null) securityReadFailures.delete(p);
  else securityReadFailures.set(p, failure);
  return report;
}

/**
 * Review 2026-11-12 #93: the protected subfolders below `folder`, read with
 * this prompt's rights by one PowerShell walk (the path goes in as an
 * environment variable). A walk that fails is reported as incomplete.
 */
function readSubfolderReport(folder: string): SubfolderReport {
  try {
    const out = execFileSync(
      windowsPowerShell(),
      ['-NoProfile', '-NonInteractive', '-Command', protectedSubfolderScript()],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, [ACL_TARGET_ENV]: folder },
      },
    );
    return parseSubfolderReport(String(out ?? ''));
  } catch {
    return { protectedDirs: [], unchecked: [], unlisted: [], incomplete: true };
  }
}

/** Real filesystem + path policy for `vetFolderForGrant`. */
function grantVetDeps(): Promise<GrantVetDeps> {
  return Promise.resolve(grantVetDepsNow());
}

/** {@link grantVetDeps}, synchronously. */
function grantVetDepsNow(): GrantVetDeps {
  return {
    securityOf: readSecurity,
    securityFailure: (p) => securityReadFailures.get(p) ?? null,
    policyAllows: (p) => {
      try {
        resolveSafePath(p);
        return true;
      } catch {
        return false;
      }
    },
    lstat: (p) => {
      try {
        return lstatSyncImmediate(p);
      } catch {
        return null;
      }
    },
    realpath: (p) => {
      try {
        return realpathSyncImmediate.native(p);
      } catch {
        return null;
      }
    },
  };
}

/** The real filesystem for the winsw log helpers (one level per mkdir). */
const winswLogFs = {
  exists: existsSyncImmediate,
  isLink: (p: string): boolean => lstatSyncImmediate(p).isSymbolicLink(),
  mkdir: (p: string): void => {
    mkdirSyncImmediate(p);
  },
  read: (p: string): string => readFileSyncImmediate(p, 'utf8'),
  write: (p: string, content: string): void => writeFileSyncImmediate(p, content, 'utf8'),
  securityOf: readSecurity,
  securityFailure: (p: string): string | null => securityReadFailures.get(p) ?? null,
};

/**
 * Point an installed service's winsw logs into the data dir (installs from
 * before the virtual account logged next to the wrapper, in Program Files).
 */
function pointWinswLogsAt(daemonDir: string, logDir: string): { restore: () => void } | null {
  const result = pointWinswLogs({ daemonDir, logDir, fs: winswLogFs });
  if (result !== null) console.log(chalk.gray(`  ✓ service logs → ${logDir}`));
  return result;
}

/**
 * F2: create `<data>\logs\winsw` — every registration names it as winsw's
 * `<logpath>`, and winsw refuses to start when it does not exist. Same
 * one-level-at-a-time checks as `pointWinswLogs`.
 */
function ensureWinswLogDirAt(dataDir: string): void {
  ensureWinswLogDir({ logDir: winswLogDir(dataDir), fs: winswLogFs });
}

/**
 * Round 3, T2: ` WHERE enabled = 1` for `table` — or nothing for a table
 * without the column (every SyncVault schema has it; hand-made test DBs may
 * not), where every row counts as switched on.
 */
function switchedOnFilter(
  db: import('better-sqlite3').Database,
  table: 'jobs' | 'workflows',
): string {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  const has = columns.some((c) => isRecord(c) && c['name'] === 'enabled');
  return has ? ' WHERE enabled = 1' : '';
}

/**
 * Folders existing jobs, workflows and the allowlist use — read from the
 * service DB. Round 3, T2: `enabled` (the default, for every assessment and
 * grant) reads switched-on entries only — an unconfirmed foreign entry is
 * imported switched off and gets no grant. `all` is for the uninstall's
 * revoke: a folder granted while its job was on must lose its ACE too.
 * Exported for specs.
 */
export async function readConfiguredFolders(
  dbPath: string = getDbPath(),
  scope: 'enabled' | 'all' = 'enabled',
): Promise<string[]> {
  const { existsSync } = await import('node:fs');
  if (!existsSync(dbPath)) return [];
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const where = (table: 'jobs' | 'workflows'): string =>
      scope === 'enabled' ? switchedOnFilter(db, table) : '';
    const jobs = (
      db.prepare(`SELECT source, destination FROM jobs${where('jobs')}`).all() as Array<{
        source: string;
        destination: string;
      }>
    ).flatMap((r) => [r.source, r.destination]);
    const workflows = (
      db.prepare(`SELECT steps_json FROM workflows${where('workflows')}`).all() as Array<{
        steps_json: string;
      }>
    ).map((r) => r.steps_json);
    const row = db
      .prepare("SELECT value FROM settings WHERE key = 'file_path_allowed_roots'")
      .get() as { value: string } | undefined;
    const folders = collectConfiguredFolders({
      jobs,
      workflows,
      allowedRoots: row?.value ?? null,
    });
    // Review 2026-11-12 #92: the work folder for packed Sicherungen is a
    // folder the service writes, too. Unset means `<data>\staging`, which the
    // data-dir lock already covers.
    const staging = readStoredStagingDir(db);
    if (staging !== null) folders.push(staging);
    return folders;
  } finally {
    db.close();
  }
}

/**
 * WP10 10d: the registered network shares of the service DB — root and
 * whether user AND password are stored. The password itself is never read
 * (DPAPI-protected for the service's own account: this elevated prompt
 * could not decrypt it). No table (an older schema) or no DB: none.
 */
async function readRegisteredShares(dbPath: string = getDbPath()): Promise<RegisteredShareInfo[]> {
  const { existsSync } = await import('node:fs');
  if (!existsSync(dbPath)) return [];
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    // Review A4: `secret_scope` (schema 19) — the account whose DPAPI scope
    // protected the password. An older schema has no column: unknown.
    const hasScope = (
      db.prepare('PRAGMA table_info(network_shares)').all() as Array<{ name: unknown }>
    ).some((c) => c.name === 'secret_scope');
    const rows = db
      .prepare(
        `SELECT unc_root, username, secret_blob IS NOT NULL AS has_secret, ${
          hasScope ? 'secret_scope' : 'NULL'
        } AS secret_scope FROM network_shares`,
      )
      .all() as Array<{
      unc_root: unknown;
      username: unknown;
      has_secret: unknown;
      secret_scope: unknown;
    }>;
    return rows
      .filter(
        (
          r,
        ): r is {
          unc_root: string;
          username: unknown;
          has_secret: unknown;
          secret_scope: unknown;
        } => typeof r.unc_root === 'string',
      )
      .map((r) => ({
        uncRoot: r.unc_root,
        hasCredentials:
          typeof r.username === 'string' && r.username !== '' && Number(r.has_secret) === 1,
        secretScope: typeof r.secret_scope === 'string' ? r.secret_scope : null,
      }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * Field feedback 2026-12 #8: the right each job/workflow folder needs, from
 * the service DB (`folderRights`). Empty — every folder Modify — when there
 * is no database or its jobs carry no type (an older schema): unsure means
 * Modify.
 */
/** Round 3, T2: the rights switched-on entries need (a switched-off one raises none). */
/**
 * The right each folder of the service's SWITCHED-ON entries needs (T2).
 * Round 4, U5: `{ all: true }` reads every entry — for the `--read-only`
 * refusal, which must also see a writer that is off for now.
 */
export async function readFolderRights(
  dbPath: string = getDbPath(),
  opts: { all?: boolean } = {},
): Promise<FolderRights> {
  const { existsSync } = await import('node:fs');
  if (!existsSync(dbPath)) return new Map();
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    let jobs: unknown[];
    try {
      jobs = db
        .prepare(
          `SELECT type, source, destination FROM jobs${opts.all === true ? '' : switchedOnFilter(db, 'jobs')}`,
        )
        .all();
    } catch {
      return new Map();
    }
    const workflows = (
      db
        .prepare(
          `SELECT steps_json FROM workflows${opts.all === true ? '' : switchedOnFilter(db, 'workflows')}`,
        )
        .all() as Array<{
        steps_json: string;
      }>
    ).map((r) => r.steps_json);
    return folderRights({ jobs, workflows });
  } finally {
    db.close();
  }
}

/** The stored work folder for packed Sicherungen, or null when unset (#92). */
function readStoredStagingDir(db: import('better-sqlite3').Database): string | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'backup_staging_dir'").get() as
    { value: string } | undefined;
  const value = row?.value.trim() ?? '';
  return value === '' ? null : value;
}

/** {@link readStoredStagingDir} from the service DB (default `getDbPath()`). */
async function storedStagingDir(dbPath: string = getDbPath()): Promise<string | null> {
  if (!existsSyncImmediate(dbPath)) return null;
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return readStoredStagingDir(db);
  } finally {
    db.close();
  }
}

const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';

/**
 * Review 2026-11-12 #92: SyncVault's locked folder below a custom work folder
 * (`<work>\SyncVault`) was created by the service as LocalSystem with
 * inheritance removed: SYSTEM and Administrators only. The virtual account
 * cannot change that itself, so every packed Sicherung would fail after the
 * switch. Grant it here — explicitly, `/L`, never `/T` — and only when an
 * elevated grant cannot cross a privilege boundary (security follow-up):
 * the stored work folder is absolute, the work folder AND the locked folder
 * pass {@link vetFolderForGrant} (policy, no link on the path, an ancestor
 * chain only SYSTEM / Administrators / TrustedInstaller can change), and the
 * locked folder's ACL BEFORE the grant holds nobody but SYSTEM,
 * Administrators and the service account. The same is verified afterwards;
 * a failed check takes the grant back. Anything else blocks the switch.
 * Returns the folder that blocks, else null.
 */
async function regrantStagingLockFolder(workDir: string): Promise<string | null> {
  // A relative value would resolve against the elevated prompt's folder
  // (System32) — never something the user chose.
  if (!path.isAbsolute(workDir)) {
    console.error(
      chalk.yellow(
        `  ! the work folder for archives is not a full path: ${workDir} — choose it again in the app, or clear it`,
      ),
    );
    return workDir;
  }
  const lock = path.join(workDir, 'SyncVault');
  let isLink: boolean;
  let isDir: boolean;
  try {
    const st = lstatSyncImmediate(lock);
    isLink = st.isSymbolicLink();
    isDir = st.isDirectory();
  } catch {
    return null; // Not there yet: the service creates it under its own account.
  }
  const deps = grantVetDepsNow();
  // The work folder first: whoever can change it (or an ancestor) can swap
  // it for a junction between this check and icacls.
  const workRefusal = vetFolderForGrant(workDir, deps);
  if (workRefusal !== null) {
    console.error(
      chalk.yellow(
        `  ! the work folder for archives cannot be prepared by an administrator (${workRefusal}): ` +
          `${workDir} — choose a work folder only administrators can change, or clear it in the app`,
      ),
    );
    return workDir;
  }
  const before = isLink || !isDir ? null : readSecurity(lock);
  const owner = before?.owner ?? null;
  if (owner !== SYSTEM_SID && owner !== ADMINISTRATORS_SID) {
    console.error(
      chalk.yellow(
        `  ! the work folder for archives holds a "SyncVault" folder that is not SyncVault's ` +
          `own (a link, or owned by ${owner ?? 'someone else'}); delete it, then run this again: ${lock}`,
      ),
    );
    return lock;
  }
  // The owner check sees only the last component; the whole chain is
  // vetted like any other elevated grant.
  const refusal = vetFolderForGrant(lock, deps);
  if (refusal !== null) {
    console.error(
      chalk.yellow(
        `  ! the work folder for archives cannot be prepared by an administrator (${refusal}): ` +
          `${lock} — choose a work folder only administrators can change, or clear it in the app`,
      ),
    );
    return lock;
  }
  const sid = serviceSid();
  const privateTo = (acl: AclReport): boolean =>
    acl.aces.every(
      (ace) => ace.sid === sid || ace.sid === SYSTEM_SID || ace.sid === ADMINISTRATORS_SID,
    );
  if (before === null || !privateTo(before)) {
    console.error(
      chalk.yellow(
        `  ! the work folder for archives holds a "SyncVault" folder that others can reach; ` +
          `delete it, then run this again: ${lock}`,
      ),
    );
    return lock;
  }
  try {
    await runPlanned({
      label: `access to ${lock} (work folder for archives)`,
      file: system32Binary('icacls.exe'),
      args: grantServiceAccessArgs(lock),
    });
  } catch (err) {
    console.error(chalk.red(`  ✗ ${err instanceof Error ? err.message : String(err)}`));
    return lock;
  }
  const after = readSecurity(lock);
  const verified =
    after !== null &&
    (after.owner === SYSTEM_SID || after.owner === ADMINISTRATORS_SID) &&
    after.aces.some((ace) => ace.sid === sid && grantsModify(ace)) &&
    privateTo(after);
  if (!verified) {
    console.error(
      chalk.yellow(`  ! the work folder for archives is not private to the service: ${lock}`),
    );
    // The switch is blocked; the grant just added must not outlive it.
    try {
      await runPlanned({
        label: `remove the access to ${lock} again`,
        file: system32Binary('icacls.exe'),
        args: revokeServiceAccessArgs(lock, sid),
      });
    } catch (err) {
      console.error(chalk.red(`  ✗ ${err instanceof Error ? err.message : String(err)}`));
    }
    return lock;
  }
  return null;
}

/**
 * `syncvault service reconfigure` — move the service to its virtual account
 * (SEC-6). Elevated. Also run by `service install`. NOT run by the installer:
 * an update leaves an existing service on its account (owner decision
 * 2026-10-03); the app offers the switch ("Dienst härten").
 */
/**
 * Phase 2 of `reconfigure`, also run by `service install` after it took over
 * the desktop app's jobs (WP7): which folders of the service's jobs and
 * workflows can the service account not reach yet? Grants what this
 * administrator may grant (vetted, admin-owned chain; RX or Modify by role)
 * and names the rest. Throws {@link JobConfigReadError} when the job
 * configuration cannot be read.
 */
/** One NTFS grant for the service account: made, or (dry run) planned. */
interface FolderGrant {
  folder: string;
  right: string;
}

async function assessAndGrantFolders(
  vet: GrantVetDeps,
  // Review round 2 (R1): `only` grants just these folders (what an operator
  // confirmed); `dryRun` grants nothing and names what it would grant —
  // `extraFolders` (dry run only) are assessed as if configured (round 3, T1:
  // the folders of foreign entries that are still switched off).
  opts: { only?: ReadonlySet<string>; dryRun?: boolean; extraFolders?: readonly string[] } = {},
): Promise<FolderReadiness & { grantsMade: FolderGrant[]; wouldGrant: FolderGrant[] }> {
  let configured: string[];
  try {
    configured = await readConfiguredFolders();
  } catch (err) {
    throw new JobConfigReadError(err);
  }
  if (opts.dryRun === true && opts.extraFolders !== undefined) {
    configured = [...configured, ...opts.extraFolders];
  }
  // Field feedback 2026-12 #8: a folder every job only reads gets RX.
  let rights: FolderRights;
  try {
    rights = await readFolderRights();
  } catch {
    rights = new Map();
  }
  // WP10 10d: folders below a share registered with credentials are ready.
  let shares: RegisteredShareInfo[];
  try {
    shares = await readRegisteredShares();
  } catch {
    shares = [];
  }
  const result = classifyFolders(configured, vet, serviceSid(), rights, shares);
  const grantsMade: FolderGrant[] = [];
  const wouldGrant: FolderGrant[] = result.grantable.map((folder) => ({
    folder,
    right: RIGHT_LABEL[rightFor(folder, rights)],
  }));
  if (opts.dryRun === true) return { ...result, grantsMade, wouldGrant };
  const skipped: string[] = [];
  for (const folder of result.grantable) {
    if (opts.only !== undefined && !opts.only.has(folder)) {
      skipped.push(folder);
      continue;
    }
    const right = rightFor(folder, rights);
    try {
      await runPlanned({
        label: `${RIGHT_LABEL[right]} access to ${folder}`,
        file: system32Binary('icacls.exe'),
        args: grantServiceAccessArgs(folder, serviceSid(), right),
      });
      grantsMade.push({ folder, right: RIGHT_LABEL[right] });
    } catch (err) {
      result.needsUserGrant.push(folder);
      console.error(chalk.red(`  ✗ ${err instanceof Error ? err.message : String(err)}`));
    }
  }
  // Not granted (not confirmed): neither reachable nor assessed below.
  result.grantable = result.grantable.filter((f) => !skipped.includes(f));
  // Review 2026-11-12 #93: the grant above reaches every subfolder that
  // inherits — not one with inheritance turned off. Walk each reachable
  // folder (read-only, links never entered, bounded) and name what the
  // account still could not read. Nothing is granted here: opening a
  // deliberately restricted folder (Lohn, Buchhaltung) is the owner's call.
  const granted = new Set(result.needsUserGrant);
  for (const folder of [...result.granted, ...result.grantable]) {
    if (granted.has(folder)) continue;
    const found = assessSubfolders(readSubfolderReport(folder));
    result.protectedChildren.push(...found.unreachable);
    result.unchecked.push(...found.unchecked);
    result.notFullyChecked.push(...found.unlisted);
    if (found.incomplete) result.notFullyChecked.push(folder);
  }
  // #92: SyncVault's own locked folder below a custom work folder.
  const staging = await storedStagingDir();
  const stagingBlocked =
    staging !== null &&
    [...result.needsUserGrant, ...result.network, ...result.missing].includes(staging);
  // A work folder that already blocks the switch is not prepared further.
  if (staging !== null && !stagingBlocked) {
    const blocking = await regrantStagingLockFolder(staging);
    if (blocking !== null) result.needsUserGrant.push(blocking);
  }
  return {
    ...result,
    grantsMade,
    wouldGrant: wouldGrant.filter((g) => !skipped.includes(g.folder)),
  };
}

interface ReconfigureOptions {
  /** Switch even if job folders would stop working (the readiness gate). */
  force?: boolean;
  /**
   * Follow-up of #89: switch away from a custom service account. `reconfigure
   * --force` sets both; `install --force` only this one, so the readiness
   * gate still keeps an install on LocalSystem while folders are not ready.
   */
  replaceAccount?: boolean;
  fromInstall?: boolean;
  /**
   * What the service ran as BEFORE `service install` re-registered it
   * (node-windows registers as LocalSystem). Read by the caller, because the
   * re-registration has already erased it by the time this runs (F6).
   */
  previousAccount?: { kind: ServiceAccountKind; startName: string };
}

async function reconfigureService(
  opts: ReconfigureOptions = {},
): Promise<'switched' | 'switched-running' | 'not-ready'> {
  if (process.platform !== 'win32') {
    console.error(chalk.red('Only the Windows Service has a service account.'));
    process.exit(EXIT_ERROR);
  }
  const { lstatSync, readdirSync, realpathSync, existsSync } = await import('node:fs');
  const scmName = WINDOWS_SERVICE_KEY;
  const daemonRoot = resolveServiceDaemonRoot(resolveServiceMainPath());
  const daemonDir = daemonRoot === null ? null : path.join(daemonRoot, 'daemon');
  const dataDir = resolveDataDir();
  // F11: prepare the directory the SERVICE uses. Its XML names it (or the
  // default); an administrator's prompt with a different SYNCVAULT_DATA_DIR
  // would otherwise lock down one directory and switch a service that runs
  // on another.
  const serviceDir = daemonDir === null ? null : dataDirOfInstalledService(daemonDir);
  if (serviceDir !== null && serviceDir.toLowerCase() !== path.resolve(dataDir).toLowerCase()) {
    console.error(
      chalk.red(
        `Refusing: this prompt's data directory (${dataDir}) is not the one the installed ` +
          `service uses (${serviceDir}). Unset SYNCVAULT_DATA_DIR here, or reinstall the ` +
          'service with it set ("syncvault service install").',
      ),
    );
    process.exit(EXIT_ERROR);
  }
  // F5: what the service runs as NOW, so a rollback goes back to it.
  // #89: from `service install`, read by the caller before the
  // re-registration erased it — with its name, for every message below.
  const previous = opts.previousAccount ?? readServiceAccount(scmName);
  // Before ANY change — no directory, no ACL, no stop (#187).
  if (previous.kind === 'unknown') refuseUnknownAccount();
  // #94: a custom account is kept unless --force (its password is lost).
  if (previous.kind === 'other' && opts.force !== true && opts.replaceAccount !== true) {
    refuseCustomAccount(previous.startName, 'reconfigure');
  }
  if (previous.kind === 'not-installed' && opts.fromInstall !== true) {
    console.error(
      chalk.red('The SyncVault service is not installed. Run "syncvault service install".'),
    );
    process.exit(EXIT_ERROR);
  }
  // F6: a service that already ran as the virtual account is never handed
  // back to LocalSystem because a folder is not ready — those folders did not
  // work before either.
  const keepVirtual = previous.kind === 'virtual';

  const sc = system32Binary('sc.exe');
  // Review 2026-11-12 #88: every early stop below leaves a SAFE registration
  // when `service install` called this — never a LocalSystem service that
  // starts by itself at the next boot.
  const abort = async (): Promise<never> => {
    if (opts.fromInstall === true) await leaveInstallSafe(sc, previous);
    process.exit(EXIT_ERROR);
  };

  /** Phases 1 and 2. Prints its own refusal and throws {@link ReconfigureStop}. */
  const prepare = async (): Promise<FolderReadiness> => {
    // #62: nothing privileged happens below a parent a user could swap.
    if (!dataDirAncestorsSafe(dataDir)) throw new ReconfigureStop();
    // H3: a missing data dir is CREATED with its protected ACL in one call —
    // mkdirSync would leave it, for the seconds until the Set-Acl, open to
    // ProgramData's "Users may create" and to a planted syncvault.db.
    if (!existsSync(dataDir)) {
      await runPlanned({
        label: `create ${dataDir} (protected)`,
        file: windowsPowerShell(),
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          createProtectedDirectoryScript([serviceSid()]),
        ],
        env: { SV_DIR: dataDir },
      });
    }
    // The Set-Acl below runs as an administrator. A directory that is a link,
    // passes through one, or was created (and can therefore be swapped) by a
    // standard user would let that user aim it at any directory on the volume.
    // Fix run 5: re-vetted right before EVERY privileged write below — the
    // chain exists now, so a missing ancestor, a link anywhere above, an
    // ancestor a user could replace, or a data dir that is a link refuses.
    const assertChainUnchanged = (): void => {
      if (!dataDirAncestorsSafe(dataDir, { requireExisting: true })) throw new ReconfigureStop();
      const real = realpathSync.native(dataDir);
      if (
        lstatSync(dataDir).isSymbolicLink() ||
        real.toLowerCase() !== path.resolve(dataDir).toLowerCase()
      ) {
        console.error(
          chalk.red(`Refusing: ${dataDir} is, or passes through, a symbolic link or junction.`),
        );
        throw new ReconfigureStop();
      }
    };
    assertChainUnchanged();
    const owner = readOwnerSid(dataDir);
    if (owner !== 'S-1-5-18' && owner !== 'S-1-5-32-544') {
      console.error(
        chalk.red(
          `Refusing: ${dataDir} is owned by ${owner ?? 'an unreadable owner'}, not by SYSTEM or ` +
            'Administrators. Delete it if it is not yours, or take ownership first ' +
            `(icacls "${dataDir}" /setowner *S-1-5-32-544 /T /C /L).`,
        ),
      );
      throw new ReconfigureStop();
    }

    // Phase 1 — repair and lock the data dir FIRST (M10): a 0.10.0 install's
    // database can carry an empty DACL that even an administrator cannot open,
    // so it is only read after this. Also reduces an older FullControl grant of
    // the service SID to Modify (F9).
    const vet = await grantVetDeps();
    // Review 2026-11-12 #64 / fix run 5: the re-own + reset walks run on
    // EVERY reconfigure (see below); reconfigure trusts no marker.
    const marker = path.join(dataDir, VIRTUAL_TREE_RESET_MARKER);
    // Lock-down first, walks after: planned without the marker, the plan is
    // [lock-down, …walks]; the walks run only if the dir has entries then.
    const [lockDown, ...walks] = planReconfigure({
      dataDir,
      folders: [],
      dataDirHasChildren: true,
      treeHardened: false,
      sc,
      icacls: system32Binary('icacls.exe'),
      powershell: windowsPowerShell(),
    });
    try {
      if (lockDown !== undefined) {
        assertChainUnchanged();
        await runPlanned(lockDown);
      }
      // Fix run 5 (security review): reconfigure ALWAYS walks. A marker
      // proves only that a walk ran once — not that no user-owned entry sits
      // deeper in the tree (a top-level owner scan cannot see that). This is
      // a rare, elevated, one-time operation; the cost of the walk does not
      // matter. The marker is still written, but nothing here trusts it.
      const dataDirHasChildren = readdirSync(dataDir).length > 0;
      if (dataDirHasChildren) {
        for (const cmd of walks) {
          assertChainUnchanged();
          await runPlanned(cmd);
        }
        assertChainUnchanged();
        // Like service-main: never through an existing entry — a link is
        // refused, a stale (untrusted) marker replaced, ours created exclusively.
        let stale = false;
        try {
          if (lstatSync(marker).isSymbolicLink()) {
            throw new Error(`${marker} is a symbolic link or junction`);
          }
          stale = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        if (stale) unlinkSyncImmediate(marker);
        writeFileSyncImmediate(marker, `${new Date().toISOString()}\n`, { flag: 'wx' });
      }
    } catch (err) {
      if (err instanceof ReconfigureStop) throw err;
      console.error(
        chalk.red(`Reconfigure failed: ${err instanceof Error ? err.message : String(err)}`),
      );
      console.error(chalk.gray('  Tip: run this command from an Administrator PowerShell.'));
      throw new ReconfigureStop();
    }

    // Phase 2 — which job folders would the account still be unable to reach?
    try {
      return await assessAndGrantFolders(vet);
    } catch (err) {
      if (!(err instanceof JobConfigReadError)) throw err;
      console.error(chalk.red(err.message));
      throw new ReconfigureStop();
    }
  };

  let readiness: FolderReadiness;
  try {
    readiness = await prepare();
  } catch (err) {
    if (!(err instanceof ReconfigureStop)) {
      console.error(
        chalk.red(`Reconfigure failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    return abort();
  }
  // Owner decision 2026-10-03: switch only when nothing would break. Jobs on
  // folders the account cannot reach, or on network shares that are not
  // registered with user and password, would fail from the next run on.
  // WP10 10d: a folder on a registered share with credentials is ready — the
  // run connects the share as that user. Not checked here: the password is
  // readable only by the service's own account.
  for (const folder of readiness.networkShares) {
    console.log(chalk.gray(`  · ${NETWORK_SHARE_READY_TEXT}: ${folder}`));
  }
  if (readiness.networkShares.length > 0) {
    console.log(chalk.gray(`    ${NETWORK_SHARE_TEST_HINT}`));
  }
  // Review A4 / D3+: named, never blocking — a password is quickly entered
  // again, and blocking would keep the service on LocalSystem.
  for (const folder of readiness.sharePasswordAgain) {
    console.error(chalk.yellow(`  ! ${SHARE_PASSWORD_AGAIN_TEXT}: ${folder}`));
  }
  const blocked =
    readiness.needsUserGrant.length > 0 ||
    readiness.network.length > 0 ||
    readiness.missing.length > 0 ||
    readiness.protectedChildren.length > 0 ||
    readiness.unchecked.length > 0;
  // Follow-up of #93: a walk cut short (limit, time, a path too long to
  // list) warns — with the path — instead of blocking for good.
  for (const folder of readiness.notFullyChecked) {
    console.error(
      chalk.yellow(
        `  ! not all subfolders could be checked (too many, too slow or a path too long): ` +
          `${folder} — a subfolder there that ${SERVICE_ACCOUNT} cannot read will be named in ` +
          'the run log as not backed up.',
      ),
    );
  }
  if (blocked) {
    for (const folder of readiness.protectedChildren) {
      console.error(
        chalk.yellow(
          `  ! subfolder with its own permissions, unreachable for ${SERVICE_ACCOUNT}: ${folder}`,
        ),
      );
    }
    for (const folder of readiness.unchecked) {
      console.error(
        chalk.yellow(
          `  ! folder or subfolder whose permissions could not be read (try again): ${folder}`,
        ),
      );
    }
    if (readiness.protectedChildren.length > 0) {
      console.error(
        chalk.gray(
          '    Give the service account read access there if it should be backed up ' +
            `(icacls "<folder>" /grant "*${serviceSid()}:(OI)(CI)RX" /L; Modify (M) only for ` +
            "a folder inside a job's destination), or exclude it from the job.",
        ),
      );
    }
    for (const folder of readiness.needsUserGrant) {
      console.error(chalk.yellow(`  ! needs a grant by its owner (SyncVault app): ${folder}`));
    }
    for (const folder of readiness.network) {
      console.error(chalk.yellow(`  ! ${NETWORK_SHARE_UNREGISTERED_TEXT}: ${folder}`));
    }
    for (const folder of readiness.missing) {
      console.error(
        chalk.yellow(`  ! does not exist — create it (or fix the job) before switching: ${folder}`),
      );
    }
    if (keepVirtual) {
      console.error(
        chalk.yellow(
          `  The service already ran as ${SERVICE_ACCOUNT}; it stays on it — these folders did ` +
            'not work before either.',
        ),
      );
    } else if (opts.force !== true) {
      console.error(
        chalk.red(
          'Not switching the service account yet: the folders above would stop working. Grant ' +
            'them from the SyncVault app ("Dienst härten"), or re-run with --force.',
        ),
      );
      // From `service install` the service still has to be installed and
      // started — as LocalSystem, until the folders are ready.
      if (opts.fromInstall === true) return 'not-ready';
      // Follow-up of #93: only subfolders block — a distinct code, so the
      // app can say why instead of pointing at a folder list that is empty.
      const onlySubfolders =
        readiness.needsUserGrant.length === 0 &&
        readiness.network.length === 0 &&
        readiness.missing.length === 0;
      process.exit(onlySubfolders ? EXIT_SUBFOLDERS_NOT_READY : EXIT_NOT_READY);
    }
  }

  // Phase 3 — switch, point winsw's logs into the data dir, restart; any
  // failure goes back to the PREVIOUS state (M11, M18, F5).
  const wasRunning = (await readScmState(scmName)) === 'running';
  // Only a process running as the service account could swap the log folder
  // while it is created (it may write the data dir). Stopped first — and
  // VERIFIED stopped (F5) — nothing runs as that account until the restart
  // below; also on a re-run against a service that already uses it.
  if (wasRunning && !(await stopServiceAndWait(scmName))) {
    console.error(
      chalk.red(
        // Review 2026-11-12 #188: Phase 1 and 2 have already run by now.
        'Reconfigure aborted: the service could not be stopped. The service account was NOT ' +
          'changed and the service keeps running as before. The data directory permissions ' +
          'and the folder grants listed above were already applied; they are harmless and are ' +
          'needed for the switch. Run the command again once the running job has finished.',
      ),
    );
    return abort();
  }
  // Review 2026-11-12 #5: `service install` over a LocalSystem service has
  // just re-registered it (stopped), so `wasRunning` is false — but a working
  // service is what is being switched. Its start is confirmed HERE, where a
  // failure still rolls back to LocalSystem, not after the switch is final.
  const confirmStart = wasRunning || (opts.fromInstall === true && previous.kind === 'localsystem');
  let winswLogs: { restore: () => void } | null = null;
  let switchError: string | null = null;
  try {
    winswLogs = daemonDir === null ? null : pointWinswLogsAt(daemonDir, winswLogDir(dataDir));
    // No winsw XML (a dev checkout): the log folder is still needed (F2).
    if (winswLogs === null) ensureWinswLogDirAt(dataDir);
    await switchToVirtualAccount(sc);
    if (confirmStart) await startAndConfirm(scmName);
  } catch (err) {
    switchError = err instanceof Error ? err.message : String(err);
  }
  if (switchError !== null) {
    console.error(chalk.red(`Switch failed: ${switchError}`));
    // A start that half-worked (a wrapper restarting a crashing service) is
    // stopped first, so the rollback's start begins from a stopped service.
    // Review 2026-11-12 #57: also when it was running before — `net start`
    // on a running service fails, and the old account applies only at a start.
    let stillRunning = false;
    if (confirmStart && !(await stopServiceAndWait(scmName))) {
      console.error(chalk.red('  ✗ The service could not be stopped after the failed start.'));
      stillRunning = true;
    }
    const outcome = await rollBackAccountSwitch({
      sc,
      scmName,
      previous,
      wasRunning,
      stillRunning,
      winswLogs,
      fromInstall: opts.fromInstall === true,
    });
    // `service install` over an existing LocalSystem service: that IS the
    // previous state, so the install starts it as before.
    if (outcome.outcome === 'previous-localsystem-restored' && opts.fromInstall === true) {
      return 'not-ready';
    }
    // Review 2026-11-12 #58: the app's text depends on what the rollback
    // left behind — "unchanged" only for a clean one (exit 1).
    if (opts.fromInstall !== true && !outcome.accountRestored) {
      process.exit(EXIT_RECONFIGURE_ACCOUNT_NOT_RESTORED);
    }
    if (opts.fromInstall !== true && outcome.leftStopped) {
      process.exit(EXIT_RECONFIGURE_LEFT_STOPPED);
    }
    process.exit(EXIT_ERROR);
  }
  console.log(chalk.green(`Service account configured: ${SERVICE_ACCOUNT}.`));
  console.log(
    chalk.gray(
      '  AI provider keys stored for the old account are not visible to the new one — re-enter ' +
        'them in the SyncVault settings if you use the AI assistant.',
    ),
  );
  // Already started and confirmed here: a second start + freshness check by
  // the install would see an "old" process and report a failure (#5).
  return confirmStart ? 'switched-running' : 'switched';
}

/** The service's job configuration could not be read (phase 2). */
class JobConfigReadError extends Error {
  constructor(cause: unknown) {
    super(
      `Could not read the job configuration: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'JobConfigReadError';
  }
}

/** A refusal inside reconfigure that has already been printed. */
class ReconfigureStop extends Error {
  constructor() {
    super('reconfigure stopped');
    this.name = 'ReconfigureStop';
  }
}

/**
 * Review 2026-11-12 #88: `service install` stopped inside reconfigure, after
 * node-windows registered the service as LocalSystem with automatic start.
 * Leave a registration that does not run as LocalSystem by itself at the next
 * boot — unless LocalSystem is what it ran as before. Every failure is said.
 */
async function leaveInstallSafe(
  sc: string,
  previous: { kind: ServiceAccountKind; startName: string },
): Promise<void> {
  const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  if (previous.kind === 'localsystem') {
    // That IS the previous state; the re-registration kept it.
    console.error(chalk.red('The service keeps running as LocalSystem but was NOT started.'));
    return;
  }
  if (previous.kind === 'virtual') {
    // An update never changes the account: back to what it ran as.
    try {
      await switchToVirtualAccount(sc);
      console.error(
        chalk.red(
          `The service keeps its account ${SERVICE_ACCOUNT} but was NOT started. Fix the ` +
            'problem above and run "syncvault service install" again.',
        ),
      );
      return;
    } catch (err) {
      console.error(
        chalk.red(
          `  ✗ could not set the service account back to ${SERVICE_ACCOUNT}: ${message(err)}`,
        ),
      );
    }
  }
  if (previous.kind === 'other') {
    console.error(
      chalk.red(
        `  ✗ the previous service account (${previous.startName || 'a custom account'}) needs ` +
          'its password — set it again in Services (services.msc)',
      ),
    );
  }
  try {
    await runPlanned(planDemandStart(sc));
    console.error(
      chalk.red(
        'The service is registered but NOT started and set to manual start. Fix the problem ' +
          'above and run "syncvault service install" again.',
      ),
    );
  } catch (err) {
    console.error(chalk.red(`  ✗ could not set the service to manual start: ${message(err)}`));
    console.error(
      chalk.red(
        'The service is registered as LocalSystem with automatic start. Run ' +
          '"sc.exe config syncvault.exe start= demand" from an Administrator prompt, or ' +
          '"syncvault service uninstall".',
      ),
    );
  }
}

/**
 * The data dir the INSTALLED service uses: its XML's SYNCVAULT_DATA_DIR
 * entry, else the default. Null when there is no XML to ask.
 */
function dataDirOfInstalledService(daemonDir: string): string | null {
  const xml = installedServiceXml(daemonDir);
  if (xml === null) return null;
  return path.resolve(serviceDataDirFromWinswXml(xml) ?? machineServiceDefaultDataDir(process.env));
}

/**
 * The service's default data dir. Review 2026-11-12 #161: the elevated
 * (un)installer inherits the user's environment, where HKCU\Environment can
 * set ProgramData to any folder — so it hands over the known-folder value
 * (CSIDL_COMMON_APPDATA) as SV_MACHINE_DATA_DIR. An administrator running the
 * CLI by hand falls back to their ProgramData.
 */
export function machineServiceDefaultDataDir(env: NodeJS.ProcessEnv): string {
  const machine = env['SV_MACHINE_DATA_DIR'];
  if (machine !== undefined && machine !== '') {
    // POSIX only in the Linux specs; a Windows path in production.
    if (machine.startsWith('/')) return path.posix.join(machine, 'SyncVault');
    if (/^[A-Za-z]:\\/.test(machine)) return path.win32.join(machine, 'SyncVault');
  }
  return path.win32.join(env['ProgramData'] ?? 'C:\\ProgramData', 'SyncVault');
}

/** The installed service's winsw XML, or null without one. */
function installedServiceXml(daemonDir: string): string | null {
  const xmlPath = path.join(daemonDir, `${WINDOWS_SERVICE_KEY.replace(/\.exe$/, '')}.xml`);
  try {
    return readFileSyncImmediate(xmlPath, 'utf8');
  } catch {
    return null;
  }
}

type RollbackOutcome = 'previous-localsystem-restored' | 'other';

/** #58: what the rollback left behind, beyond the outcome. */
interface RollbackResult {
  outcome: RollbackOutcome;
  /** The previous account is configured again and nothing still runs as the new one. */
  accountRestored: boolean;
  /** It ran before and could not be started again. */
  leftStopped: boolean;
}

/**
 * Put the service back the way it was before the switch (F5/F6) and SAY what
 * could not be put back. Every step runs even if an earlier one failed.
 */
async function rollBackAccountSwitch(ctx: {
  sc: string;
  scmName: string;
  previous: { kind: ServiceAccountKind; startName: string };
  wasRunning: boolean;
  /**
   * #57: the switched service could not be stopped — it still runs under the
   * new account, and the restored one applies only at its next start.
   */
  stillRunning?: boolean;
  winswLogs: { restore: () => void } | null;
  fromInstall: boolean;
}): Promise<RollbackResult> {
  const problems: string[] = [];
  let accountRestored = true;
  const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  // The previous XML too: the account alone is not "the previous state".
  try {
    ctx.winswLogs?.restore();
  } catch (err) {
    problems.push(`could not restore the winsw XML: ${message(err)}`);
  }
  let account: string;
  let outcome: RollbackOutcome = 'other';
  if (ctx.previous.kind === 'virtual') {
    // Going back means staying: it ran as the virtual account before.
    account = SERVICE_ACCOUNT;
    try {
      await switchToVirtualAccount(ctx.sc);
    } catch (err) {
      accountRestored = false;
      problems.push(
        `could not set the service account back to ${SERVICE_ACCOUNT}: ${message(err)}`,
      );
    }
  } else if (ctx.previous.kind === 'other') {
    account = ctx.previous.startName || 'its previous custom account';
    accountRestored = false;
    problems.push(
      `the previous service account (${ctx.previous.startName || 'unknown name'}) needs its password and cannot be ` +
        'restored automatically — set it again in Services (services.msc)',
    );
  } else if (ctx.previous.kind === 'unknown') {
    // Refused before any change (#187), so unreachable; never guessed as
    // LocalSystem if it ever is reached.
    account = 'its previous account';
    accountRestored = false;
    problems.push('the previous service account is unknown and could not be restored');
  } else {
    // 'localsystem' or a fresh registration ('not-installed' — node-windows
    // registers as LocalSystem).
    account = 'LocalSystem';
    try {
      await runPlanned(planAccountSwitch(ctx.sc, false));
      if (ctx.previous.kind === 'localsystem') outcome = 'previous-localsystem-restored';
    } catch (err) {
      accountRestored = false;
      problems.push(`could not set the service account back to LocalSystem: ${message(err)}`);
    }
  }
  // Owner decision: a fresh install never ends up starting as LocalSystem
  // because something failed — not at the next boot either.
  const freshInstall = ctx.fromInstall && ctx.previous.kind !== 'localsystem';
  if (freshInstall) {
    try {
      await runPlanned(planDemandStart(ctx.sc));
    } catch (err) {
      problems.push(`could not set the service to manual start: ${message(err)}`);
    }
  }
  let running = false;
  if (ctx.stillRunning === true) {
    problems.push(
      `the service is still running as ${SERVICE_ACCOUNT}; ${account} applies only at its next ` +
        'start',
    );
  } else if (ctx.wasRunning) {
    try {
      await startAndConfirm(ctx.scmName);
      running = true;
      console.error(chalk.yellow(`  The service runs again as ${account}.`));
    } catch (err) {
      problems.push(`could not start the service again: ${message(err)}`);
    }
  }
  for (const problem of problems) console.error(chalk.red(`  ✗ Rollback: ${problem}`));
  if (ctx.stillRunning === true) {
    console.error(
      chalk.red(
        `The SyncVault service is still running as ${SERVICE_ACCOUNT}, and may keep failing. ` +
          `Run "net stop ${ctx.scmName}" and then "syncvault service start" as administrator, ` +
          'so it starts again with the restored account.',
      ),
    );
  } else if (ctx.wasRunning && !running) {
    console.error(
      chalk.red(
        'The SyncVault service is STOPPED — scheduled backups do not run. Check the service log ' +
          'in %ProgramData%\\SyncVault\\logs, then run "syncvault service start" as administrator.',
      ),
    );
  } else if (freshInstall) {
    console.error(
      chalk.red(
        'The service is registered but NOT started and set to manual start. Fix the problem ' +
          'above and run "syncvault service install" again.',
      ),
    );
  } else if (problems.length === 0) {
    console.error(chalk.yellow(`  Rolled back: the service account is ${account} again.`));
  }
  return {
    outcome: problems.length === 0 ? outcome : 'other',
    // #57: still running as the new account — the old one is not in effect.
    accountRestored: accountRestored && ctx.stillRunning !== true,
    leftStopped: ctx.wasRunning && !running && ctx.stillRunning !== true,
  };
}

/**
 * `sc config obj= "NT SERVICE\\…"` — Microsoft documents virtual accounts
 * WITHOUT a password argument; some builds refuse `password= ""` for them.
 * Try the documented form first, the explicit empty password second.
 */
async function switchToVirtualAccount(sc: string): Promise<void> {
  const documented = planAccountSwitch(sc, true);
  try {
    await runPlanned({ ...documented, args: documented.args.slice(0, 4) });
  } catch {
    await runPlanned(documented);
  }
}

/**
 * `net stop`, then wait until the SCM really says `Stopped` (F5). `net stop`
 * exits 2 both for "not started" and for "could not be stopped", so its exit
 * code proves nothing; the SCM state does.
 */
async function stopServiceAndWait(scmName: string): Promise<boolean> {
  // Review 2026-11-12 #160: a stop asked for here (reconfigure, its rollback,
  // `service stop`) is not a machine shutdown — no SystemShutdown jobs.
  markPlannedStop();
  try {
    execFileSync(system32Binary('net.exe'), ['stop', scmName], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // Decided by the state below.
  }
  return waitForServiceStopped(() => readScmRawState(scmName), {
    timeoutMs: serviceTiming.stopTimeoutMs,
    intervalMs: serviceTiming.intervalMs,
  });
}

/**
 * Leave the planned-stop marker in the installed service's data dir (#160).
 * Best effort: without it the service runs its shutdown jobs as before.
 * Returns whether it was written.
 */
function markPlannedStop(): boolean {
  try {
    writePlannedStopMarker(installedServiceDataDir());
    return true;
  } catch {
    return false;
  }
}

/** `net start`, then require a healthy, stable service (F1). Throws with the reason. */
async function startAndConfirm(scmName: string): Promise<void> {
  const startedAt = Date.now();
  try {
    execFileSync(system32Binary('net.exe'), ['start', scmName], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch (err) {
    throw new Error(
      `"net start" failed: ${err instanceof Error ? (err.message.split('\n')[0] ?? '') : String(err)}`,
      { cause: err },
    );
  }
  const verdict = await confirmRunningService(scmName, startedAt);
  if (!verdict.ok) throw new Error(verdict.reason);
}

/**
 * The data dir of the INSTALLED service (its winsw XML), else what this
 * prompt's environment names.
 */
function installedServiceDataDir(): string {
  const daemonRoot = resolveServiceDaemonRoot(resolveServiceMainPath());
  const fromXml =
    daemonRoot === null ? null : dataDirOfInstalledService(path.join(daemonRoot, 'daemon'));
  return (
    fromXml ?? (process.env['SYNCVAULT_DATA_DIR'] || machineServiceDefaultDataDir(process.env))
  );
}

/**
 * `syncvault service start`. Review 2026-11-12 #91: winsw refuses to start
 * without its `<logpath>` folder (created here, as install does), and `net
 * start` exiting 0 only means the WRAPPER runs — success needs the service
 * itself answering, still, after the stability window (F1).
 */
async function startWindowsService(): Promise<void> {
  if (process.platform !== 'win32') {
    console.error(chalk.red('Only the Windows Service can be started with this command.'));
    process.exit(EXIT_ERROR);
  }
  const scmName = WINDOWS_SERVICE_KEY;
  const dataDir = installedServiceDataDir();
  const logDir = winswLogDir(dataDir);
  if ((await readScmState(scmName)) === 'running') {
    console.log(chalk.green('Service is already running.'));
    return;
  }
  console.log(chalk.yellow('Starting Windows service...'));
  try {
    ensureWinswLogDirAt(dataDir);
  } catch (err) {
    console.error(
      chalk.red(
        `Cannot create the service log folder: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    process.exit(EXIT_ERROR);
  }
  const startedAt = Date.now();
  try {
    execFileSync(system32Binary('net.exe'), ['start', scmName], {
      stdio: 'inherit',
      windowsHide: true,
    });
  } catch (err) {
    const status =
      err !== null && typeof err === 'object' && 'status' in err ? String(err.status) : '?';
    console.error(chalk.red(`Failed to start the service ("net start" exit code ${status}).`));
    console.error(
      chalk.gray(
        `  Check the service log in ${logDir} and the Windows event log. If this prompt is not ` +
          'elevated, run it as Administrator.',
      ),
    );
    process.exit(EXIT_ERROR);
  }
  const verdict = await confirmRunningService(scmName, startedAt);
  if (!verdict.ok) {
    console.error(chalk.red(`The service did not start: ${verdict.reason}.`));
    console.error(
      chalk.gray(
        `  Check the service log in ${logDir} and that no other program (the SyncVault ` +
          'desktop app) uses port 7432.',
      ),
    );
    process.exit(EXIT_ERROR);
  }
  console.log(chalk.green('Service is running.'));
  if (verdict.scm === 'unknown') {
    console.log(
      chalk.yellow(
        `  Could not read the state of "${scmName}" from Windows — it answers on its port; ` +
          'check Services (services.msc) if in doubt.',
      ),
    );
  }
}

/**
 * `syncvault service stop`. `net stop` exits 2 both for "not started" and
 * for "could not be stopped" — the SCM state decides (#91).
 */
async function stopWindowsService(): Promise<void> {
  if (process.platform !== 'win32') {
    console.error(chalk.red('Only the Windows Service can be stopped with this command.'));
    process.exit(EXIT_ERROR);
  }
  const scmName = WINDOWS_SERVICE_KEY;
  const before = readScmRawState(scmName);
  if (before === '') {
    console.error(chalk.red(`Windows does not know a "${scmName}" service.`));
    process.exit(EXIT_ERROR);
  }
  if (before === 'Stopped') {
    console.log(chalk.green('Service is not running.'));
    return;
  }
  console.log(chalk.yellow('Stopping Windows service...'));
  if (await stopServiceAndWait(scmName)) {
    console.log(chalk.green('Service stopped.'));
    return;
  }
  console.error(
    chalk.red(
      'Failed to stop the service: it is still running. A running backup may be finishing — ' +
        'try again in a minute. If this prompt is not elevated, run it as Administrator.',
    ),
  );
  process.exit(EXIT_ERROR);
}

/** How `service grant` names a right. */
const RIGHT_LABEL: Record<FolderRight, string> = {
  read: 'read & execute (RX)',
  modify: 'modify (M)',
};

/**
 * `syncvault service grant [--read-only|--modify] <folder...>` — let the
 * service account reach folders a user wants to back up (elevated; the
 * desktop app runs it through UAC when a folder check says the service cannot
 * reach it). Field feedback 2026-12 #8: the right follows the folder's role
 * in the service's jobs and workflows — RX for a folder they only read,
 * Modify for one they write (or a folder below it) or do not use.
 * `--read-only` asks for RX and is refused for a folder a job writes into
 * (that backup would fail). Review B1: `--modify` forces Modify — for a
 * writer the role table does not know (photo or config-backup destination);
 * the app passes it when its folder notice needs write access.
 */
async function grantServiceFolders(
  folders: readonly string[],
  opts: { readOnly?: boolean; modify?: boolean } = {},
): Promise<void> {
  if (folders.length === 0 || (opts.readOnly === true && opts.modify === true)) {
    console.error(
      chalk.red('Usage: syncvault service grant [--read-only|--modify] <folder> [<folder> ...]'),
    );
    process.exit(EXIT_ERROR);
  }
  const vet = await grantVetDeps();
  let rights: FolderRights;
  try {
    rights = await readFolderRights();
  } catch (err) {
    // Unsure means Modify, the grant of every version before.
    console.error(
      chalk.yellow(
        `  ! could not read the job configuration (${err instanceof Error ? err.message : String(err)}); ` +
          'folders get modify (M)',
      ),
    );
    rights = new Map();
  }
  // Round 4, U5: the refusal sees every entry, a switched-off writer too.
  let allRights: FolderRights = rights;
  if (opts.readOnly === true) {
    try {
      allRights = await readFolderRights(getDbPath(), { all: true });
    } catch {
      allRights = rights;
    }
  }
  let failures = 0;
  for (const folder of folders) {
    try {
      const role = rightFor(folder, rights);
      if (opts.readOnly === true && writtenByJobs(folder, allRights)) {
        throw new Error(
          `${rightReason(folder, allRights)} — read-only access would make it fail; ` +
            'grant without --read-only',
        );
      }
      const refusal = vetFolderForGrant(folder, vet);
      if (refusal !== null) throw new Error(GRANT_REFUSAL_TEXT[refusal]);
      const right: FolderRight =
        opts.modify === true ? 'modify' : opts.readOnly === true ? 'read' : role;
      await runPlanned({
        label: `${RIGHT_LABEL[right]} access to ${folder}`,
        file: system32Binary('icacls.exe'),
        args: grantServiceAccessArgs(folder, serviceSid(), right),
      });
      console.log(
        chalk.gray(
          `    ${RIGHT_LABEL[right]}: ` +
            (opts.modify === true
              ? 'asked for with --modify'
              : opts.readOnly === true
                ? 'asked for with --read-only'
                : rightReason(folder, rights)),
        ),
      );
    } catch (err) {
      failures++;
      console.error(
        chalk.red(`  ✗ ${folder}: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
  }
  if (failures > 0) process.exit(EXIT_ERROR);
}

/**
 * `syncvault service revoke-grants` — Review 2026-11-12 #190: run by the
 * uninstaller on a real uninstall, before the service is deleted. Removes the
 * service account's grant from every folder the service DB names, so no
 * inheritable ACE of a deleted account stays behind. Best effort: every
 * failure is printed and the rest goes on, and it always exits 0 — it must
 * never block an uninstall. Folders come from user-written jobs, so nothing
 * but OUR SID's ACE is ever removed, `/L`, no `/T`.
 */
/** The filesystem `revoke-grants` asks. Mutable only so specs can stand in Windows folders. */
export const revokeGrantsFs = {
  isFolder: (p: string): boolean => {
    try {
      return lstatSyncImmediate(p).isDirectory();
    } catch {
      return false;
    }
  },
};

async function revokeServiceGrants(): Promise<void> {
  if (process.platform !== 'win32') {
    console.error(chalk.red('Only the Windows Service has folder grants.'));
    return;
  }
  const folders = await readGrantedFolders();
  if (folders !== null) await revokeGrantsOn(folders);
}

/**
 * The folders the installed service was granted (read while its winsw XML
 * still names the data dir); null when the configuration cannot be read.
 */
async function readGrantedFolders(): Promise<string[] | null> {
  let folders: string[];
  try {
    // The INSTALLED service's database (its winsw XML names the data dir):
    // the elevated uninstaller inherits the user's environment, which may
    // name another folder, or none where the service was relocated.
    const dbPath = path.join(installedServiceDataDir(), 'syncvault.db');
    folders = await readConfiguredFolders(dbPath, 'all');
    // #92 grants `<work>\SyncVault` explicitly (its inheritance is removed),
    // so revoking the work folder alone would leave that ACE behind.
    const staging = await storedStagingDir(dbPath);
    if (staging !== null) folders.push(path.join(staging, 'SyncVault'));
  } catch (err) {
    console.error(
      chalk.yellow(
        `Could not read the job configuration: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    return null;
  }
  return folders;
}

/** Take the service account's grant off each folder. Best effort. */
async function revokeGrantsOn(folders: readonly string[]): Promise<void> {
  for (const folder of new Set(folders)) {
    // A share was never granted by SID here (and is not reachable elevated);
    // a missing folder carries nothing.
    if (/^(\\\\|\/\/)/.test(folder)) continue;
    if (!revokeGrantsFs.isFolder(folder)) continue;
    try {
      await runPlanned({
        label: `remove the service grant from ${folder}`,
        file: system32Binary('icacls.exe'),
        args: revokeServiceAccessArgs(folder),
      });
    } catch (err) {
      console.error(chalk.yellow(`  ! ${err instanceof Error ? err.message : String(err)}`));
    }
  }
}

/** `service uninstall-backup`: no database was found, nothing was created. */
export const EXIT_UNINSTALL_BACKUP_NOTHING = 4;
/** `service uninstall-backup`: some databases were copied, others failed. */
export const EXIT_UNINSTALL_BACKUP_PARTIAL = 5;

/**
 * `syncvault service uninstall-backup` — Review 2026-11-12 #115: run by the
 * uninstaller on a real uninstall. Writes a scrubbed copy (no service token,
 * client hashes, SMTP password) of the app's and the service's database to
 * the administrator-only `%ProgramData%\SyncVault-backup\<timestamp>` the
 * uninstaller names in `SV_UNINSTALL_BACKUP_DIR` (see uninstall-backup.ts).
 * The uninstaller judges it by its exit code: 0 copied, 4 nothing to copy,
 * 5 partly copied, 1 failed.
 */
async function uninstallBackup(): Promise<void> {
  if (process.platform !== 'win32') {
    console.error(chalk.red('Only the Windows uninstaller makes this backup.'));
    process.exit(EXIT_ERROR);
  }
  const { createConsoleLogger } = await import('@syncvault/core');
  const { copyFile, mkdir, rm } = await import('node:fs/promises');
  const logger = createConsoleLogger('uninstall-backup');
  const daemonRoot = resolveServiceDaemonRoot(resolveServiceMainPath());
  const result = await runUninstallBackup(
    {
      target: process.env[UNINSTALL_BACKUP_ENV.target] ?? '',
      sources: uninstallBackupSources({
        env: process.env,
        // #207 follow-up: only an EXPLICIT entry of the XML. Without one the
        // default comes from the known-folder ProgramData the uninstaller
        // passes, never from this elevated process's inherited environment.
        installedServiceDataDir: (() => {
          const xml =
            daemonRoot === null ? null : installedServiceXml(path.join(daemonRoot, 'daemon'));
          return xml === null ? null : serviceDataDirFromWinswXml(xml);
        })(),
      }),
      appVersion: process.env[UNINSTALL_BACKUP_ENV.version] ?? 'unknown',
    },
    {
      dir: adminOnlyDirDeps(),
      fileExists: existsSyncImmediate,
      copyFile: (from, to) => copyFile(from, to, fsConstantsImmediate.COPYFILE_EXCL),
      mkdir: async (p) => {
        await mkdir(p);
      },
      rm: (p) => rm(p, { recursive: true, force: true }),
      snapshot: (input) => scrubbedUninstallSnapshot({ ...input, logger }),
    },
  );
  for (const copy of result.copies) {
    console.log(chalk.green(`Backed up (without credentials): ${copy.backupDir}`));
  }
  for (const error of result.errors) console.error(chalk.red(`  ✗ ${error}`));
  if (result.outcome === 'nothing') {
    console.log('No SyncVault database found; nothing to back up.');
  }
  const code = uninstallBackupExitCode(result.outcome);
  if (code !== EXIT_SUCCESS) process.exit(code);
}

/**
 * `service uninstall-backup` / `service pair`: the admin-only folder (the
 * backup root or the pairing folder) is owned by another user (#163). The
 * uninstaller and the app name the folder and the remedy.
 */
export const EXIT_ADMIN_DIR_FOREIGN = 6;

/** The exit code of `service uninstall-backup` for its outcome. */
export function uninstallBackupExitCode(
  outcome: 'nothing' | 'done' | 'partial' | 'failed' | 'target-foreign',
): number {
  switch (outcome) {
    case 'done':
      return EXIT_SUCCESS;
    case 'nothing':
      return EXIT_UNINSTALL_BACKUP_NOTHING;
    case 'partial':
      return EXIT_UNINSTALL_BACKUP_PARTIAL;
    case 'target-foreign':
      return EXIT_ADMIN_DIR_FOREIGN;
    case 'failed':
      return EXIT_ERROR;
  }
}

/** The exit code of a `service pair` whose hand-over failed. */
export function pairingFailureExit(err: unknown): number {
  return err instanceof ForeignOwnedAdminDirError ? EXIT_ADMIN_DIR_FOREIGN : EXIT_ERROR;
}

interface PairOptions {
  userSid?: string;
  name?: string;
  /** reconfigure: switch even if job folders would stop working. */
  force?: boolean;
  /** grant: read & execute only (field feedback 2026-12 #8). */
  readOnly?: boolean;
  /** grant: modify regardless of the folder's role (review B1). */
  modify?: boolean;
  /** install: take the desktop app's jobs over (WP7); a string names its database. */
  migrateDesktopJobs?: boolean | string;
  /** install: take them over only when the app database exists (WP8, the setup). */
  migrateDesktopJobsIfPresent?: boolean;
  /** install: `--no-pair` sets false (WP7). */
  pair?: boolean;
}

/** `service reconfigure` refused to switch because job folders are not ready. */
const EXIT_NOT_READY = 3;
/**
 * Follow-up of #93: refused only because a subfolder with its own
 * permissions is unreadable for the account (or its permissions could not
 * be read). The app's folder list cannot show those, so it says so instead.
 */
const EXIT_SUBFOLDERS_NOT_READY = 4;
/**
 * Review 2026-11-12 #58: `service reconfigure` failed and its rollback could
 * not start the service again — it is stopped, no scheduled backup runs.
 */
export const EXIT_RECONFIGURE_LEFT_STOPPED = 8;
/**
 * Review 2026-11-12 #58: `service reconfigure` failed and the previous
 * service account is not in effect again (setting it back failed, or the
 * service still runs as the new account).
 */
export const EXIT_RECONFIGURE_ACCOUNT_NOT_RESTORED = 9;
/**
 * `service pair` refused: the service still runs as LocalSystem (review
 * 2026-11-12 #1). The app maps it to "harden first".
 */
export const EXIT_PAIR_HARDEN_FIRST = 7;

/** Where the pairing hand-over folder is — a seam for the specs (#162). */
export const pairingDirCleanup = { dir: (): string => pairingDir() };

/**
 * Review 2026-11-12 #162: once the service is gone, its pairing hand-over
 * folder goes too (as in the NSIS uninstaller). Never through a link, and
 * only a folder SYSTEM or Administrators own — one a user planted is theirs.
 */
function removePairingDir(): void {
  const dir = pairingDirCleanup.dir();
  let stat: ReturnType<typeof lstatSyncImmediate>;
  try {
    stat = lstatSyncImmediate(dir);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    console.error(chalk.yellow(`  ! Not removing ${dir}: it is not a plain folder.`));
    return;
  }
  const owner = readOwnerSid(dir);
  if (owner !== 'S-1-5-18' && owner !== 'S-1-5-32-544') {
    console.error(
      chalk.yellow(`  ! Not removing ${dir}: it is owned by ${owner ?? 'an unknown owner'}.`),
    );
    return;
  }
  try {
    rmSyncImmediate(dir, { recursive: true, force: true });
    console.log(chalk.gray(`  Removed the pairing folder ${dir}.`));
  } catch (err) {
    console.error(chalk.yellow(`  ! ${err instanceof Error ? err.message : String(err)}`));
  }
}

/**
 * `syncvault service pair --user-sid <SID>` — run elevated, with an
 * administrator's consent, once per user who should control the service from
 * their desktop app. See pairing.ts for why the token is handed over in an
 * administrator-only ProgramData folder instead of a path the user chooses.
 */
async function pairClient(opts: PairOptions): Promise<void> {
  const sid = opts.userSid ?? '';
  if (!isUserSid(sid)) {
    console.error(chalk.red('Error: --user-sid must be a user account SID (S-1-5-21-...).'));
    process.exit(EXIT_ERROR);
  }
  if (process.platform !== 'win32') {
    console.error(chalk.red('Pairing is only needed for the Windows Service.'));
    process.exit(EXIT_ERROR);
  }
  const code = await pairUser(sid, opts.name);
  if (code !== EXIT_SUCCESS) process.exit(code);
}

/**
 * Pair the desktop app of the user `sid` with the service: mint a client
 * token and hand it over in the admin-only pairing folder. Prints what
 * happened and returns the exit code of `service pair` (0 = paired) instead
 * of exiting — `service install` pairs the installing user with it (WP7) and
 * must not fail an install that worked because the pairing did not.
 */
async function pairUser(sid: string, name?: string): Promise<number> {
  // Review 2026-11-12 #1 (owner decision R3 #1): a paired user controls the
  // WHOLE service — as LocalSystem that is SYSTEM on this machine. Pairing
  // waits for the hardening; an account that cannot be read is no permission.
  const account = readServiceAccount(WINDOWS_SERVICE_KEY);
  if (account.kind === 'unknown') {
    console.error(chalk.red(UNKNOWN_ACCOUNT_TEXT));
    return EXIT_ERROR;
  }
  if (account.kind === 'localsystem') {
    console.error(
      chalk.red(
        'The SyncVault service still runs as LocalSystem. A paired user would control it with ' +
          'SYSTEM rights, so pairing is refused. Harden the service first: in the app ' +
          '("Dienst härten") or with "syncvault service reconfigure" in an administrator ' +
          'console. Then pair again.',
      ),
    );
    return EXIT_PAIR_HARDEN_FIRST;
  }
  // L-2: `userSid` lets the service revoke this user's earlier client — its
  // hand-over file is replaced below, so its token is held by nobody.
  const res = await apiFetch<{ id: string; token: string }>('/api/auth/clients', {
    method: 'POST',
    body: JSON.stringify({ name: name ?? sid, userSid: sid }),
  });
  if (res.error !== undefined || res.data === undefined) {
    console.error(chalk.red(`Error: ${res.error ?? 'no client token returned'}`));
    // The service's own 409 (it runs as LocalSystem after all) is the same refusal.
    return res.code === 'harden-first' ? EXIT_PAIR_HARDEN_FIRST : EXIT_ERROR;
  }
  const dir = pairingDir();
  try {
    // F8: administrator-only BEFORE anything is written into it — created
    // with its ACL in one call, never through a link or a folder a standard
    // user created, and with every entry an administrator did not create
    // removed (a planted `<SID>.json` would hand that user's app a token of
    // the planter's choosing).
    const removed = preparePairingDir(dir, pairingDirDeps());
    for (const entry of removed) {
      console.log(chalk.yellow(`  Removed ${entry}: not created by an administrator.`));
    }
    const file = pairingFilePath(sid);
    if (existsSyncImmediate(file)) unlinkSyncImmediate(file);
    writeFileSyncImmediate(
      file,
      JSON.stringify({
        clientId: res.data.id,
        token: res.data.token,
        createdAt: new Date().toISOString(),
      }),
      { flag: 'wx' },
    );
    execFileSync(system32Binary('icacls.exe'), pairingFileAclArgs(file, sid), {
      stdio: 'ignore',
      windowsHide: true,
    });
    console.log(chalk.green(`Paired. The desktop app of ${sid} can now connect to the service.`));
    // Owner decision 2026-10-03: pairing is a delegation of the WHOLE service,
    // said out loud rather than implied.
    console.log(
      chalk.yellow(
        '  This user can now control ALL jobs and folder grants of the service, not only their ' +
          'own. List paired users with "syncvault service clients", revoke with ' +
          '"syncvault service unpair <id>".',
      ),
    );
    return EXIT_SUCCESS;
  } catch (err) {
    // The token was minted but not handed over: revoke it rather than leave
    // a credential nobody holds.
    await apiFetch(`/api/auth/clients/${encodeURIComponent(res.data.id)}`, { method: 'DELETE' });
    console.error(chalk.red(`Pairing failed: ${err instanceof Error ? err.message : String(err)}`));
    return pairingFailureExit(err);
  }
}

/** The real filesystem + PowerShell behind `prepareAdminOnlyDir`. */
function adminOnlyDirDeps(): import('../pairing.js').AdminOnlyDirDeps {
  const runPs = (script: string, env: Record<string, string> = {}): void => {
    execFileSync(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 60_000,
      env: { ...process.env, ...env },
    });
  };
  return {
    exists: existsSyncImmediate,
    createProtected: (dir) => runPs(createProtectedDirectoryScript(), { SV_DIR: dir }),
    reapplyAcl: (dir) => runPs(protectedDirectoryAclScript(dir)),
    isLink: (p) => lstatSyncImmediate(p).isSymbolicLink(),
    realpath: (p) => realpathSyncImmediate.native(p),
    securityOf: readSecurity,
    securityFailure: (p) => securityReadFailures.get(p) ?? null,
  };
}

/** The real filesystem + PowerShell behind `preparePairingDir`. */
function pairingDirDeps(): import('../pairing.js').PairingDirDeps {
  return {
    ...adminOnlyDirDeps(),
    list: (dir) => readdirSyncImmediate(dir).map((name) => path.win32.join(dir, name)),
    remove: (p) => unlinkSyncImmediate(p),
  };
}

async function listClients(): Promise<void> {
  const res =
    await apiFetch<Array<{ id: string; name: string; createdAt: string }>>('/api/auth/clients');
  if (res.error !== undefined) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }
  const table = new Table({ head: ['ID', 'Name', 'Paired'] });
  for (const c of res.data ?? []) table.push([c.id, c.name, c.createdAt]);
  console.log(table.toString());
}

async function unpairClient(id: string | undefined): Promise<void> {
  if (id === undefined || id === '') {
    console.error(chalk.red('Usage: syncvault service unpair <client-id>'));
    process.exit(EXIT_ERROR);
  }
  const res = await apiFetch(`/api/auth/clients/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (res.error !== undefined) {
    console.error(chalk.red(`Error: ${res.error}`));
    process.exit(EXIT_ERROR);
  }
  console.log(chalk.green('Client revoked.'));
}

async function manageService(
  action: string,
  id?: string,
  opts: PairOptions = {},
  extra: readonly string[] = [],
): Promise<void> {
  switch (action) {
    case 'pair': {
      await pairClient(opts);
      break;
    }
    case 'reconfigure': {
      await reconfigureService(opts.force === true ? { force: true } : {});
      break;
    }
    case 'grant': {
      await grantServiceFolders(extra, {
        readOnly: opts.readOnly === true,
        modify: opts.modify === true,
      });
      break;
    }
    case 'revoke-grants': {
      await revokeServiceGrants();
      break;
    }
    case 'planned-stop': {
      // #160: run by the installer right before its own `net stop`.
      if (!markPlannedStop()) process.exit(EXIT_ERROR);
      break;
    }
    case 'uninstall-backup': {
      await uninstallBackup();
      break;
    }
    case 'clients': {
      await listClients();
      break;
    }
    case 'unpair': {
      await unpairClient(id);
      break;
    }
    case 'install': {
      await installWindowsService({
        force: opts.force === true,
        ...(opts.migrateDesktopJobs !== undefined
          ? { migrateDesktopJobs: opts.migrateDesktopJobs }
          : {}),
        migrateDesktopJobsIfPresent: opts.migrateDesktopJobsIfPresent === true,
        pair: opts.pair !== false,
      });
      break;
    }
    case 'uninstall': {
      await uninstallWindowsService();
      break;
    }
    case 'status': {
      let healthOk = false;
      try {
        // /health answers its body directly — there is no `{ data }` envelope,
        // so `res.data` was always undefined and `service status` always
        // reported a running service as "not answering on its port".
        const res = (await apiFetch<HealthData>('/health')) as Partial<HealthData> & {
          error?: string;
        };
        healthOk = res.error === undefined && res.status === 'ok';
      } catch {
        healthOk = false;
      }
      // The port alone cannot answer "is the SERVICE running" — the desktop
      // app answers the same /health from a different database.
      const scmState =
        process.platform === 'win32' ? await readScmState(WINDOWS_SERVICE_KEY) : null;
      const verdict = describeServiceStatus({ platform: process.platform, scmState, healthOk });
      for (const line of verdict.lines) {
        console.log(verdict.ok ? chalk.green(line) : chalk.red(line));
      }
      if (!verdict.ok) process.exit(healthOk ? EXIT_ERROR : EXIT_UNREACHABLE);
      break;
    }
    case 'start': {
      await startWindowsService();
      break;
    }
    case 'stop': {
      await stopWindowsService();
      break;
    }
    default:
      console.error(
        chalk.red(
          `Unknown service action: ${action}. ` +
            'Use install|uninstall|start|stop|status|pair|clients|unpair|reconfigure|grant',
        ),
      );
      process.exit(EXIT_ERROR);
  }
}

/**
 * Review 2026-11-12 #101: jobs AND workflows (every Sicherung is a workflow)
 * in one versioned file. Format 0 — a bare array of jobs — is still read.
 */
const EXPORT_FORMAT_VERSION = 1;

/** The fields `POST /api/workflows` creates a workflow from. */
const WORKFLOW_CREATE_FIELDS = [
  'name',
  'description',
  'steps',
  'edges',
  'triggers',
  'enabled',
] as const;

/**
 * Field feedback 2026-12 (WP4): the import format was documented nowhere.
 * The example below must really import — `cli-import-help.spec.ts` sends it
 * through the real `POST /api/jobs`. Full reference: `docs/cli.md`.
 */
const IMPORT_HELP_TEXT = `
The file is what "syncvault export" writes. A minimal file with one job
(copy C:\\Users\\Public\\Documents to D:\\Backup\\Dokumente every night at 02:00):

{
  "formatVersion": 1,
  "jobs": [
    {
      "name": "Dokumente sichern",
      "type": "backup",
      "source": { "type": "local", "path": "C:\\\\Users\\\\Public\\\\Documents" },
      "destination": { "type": "local", "path": "D:\\\\Backup\\\\Dokumente" },
      "triggers": [{ "type": "schedule", "cron": "0 2 * * *" }],
      "options": { "conflictStrategy": "newer-wins", "deleteOrphans": false }
    }
  ],
  "workflows": []
}

Required per job: name, type (backup | sync-one | sync-two), source,
destination (both { "type": "local", "path": ... }; JSON needs \\\\ in paths)
and options (conflictStrategy: newer-wins | source-wins | manual,
deleteOrphans). Optional: description, triggers (default none = manual only),
filters (default {}), enabled (default true). id, createdAt and updatedAt are
ignored: the service assigns them. A bare JSON array of jobs is read too.
Entries whose name already exists are skipped unless --allow-duplicates.
--replace replaces such a job in place instead (same id, run history kept;
refused while that job runs); workflows are still skipped.
The CLI talks to the Windows service only, never to the desktop app.
More: docs/cli.md
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nameOf(entry: unknown): string | null {
  return isRecord(entry) && typeof entry['name'] === 'string' ? entry['name'] : null;
}

async function exportJobs(opts: { output?: string }): Promise<void> {
  const jobsRes = await apiFetch<unknown[]>('/api/jobs');
  const workflowsRes = await apiFetch<unknown[]>('/api/workflows');
  // A partial export must never read as a complete one.
  const error = jobsRes.error ?? workflowsRes.error;
  if (error !== undefined) {
    console.error(chalk.red(`Error: ${error}`));
    process.exit(EXIT_ERROR);
  }
  const jobs = jobsRes.data ?? [];
  const workflows = workflowsRes.data ?? [];
  const json = JSON.stringify({ formatVersion: EXPORT_FORMAT_VERSION, jobs, workflows }, null, 2);

  if (opts.output) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(opts.output, json, 'utf-8');
    console.log(
      chalk.green(
        `Exported ${jobs.length} job(s) and ${workflows.length} workflow(s) to ${opts.output}`,
      ),
    );
  } else {
    console.log(json);
  }
}

/** The fields a replaced job must carry — it becomes exactly what the file says. */
const REPLACE_REQUIRED_FIELDS = ['type', 'source', 'destination', 'options'] as const;

/** What `POST /api/jobs` fills in for an absent optional field — and so does a replace. */
const JOB_CREATE_DEFAULTS = { description: '', triggers: [], filters: {}, enabled: true } as const;

/** Per kind: how many entries were created, skipped by name, or refused. */
export interface ImportCounts {
  imported: number;
  skipped: number;
  failed: number;
}

/**
 * Create jobs and workflows (export format) through the service API — the
 * ONE mapping from an export entry to a create body, shared by `import` and
 * by `service install --migrate-desktop-jobs` (WP7). Names that exist are
 * skipped (or replaced, for jobs, with `replace`). Prints a line per entry.
 */
async function importEntries(
  jobs: readonly unknown[],
  workflows: readonly unknown[],
  opts: { allowDuplicates?: boolean; replace?: boolean } = {},
  mode: ApiFetchMode = {},
): Promise<{
  counts: Record<'jobs' | 'workflows', ImportCounts>;
  replaced: number;
  /** Entries created (not replaced, not skipped): kind, new id, name, input index. */
  created: CreatedEntry[];
}> {
  // What exists already, by name — a second import must not schedule every
  // job twice into the same destination. `--replace` needs the job ids.
  const existing = { jobs: new Set<string>(), workflows: new Set<string>() };
  const jobIdsByName = new Map<string, string[]>();
  if (opts.allowDuplicates !== true) {
    for (const [kind, url] of [
      ['jobs', '/api/jobs'],
      ['workflows', '/api/workflows'],
    ] as const) {
      const res = await apiFetch<unknown[]>(url, undefined, mode);
      if (res.error !== undefined) {
        // Review B5: thrown — `import` exits, `service install` reports it.
        throw new CliApiError({ error: `could not list the existing ${kind}: ${res.error}` });
      }
      for (const entry of res.data ?? []) {
        const name = nameOf(entry);
        if (name === null) continue;
        existing[kind].add(name);
        if (kind === 'jobs' && isRecord(entry) && typeof entry['id'] === 'string') {
          jobIdsByName.set(name, [...(jobIdsByName.get(name) ?? []), entry['id']]);
        }
      }
    }
  }

  const counts: Record<'jobs' | 'workflows', ImportCounts> = {
    jobs: { imported: 0, skipped: 0, failed: 0 },
    workflows: { imported: 0, skipped: 0, failed: 0 },
  };
  let replaced = 0;
  const created: CreatedEntry[] = [];
  /**
   * Field feedback 2026-12 (WP5): `--replace` updates the job in place, so its
   * id — and its run history — stays. The whole job is sent (absent optional
   * fields as the create defaults), with `?ifIdle=1`: the service refuses
   * while the job runs instead of rewriting it under the running run.
   */
  const replaceJob = async (name: string, entry: unknown): Promise<void> => {
    const ids = jobIdsByName.get(name) ?? [];
    const missing = isRecord(entry) ? REPLACE_REQUIRED_FIELDS.filter((k) => !(k in entry)) : [];
    let error: string | undefined;
    if (ids.length !== 1) {
      error = `the name exists ${ids.length} times (${ids.join(', ')}) — not guessing which to replace`;
    } else if (!isRecord(entry) || missing.length > 0) {
      error = `a replacing entry needs ${isRecord(entry) ? missing.join(', ') : 'to be an object'}`;
    } else {
      // id and timestamps are the service's (the stored job keeps its id).
      const fields = Object.fromEntries(
        Object.entries(entry).filter(([k]) => !['id', 'createdAt', 'updatedAt'].includes(k)),
      );
      const res = await apiFetch(
        `/api/jobs/${encodeURIComponent(ids[0] ?? '')}?ifIdle=1`,
        { method: 'PUT', body: JSON.stringify({ ...JOB_CREATE_DEFAULTS, ...fields }) },
        mode,
      );
      error = res.error === undefined ? undefined : res.error + (res.code ? ` [${res.code}]` : '');
    }
    if (error !== undefined) {
      counts.jobs.failed++;
      console.error(chalk.red(`  Failed to replace ${shown(name)}: ${error}`));
    } else {
      replaced++;
      console.log(chalk.gray(`  replaced: ${shown(name)}`));
    }
  };
  const importAll = async (
    kind: 'jobs' | 'workflows',
    entries: readonly unknown[],
    body: (entry: unknown) => unknown,
  ): Promise<void> => {
    for (const [index, entry] of entries.entries()) {
      const name = nameOf(entry);
      if (name !== null && existing[kind].has(name)) {
        if (opts.replace === true && kind === 'jobs') {
          await replaceJob(name, entry);
          continue;
        }
        counts[kind].skipped++;
        console.log(
          chalk.gray(
            `  skipped (exists${opts.replace === true ? '; --replace replaces jobs only' : ''}): ${shown(name)}`,
          ),
        );
        continue;
      }
      const res = await apiFetch(
        `/api/${kind}`,
        { method: 'POST', body: JSON.stringify(body(entry)) },
        mode,
      );
      if (res.error) {
        counts[kind].failed++;
        console.error(
          chalk.red(
            `  Failed to import ${name === null ? 'an entry' : shown(name)}: ${res.error}`,
          ) + (res.code ? ` [${res.code}]` : ''),
        );
      } else {
        counts[kind].imported++;
        const newId = isRecord(res.data) ? res.data['id'] : undefined;
        if (typeof newId === 'string') {
          created.push({ kind: kind === 'jobs' ? 'job' : 'workflow', id: newId, name, index });
        }
        if (name !== null) {
          existing[kind].add(name);
          const id = newId;
          if (kind === 'jobs' && typeof id === 'string') {
            jobIdsByName.set(name, [...(jobIdsByName.get(name) ?? []), id]);
          }
        }
      }
    }
  };
  await importAll('jobs', jobs, (entry) => entry);
  // Steps and edges exactly as exported (step configs are `.strict()`); id,
  // timestamps and annotations are left to the server.
  await importAll('workflows', workflows, (entry) =>
    isRecord(entry)
      ? Object.fromEntries(
          WORKFLOW_CREATE_FIELDS.filter((k) => k in entry).map((k) => [k, entry[k]]),
        )
      : entry,
  );

  return { counts, replaced, created };
}

/** One entry `importEntries` created. */
interface CreatedEntry {
  kind: EntryKind;
  id: string;
  name: string | null;
  /** Its position in the jobs / workflows list that was imported. */
  index: number;
}

async function importJobs(
  file: string,
  opts: { allowDuplicates?: boolean; replace?: boolean } = {},
): Promise<void> {
  const { readFileSync } = await import('node:fs');

  if (opts.replace === true && opts.allowDuplicates === true) {
    console.error(chalk.red('Error: --replace and --allow-duplicates cannot be combined.'));
    process.exit(EXIT_ERROR);
  }

  let rawData: string;
  try {
    rawData = readFileSync(file, 'utf-8');
  } catch {
    console.error(chalk.red(`Error: Could not read file "${file}"`));
    process.exit(EXIT_ERROR);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    console.error(chalk.red('Error: File contains invalid JSON.'));
    process.exit(EXIT_ERROR);
  }
  let jobs: unknown[];
  let workflows: unknown[];
  if (Array.isArray(parsed)) {
    // A file from an older version: jobs only.
    jobs = parsed;
    workflows = [];
  } else if (
    isRecord(parsed) &&
    parsed['formatVersion'] === EXPORT_FORMAT_VERSION &&
    Array.isArray(parsed['jobs']) &&
    Array.isArray(parsed['workflows'])
  ) {
    jobs = parsed['jobs'];
    workflows = parsed['workflows'];
  } else {
    console.error(
      chalk.red(
        'Error: File is not a SyncVault export (a "syncvault export" file or a JSON array of jobs).',
      ),
    );
    process.exit(EXIT_ERROR);
  }

  const { counts, replaced } = await importEntries(jobs, workflows, opts).catch(exitOnApiError);
  const failed = counts.jobs.failed + counts.workflows.failed;
  const skipped = counts.jobs.skipped + counts.workflows.skipped;
  console.log(
    chalk.green(
      `Imported ${counts.jobs.imported} job(s) and ${counts.workflows.imported} workflow(s).`,
    ) +
      (replaced > 0 ? chalk.green(` ${replaced} replaced.`) : '') +
      (skipped > 0 ? chalk.gray(` ${skipped} skipped (already there).`) : '') +
      (failed > 0 ? chalk.red(` ${failed} failed.`) : ''),
  );

  if (failed > 0) {
    process.exit(EXIT_ERROR);
  }
}

// ---------------------------------------------------------------------------
// Desktop app → service (field feedback 2026-12, WP7)
// ---------------------------------------------------------------------------

/** What `migrateDesktopConfig` did. */
export interface MigrationResult {
  jobs: ImportCounts;
  workflows: ImportCounts;
  /** The app's stored allowlist entries added to the service's list. */
  allowlistAdded: string[];
  /** App allowlist entries the service refuses (system folder, network path, unreachable). */
  allowlistRefused: string[];
  /**
   * Review B4: folders of the migrated entries the app's EFFECTIVE list
   * allowed (its stored list, or its computed defaults), added one by one.
   */
  foldersAdded: string[];
  /** Folders of the migrated entries the service's allowlist does not cover. */
  notAllowed: string[];
  /** Review B5: steps that failed — reported, never an exit. */
  errors: string[];
  /**
   * Review round 2 (R1): a FOREIGN database's allowlist entries and the
   * folders of its entries the service does not cover — never applied by
   * the migration itself (`foreignMigrationStep` asks first).
   */
  pending?: ForeignPending;
}

/**
 * Round 3, T1: an entry of a foreign database that was switched on there —
 * imported switched OFF, switched on only after the confirmation. `folders`:
 * the folders it names (their grants are previewed with it).
 */
export interface ForeignEntry {
  kind: EntryKind;
  id: string;
  name: string;
  folders: string[];
}

/** What a foreign database asks for before its entries may run. */
export interface ForeignPending {
  roots: string[];
  folders: string[];
  enable?: ForeignEntry[];
}

/** Whether the APP allowed `folder`: its own policy check against its effective list. */
function appAllowed(folder: string, effectiveRoots: readonly string[]): boolean {
  if (effectiveRoots.length === 0) return false;
  try {
    resolveSafePath(folder, { allowedRoots: [...effectiveRoots] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the desktop app's jobs and workflows over into the RUNNING, verified
 * service — through its API (`importEntries`, the same path as `import`),
 * never by writing its database. Names the service has already are skipped.
 * The app's stored allowlist entries are added to the service's list (the
 * FULL list is sent: a PUT replaces it). Review B4: a folder the entries use
 * that the service does not cover but the APP allowed (stored list or its
 * computed defaults — the service's default list is empty) is added too, as
 * that folder. Every folder is then checked by the service itself.
 * Review B5: a failed request is collected in `errors`, never an exit.
 */
/** T1: the created entries of `config` that were switched on in the foreign database. */
function foreignEntriesToEnable(config: DesktopConfig, created: CreatedEntry[]): ForeignEntry[] {
  const out: ForeignEntry[] = [];
  for (const c of created) {
    const job = c.kind === 'job' ? config.jobs[c.index] : undefined;
    const workflow = c.kind === 'workflow' ? config.workflows[c.index] : undefined;
    const original = job ?? workflow;
    if (original === undefined || original.enabled === false) continue;
    const folders = desktopConfigFolders({
      jobs: job === undefined ? [] : [job],
      workflows: workflow === undefined ? [] : [workflow],
    });
    out.push({ kind: c.kind, id: c.id, name: c.name ?? original.name, folders });
  }
  return out;
}

export async function migrateDesktopConfig(config: DesktopConfig): Promise<MigrationResult> {
  const mode: ApiFetchMode = { exitOnUnreachable: false };
  const errors: string[] = [];
  const failed = (step: string, err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(`${step}: ${message}`);
    console.error(chalk.red(`  ✗ ${step}: ${message}`));
  };
  const none: ImportCounts = { imported: 0, skipped: 0, failed: 0 };
  let counts: Record<'jobs' | 'workflows', ImportCounts> = { jobs: none, workflows: none };
  let created: CreatedEntry[] = [];
  // Round 3, T1: a foreign database's entries arrive switched OFF — its
  // triggers must not fire before the operator confirmed them.
  const foreign = config.foreign === true;
  const off = (entry: unknown): unknown => (isRecord(entry) ? { ...entry, enabled: false } : entry);
  try {
    ({ counts, created } = await importEntries(
      foreign ? config.jobs.map(off) : config.jobs,
      foreign ? config.workflows.map(off) : config.workflows,
      {},
      mode,
    ));
  } catch (err) {
    failed('taking the jobs and workflows over', err);
  }
  const allowlistAdded: string[] = [];
  const allowlistRefused: string[] = [];
  const foldersAdded: string[] = [];
  const notAllowed: string[] = [];
  if (config.foreign === true) {
    // Review round 2 (R1): a foreign database changes no allowlist — what it
    // would add is returned as `pending`, nothing is sent.
    const pending: Required<ForeignPending> = {
      roots: [],
      folders: [],
      enable: foreignEntriesToEnable(config, created),
    };
    try {
      const current = await requestAllowedRoots(mode);
      for (const root of config.allowedRoots) {
        if ([...current.roots, ...pending.roots].some((r) => sameEntry(r, root))) continue;
        const check = await requestFolderCheck(root, mode);
        if (check.status === 'not-allowed') pending.roots.push(root);
        else if (check.status !== 'allowed') allowlistRefused.push(root);
      }
      for (const folder of desktopConfigFolders(config)) {
        const check = await requestFolderCheck(folder, mode);
        if (check.status === 'allowed') continue;
        notAllowed.push(folder);
        const coveredByPending = pending.roots.some((r) => isPathWithinRoot(folder, r));
        if (check.status === 'not-allowed' && !coveredByPending) pending.folders.push(folder);
      }
    } catch (err) {
      failed("checking the foreign database's folders", err);
    }
    return {
      ...counts,
      allowlistAdded,
      allowlistRefused,
      foldersAdded,
      notAllowed,
      errors,
      pending,
    };
  }
  try {
    const current = await requestAllowedRoots(mode);
    for (const root of config.allowedRoots) {
      if ([...current.roots, ...allowlistAdded].some((r) => sameEntry(r, root))) continue;
      const check = await requestFolderCheck(root, mode);
      if (check.status === 'not-allowed') allowlistAdded.push(root);
      else if (check.status !== 'allowed') allowlistRefused.push(root);
    }
    if (allowlistAdded.length > 0) {
      await requestPutAllowedRoots([...current.roots, ...allowlistAdded], mode);
    }
    const folders = desktopConfigFolders(config);
    for (const folder of folders) {
      const check = await requestFolderCheck(folder, mode);
      if (check.status === 'not-allowed' && appAllowed(folder, config.effectiveRoots)) {
        foldersAdded.push(folder);
      }
    }
    if (foldersAdded.length > 0) {
      const now = await requestAllowedRoots(mode);
      await requestPutAllowedRoots([...now.roots, ...foldersAdded], mode);
    }
    for (const folder of folders) {
      if ((await requestFolderCheck(folder, mode)).status !== 'allowed') notAllowed.push(folder);
    }
  } catch (err) {
    failed("taking the app's folder list over", err);
  }
  return {
    ...counts,
    allowlistAdded,
    allowlistRefused,
    foldersAdded,
    notAllowed,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Job management: job add | remove | set | show, workflow remove | set
// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP5): an admin on a server without a logged-in user
// could list, run, export and import — but not create, delete or switch off a
// single job without the GUI or a hand-built import file. Everything goes
// through `apiFetch` (token + identity check); the service has the last word
// on every value.

/** How the CLI asks "are you sure?". Mutable only so specs can stand in a console. */
export const cliPrompt = {
  interactive: (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: async (question: string): Promise<string> => {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  },
};

type EntryKind = 'job' | 'workflow';

interface NamedEntry {
  id: string;
  name: string;
}

/** Print a refused request: the service's message, its code and Zod's details. */
function printApiError(res: ApiResponse): void {
  console.error(
    chalk.red(`Error: ${res.error ?? 'unknown error'}`) + (res.code ? ` [${res.code}]` : ''),
  );
  for (const issue of res.details ?? []) {
    if (!isRecord(issue)) continue;
    const at = Array.isArray(issue['path']) ? issue['path'].join('.') : '';
    const message = typeof issue['message'] === 'string' ? issue['message'] : '';
    console.error(chalk.red(`  ${at ? `${at}: ` : ''}${message}`));
  }
}

/**
 * A job or workflow named on the command line: its full id, the 8-character id
 * `list` shows (any unique prefix of 4+), or its exact name. Two matches are
 * refused with their ids — a delete must never pick one of two by chance.
 */
async function resolveEntry(kind: EntryKind, ref: string): Promise<NamedEntry> {
  const res = await apiFetch<NamedEntry[]>(`/api/${kind}s`);
  if (res.error !== undefined) {
    printApiError(res);
    process.exit(EXIT_ERROR);
  }
  const all = res.data ?? [];
  const exact = all.find((e) => e.id === ref);
  if (exact !== undefined) return exact;
  const matches = all.filter((e) => e.name === ref || (ref.length >= 4 && e.id.startsWith(ref)));
  const [only, ...more] = matches;
  if (only === undefined) {
    console.error(
      chalk.red(
        `Error: no ${kind} with the name or id "${ref}". ` +
          (kind === 'job' ? '"syncvault list" shows the jobs.' : '"syncvault export" shows them.'),
      ),
    );
    process.exit(EXIT_ERROR);
  }
  if (more.length > 0) {
    console.error(
      chalk.red(`Error: "${ref}" matches ${matches.length} ${kind}s — give the id of one:`),
    );
    for (const e of matches) console.error(`  ${e.id}  ${e.name}`);
    process.exit(EXIT_ERROR);
  }
  return only;
}

/** Folders the service may not use yet, with what to do about it. */
async function warnAboutFolderAccess(folders: readonly string[]): Promise<void> {
  for (const folder of folders) {
    const res = await apiFetch<{ status: string; access?: string }>(
      '/api/settings/allowed-roots/check',
      { method: 'POST', body: JSON.stringify({ path: folder }) },
    );
    const status = res.data?.status;
    const name = shown(folder);
    if (status === 'not-allowed') {
      console.error(
        chalk.yellow(
          `  ! ${name} is not in the service's folder list — the job will not run until it is.\n` +
            `    Allow it:                         syncvault allow ${name}\n` +
            `    and give the service account NTFS access: syncvault service grant ${name}`,
        ),
      );
    } else if (status === 'denied') {
      console.error(
        chalk.yellow(`  ! ${name} is a system or network path the service never uses.`),
      );
    } else if (status === 'unreachable') {
      console.error(chalk.yellow(`  ! The drive of ${name} does not answer.`));
    } else if (res.data?.access === 'missing') {
      console.error(chalk.yellow(`  ! ${name} does not exist yet.`));
    } else if (res.data?.access === 'no-access') {
      // Round 3, T2: allowed, but the service account cannot open it yet.
      console.error(
        chalk.yellow(
          `  ! The service account cannot open ${name} yet.\n` +
            `    Give it NTFS access: syncvault service grant ${name}`,
        ),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// allow / disallow — the service's folder allowlist (field feedback WP5b)
// ---------------------------------------------------------------------------
// In service mode the list starts EMPTY, and until now only the paired app
// could edit it. Same two rules as the app (CLAUDE.md, "The allowlist is
// reachable from the UI, and `PUT` replaces the whole list"): GET the full
// effective list and PUT the full list — a delta would freeze a list without
// the computed defaults — and ask the service whether a folder is covered,
// never decide that here (case folding, links and drive letters live in the
// service's policy).

/**
 * WP9 (field report): SyncVault.exe is a Windows GUI binary — started from a
 * console with ELECTRON_RUN_AS_NODE, its output never reaches that console.
 */
const PROGRAM_HELP_TEXT = `
On Windows run the CLI as syncvault.cmd from the install folder, e.g.
  & "C:\\Program Files\\SyncVault\\syncvault.cmd" status
not SyncVault.exe directly: that is a GUI program, and its output is lost in a console.
The setup option "SyncVault-Befehl zur PATH-Variable hinzufügen" (or /PATH=1) puts the
folder on PATH, so plain "syncvault ..." works in new consoles.`;

const ALLOW_HELP_TEXT = `
Two separate permissions — a folder used by a job in service mode usually needs BOTH:
  syncvault allow "<folder>"          SyncVault's own folder list: which folders jobs may use
                                      at all (the app's Einstellungen → Ordner & Zugriff).
  syncvault service grant "<folder>"  Windows (NTFS) rights for the service account on it.

The list is replaced as a whole: allow/disallow read the current list first and send it back
complete, so the default folders stay. "syncvault allow --list" shows it.`;

interface AllowedRootsAnswer {
  roots: string[];
  stored: boolean;
}

/** Throws {@link CliApiError}; `fetchAllowedRoots` is the exiting form. */
async function requestAllowedRoots(mode: ApiFetchMode = {}): Promise<AllowedRootsAnswer> {
  const res = await apiFetch<string[]>('/api/settings/allowed-roots', undefined, mode);
  if (res.error !== undefined || !Array.isArray(res.data)) {
    throw new CliApiError(res.error !== undefined ? res : { error: 'no folder list received' });
  }
  // `stored` sits next to `data` (the app's `request` unwraps `data` only).
  const stored = isRecord(res) && res['stored'] === true;
  return { roots: res.data, stored };
}

async function fetchAllowedRoots(): Promise<AllowedRootsAnswer> {
  return requestAllowedRoots().catch(exitOnApiError);
}

/** Throws {@link CliApiError}; `putAllowedRoots` is the exiting form. */
async function requestPutAllowedRoots(
  roots: readonly string[],
  mode: ApiFetchMode = {},
): Promise<void> {
  const res = await apiFetch(
    '/api/settings/allowed-roots',
    { method: 'PUT', body: JSON.stringify({ roots }) },
    mode,
  );
  if (res.error !== undefined) throw new CliApiError(res);
}

async function putAllowedRoots(roots: readonly string[]): Promise<void> {
  await requestPutAllowedRoots(roots).catch(exitOnApiError);
}

interface PathCheck {
  status: string;
  reason?: string;
}

/** Throws {@link CliApiError}; `checkFolder` is the exiting form. */
async function requestFolderCheck(folder: string, mode: ApiFetchMode = {}): Promise<PathCheck> {
  const res = await apiFetch<PathCheck>(
    '/api/settings/allowed-roots/check',
    { method: 'POST', body: JSON.stringify({ path: folder }) },
    mode,
  );
  if (res.error !== undefined || res.data === undefined) {
    throw new CliApiError(
      res.error !== undefined ? res : { error: 'no answer from the folder check' },
    );
  }
  return res.data;
}

async function checkFolder(folder: string): Promise<PathCheck> {
  return requestFolderCheck(folder).catch(exitOnApiError);
}

function printAllowedRoots(answer: AllowedRootsAnswer): void {
  console.log(
    answer.stored
      ? chalk.bold('Allowed folders (stored list):')
      : chalk.bold(
          "Allowed folders (computed default — nothing stored yet; from the service account's " +
            'profile, empty for a hardened service):',
        ),
  );
  if (answer.roots.length === 0) console.log('  (none — every job folder must be allowed)');
  for (const root of answer.roots) console.log(`  ${root}`);
}

async function allowFolders(folders: readonly string[], opts: { list?: boolean }): Promise<void> {
  if (folders.length === 0) {
    if (opts.list === true) {
      printAllowedRoots(await fetchAllowedRoots());
      return;
    }
    console.error(chalk.red('Error: name at least one folder, or --list to show the list.'));
    process.exit(EXIT_ERROR);
  }

  const current = await fetchAllowedRoots();
  const toAdd: string[] = [];
  const refused: string[] = [];
  for (const folder of [...new Set(folders.map((f) => path.resolve(f)))]) {
    const check = await checkFolder(folder);
    if (check.status === 'allowed') {
      console.log(chalk.gray(`  = ${folder} is already allowed`));
    } else if (check.status === 'not-allowed') {
      toAdd.push(folder);
    } else if (check.status === 'denied') {
      refused.push(
        `  ✗ ${folder}: ` +
          (check.reason === 'network-path'
            ? 'a network path (network-path) — register its share first (Windows only), then allow folders on it'
            : 'a system folder SyncVault never uses (protected)'),
      );
    } else if (check.status === 'unreachable') {
      refused.push(`  ✗ ${folder}: its drive does not answer (unreachable)`);
    } else {
      refused.push(`  ✗ ${folder}: ${check.status}`);
    }
  }
  if (refused.length > 0) {
    console.error(chalk.red('Error: not allowed — the folder list was left unchanged:'));
    for (const line of refused) console.error(chalk.red(line));
    process.exit(EXIT_ERROR);
  }
  if (toAdd.length > 0) {
    await putAllowedRoots([...current.roots, ...toAdd]);
    for (const folder of toAdd) console.log(chalk.green(`  + ${folder}`));
  }
  for (const folder of toAdd) {
    console.log(
      chalk.gray(
        `    In service mode the service account also needs NTFS rights: ` +
          `syncvault service grant "${folder}"`,
      ),
    );
  }
  if (opts.list === true) printAllowedRoots(await fetchAllowedRoots());
}

/** Same entry, spelled with or without a trailing separator (and any case on Windows). */
function sameEntry(a: string, b: string): boolean {
  const norm = (p: string): string =>
    process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  return norm(a) === norm(b);
}

async function disallowFolders(folders: readonly string[]): Promise<void> {
  const current = await fetchAllowedRoots();
  const remove = new Set<string>();
  const unknown: string[] = [];
  for (const folder of folders) {
    const entry = current.roots.find((root) => sameEntry(root, folder));
    if (entry === undefined) unknown.push(folder);
    else remove.add(entry);
  }
  if (unknown.length > 0) {
    console.error(
      chalk.red('Error: not an entry of the folder list — nothing was changed:\n') +
        unknown.map((f) => chalk.red(`  ${f}`)).join('\n'),
    );
    printAllowedRoots(current);
    process.exit(EXIT_ERROR);
  }

  // Name the jobs that will stop running — the app shows the same before a removal.
  const usage = await apiFetch<Array<{ root: string; entities: Array<{ name: string }> }>>(
    '/api/settings/allowed-roots/usage',
  );
  await putAllowedRoots(current.roots.filter((root) => !remove.has(root)));
  for (const root of remove) {
    console.log(chalk.green(`  - ${root}`));
    const users = usage.data?.find((u) => u.root === root)?.entities ?? [];
    if (users.length > 0) {
      console.error(
        chalk.yellow(
          `    ! used by: ${users.map((u) => u.name).join(', ')} — these stop running ` +
            'unless another entry covers their folders.',
        ),
      );
    }
  }
}

/** The scheduler's own check (node-cron, via the shared trigger schema). */
function assertRunnableCron(cron: string): void {
  if (!TriggerSchema.safeParse({ type: TriggerType.Schedule, cron }).success) {
    console.error(
      chalk.red(
        `Error: "${cron}" is not a cron expression the scheduler can run ` +
          '(five fields, e.g. "0 1 * * *" = every night at 01:00).',
      ),
    );
    process.exit(EXIT_ERROR);
  }
}

interface JobAddOptions {
  name: string;
  source: string;
  dest: string;
  type?: string;
  cron?: string;
  disabled?: boolean;
  conflict?: string;
  deleteOrphans?: boolean;
}

/**
 * `syncvault job add` — what the user leaves out comes from
 * `NEW_JOB_DEFAULTS` in core, the same defaults the app's job builder uses.
 */
async function addJob(opts: JobAddOptions): Promise<void> {
  const type = JobTypeSchema.safeParse(opts.type ?? NEW_JOB_DEFAULTS.type);
  if (!type.success) {
    console.error(chalk.red(`Error: --type must be one of ${Object.values(JobType).join(', ')}.`));
    process.exit(EXIT_ERROR);
  }
  const conflict = ConflictStrategySchema.safeParse(
    opts.conflict ?? NEW_JOB_DEFAULTS.conflictStrategy,
  );
  if (!conflict.success) {
    console.error(
      chalk.red(`Error: --conflict must be one of ${Object.values(ConflictStrategy).join(', ')}.`),
    );
    process.exit(EXIT_ERROR);
  }
  if (opts.cron !== undefined) assertRunnableCron(opts.cron);
  // Review C1/D1: without --cron the job watches its source for changes — a
  // watcher is never put on a network share, so such a job would never run.
  if (opts.cron === undefined && isNetworkPath(opts.source.trim())) {
    console.error(
      chalk.red(
        'Error: a source on a network share cannot be watched for changes — ' +
          'give it a schedule, e.g. --cron "0 1 * * *" (every night at 01:00).',
      ),
    );
    process.exit(EXIT_ERROR);
  }

  const body = {
    name: opts.name,
    type: type.data,
    source: { type: 'local', path: opts.source },
    destination: { type: 'local', path: opts.dest },
    triggers:
      opts.cron !== undefined
        ? [{ type: TriggerType.Schedule, cron: opts.cron }]
        : triggersForWatchEvents(NEW_JOB_DEFAULTS.watchEvents),
    filters: newJobFilters(type.data),
    options: {
      conflictStrategy: conflict.data,
      deleteOrphans: opts.deleteOrphans ?? newJobDeleteOrphans(type.data),
    },
    enabled: opts.disabled !== true,
  };
  const res = await apiFetch<{ id: string; name: string }>('/api/jobs', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (res.error !== undefined) {
    printApiError(res);
    process.exit(EXIT_ERROR);
  }
  console.log(chalk.green(`Job created: ${res.data?.name ?? opts.name} (${res.data?.id ?? '?'})`));
  await warnAboutFolderAccess([opts.source, opts.dest]);
}

/**
 * How many files of `id`'s runs sit in the undo trash (`GET /api/undo/owners`);
 * null when the service does not say. Review B6.
 */
async function undoTrashCount(id: string): Promise<number | null> {
  const res = await apiFetch<unknown[]>('/api/undo/owners');
  if (res.error !== undefined || !Array.isArray(res.data)) return null;
  const owner = res.data.find((o) => isRecord(o) && o['id'] === id);
  if (owner === undefined) return 0;
  const count = isRecord(owner) ? owner['count'] : undefined;
  return typeof count === 'number' ? count : null;
}

/**
 * `syncvault job remove` / `workflow remove`: asks unless --yes; never
 * guesses. Review B6: the DELETE removes the entry's undo trash too — the
 * question says so (with the count the service reports) and `--keep-undo`
 * keeps it (`?keepUndo=true`).
 */
async function removeEntry(
  kind: EntryKind,
  ref: string,
  opts: { yes?: boolean; keepUndo?: boolean },
): Promise<void> {
  const target = await resolveEntry(kind, ref);
  // Security review S3: the name comes from the database — printed escaped.
  const label = `${kind} ${shown(target.name)} (${shown(target.id)})`;
  const keepUndo = opts.keepUndo === true;
  const files = await undoTrashCount(target.id);
  const trash =
    files === null || files === 0 ? 'its undo trash' : `its undo trash (${files} files)`;
  if (opts.yes !== true) {
    if (!cliPrompt.interactive()) {
      console.error(chalk.red(`Error: not removing ${label} without confirmation — add --yes.`));
      process.exit(EXIT_ERROR);
    }
    const answer = await cliPrompt.ask(
      `Remove ${label}? A running run is stopped; its run history goes with it` +
        (keepUndo
          ? `; ${trash} is kept (--keep-undo). [y/N] `
          : ` and ${trash} is deleted too (--keep-undo keeps it). [y/N] `),
    );
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.error('Not removed.');
      process.exit(EXIT_ERROR);
    }
  }
  const query = keepUndo ? '?keepUndo=true' : '';
  const res = await apiFetch(`/api/${kind}s/${encodeURIComponent(target.id)}${query}`, {
    method: 'DELETE',
  });
  if (res.error !== undefined) {
    printApiError(res);
    process.exit(EXIT_ERROR);
  }
  const trashDone = keepUndo
    ? `${trash.replace(/^its/, 'Its')} was kept.`
    : files === 0
      ? ''
      : `${trash.replace(/^its/, 'Its')} deleted.`;
  console.log(chalk.green(`Removed ${label}.${trashDone === '' ? '' : ` ${trashDone}`}`));
}

interface JobSetOptions {
  enabled?: string;
  cron?: string;
  name?: string;
}

/**
 * `syncvault job set` — PUT /api/jobs/:id updates only the fields it is sent,
 * so the body carries only what changes. `--cron` replaces the schedule and
 * keeps every other trigger (a "manual only" marker goes: the job now has one).
 */
async function setJob(ref: string, opts: JobSetOptions): Promise<void> {
  const update: Record<string, unknown> = {};
  if (opts.enabled !== undefined) {
    if (opts.enabled !== 'true' && opts.enabled !== 'false') {
      console.error(chalk.red('Error: --enabled takes true or false.'));
      process.exit(EXIT_ERROR);
    }
    update['enabled'] = opts.enabled === 'true';
  }
  if (opts.name !== undefined) update['name'] = opts.name;
  if (opts.cron !== undefined) assertRunnableCron(opts.cron);
  if (Object.keys(update).length === 0 && opts.cron === undefined) {
    console.error(chalk.red('Error: nothing to change — give --enabled, --cron or --name.'));
    process.exit(EXIT_ERROR);
  }

  const target = await resolveEntry('job', ref);
  if (opts.cron !== undefined) {
    const current = await apiFetch<{ triggers?: unknown[] }>(
      `/api/jobs/${encodeURIComponent(target.id)}`,
    );
    if (current.error !== undefined) {
      printApiError(current);
      process.exit(EXIT_ERROR);
    }
    const kept = (current.data?.triggers ?? []).filter(
      (t) =>
        !isRecord(t) || (t['type'] !== TriggerType.Schedule && t['type'] !== TriggerType.Manual),
    );
    update['triggers'] = [{ type: TriggerType.Schedule, cron: opts.cron }, ...kept];
  }
  const res = await apiFetch(`/api/jobs/${encodeURIComponent(target.id)}`, {
    method: 'PUT',
    body: JSON.stringify(update),
  });
  if (res.error !== undefined) {
    printApiError(res);
    process.exit(EXIT_ERROR);
  }
  console.log(chalk.green(`Job updated: ${shown(target.name)} (${target.id})`));
  // Round 3, T2: grants and readiness (reconfigure, the app) count switched-on
  // entries only — a job switched on now says what its folders still need.
  if (update['enabled'] === true) {
    const job = await apiFetch<{ source?: unknown; destination?: unknown }>(
      `/api/jobs/${encodeURIComponent(target.id)}`,
    );
    const local = [job.data?.source, job.data?.destination].flatMap((loc) =>
      isRecord(loc) && loc['type'] === 'local' && typeof loc['path'] === 'string'
        ? [loc['path']]
        : [],
    );
    await warnAboutFolderAccess(local);
  }
}

/**
 * `syncvault workflow set <workflow> --enabled true|false` (round 4, U9) —
 * PATCH /api/workflows/:id with that one field. The foreign-migration
 * summary points here to switch a workflow on; folders it needs are then
 * granted by `service reconfigure` (switched-on entries only, T2).
 */
async function setWorkflow(ref: string, opts: { enabled?: string }): Promise<void> {
  if (opts.enabled !== 'true' && opts.enabled !== 'false') {
    console.error(
      chalk.red(
        opts.enabled === undefined
          ? 'Error: nothing to change — give --enabled true or false.'
          : 'Error: --enabled takes true or false.',
      ),
    );
    process.exit(EXIT_ERROR);
  }
  const enabled = opts.enabled === 'true';
  const target = await resolveEntry('workflow', ref);
  const res = await apiFetch(`/api/workflows/${encodeURIComponent(target.id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ enabled }),
  });
  if (res.error !== undefined) {
    printApiError(res);
    process.exit(EXIT_ERROR);
  }
  console.log(
    chalk.green(
      `Workflow ${enabled ? 'switched on' : 'switched off'}: ${shown(target.name)} (${target.id})`,
    ),
  );
}

/** `syncvault job show` — the job as the API returns it (credentials redacted there). */
async function showJob(ref: string): Promise<void> {
  const target = await resolveEntry('job', ref);
  const res = await apiFetch<unknown>(`/api/jobs/${encodeURIComponent(target.id)}`);
  if (res.error !== undefined) {
    printApiError(res);
    process.exit(EXIT_ERROR);
  }
  console.log(JSON.stringify(res.data, null, 2));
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

/** Review 2026-11-12 #97: why a restore source was refused, in words. */
const RESTORE_REFUSAL_TEXT: Record<ConfigRestoreRefusal, string> = {
  'not-a-syncvault-db': 'this file is not a SyncVault configuration database.',
  'schema-too-new':
    'this backup comes from a newer SyncVault version. Update SyncVault first, then restore.',
  'manifest-mismatch':
    'the backup file no longer matches the checksum in its manifest.json (damaged or changed).',
};

async function restoreBackup(source: string, opts: { service?: boolean }): Promise<void> {
  // Restore is an OFFLINE operation: the service/app must not hold the DB.
  const health = await fetch(`${API_BASE}/health`).then(
    () => true,
    () => false,
  );
  if (health) {
    console.error(
      chalk.red(
        'Refusing to restore while SyncVault is running.\n' +
          'Close the app, or stop the service first:  syncvault service stop',
      ),
    );
    process.exit(EXIT_ERROR);
  }

  // SVC-13 (review 2026-10-03): the target used to be the SERVICE database,
  // always. Run from an ordinary prompt that created `ProgramData\SyncVault`
  // owned by the user — a directory the service then refuses to adopt (S4),
  // so the next start failed. The desktop app's own database is the default;
  // the service database is chosen explicitly. The target directory must
  // already exist: the CLI never creates a data directory, because whoever
  // creates it owns it.
  const dbPath = opts.service ? getDbPath() : getAppDbPath();
  const targetDir = path.dirname(dbPath);
  const { stat } = await import('node:fs/promises');
  const dirOk = await stat(targetDir).then(
    (st) => st.isDirectory(),
    () => false,
  );
  if (!dirOk) {
    console.error(chalk.red(`The SyncVault data directory does not exist: ${targetDir}`));
    console.error(
      chalk.gray(
        opts.service
          ? '  Install and start the service once (syncvault service install), then retry from ' +
              'an Administrator prompt.'
          : '  Start the SyncVault app once so it creates its data, or use --service for the ' +
              'Windows Service database.',
      ),
    );
    process.exit(EXIT_ERROR);
  }

  const { ConfigBackupService, ConfigRestoreRefusedError, createConsoleLogger } =
    await import('@syncvault/core');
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
    // Review 2026-11-12 #45: never taken from the backup — say so.
    console.log(
      chalk.yellow(
        'The service token and paired apps were not taken from the backup: the service ' +
          'issues a new token at its next start.',
      ),
    );
    if (opts.service) {
      // Review 2026-11-12 #164: the command as printed must run — it needs the SID.
      console.log(
        chalk.gray(
          '  Pair each desktop app again: in the app ("Mit Dienst verbinden"), or here with ' +
            '"syncvault service pair --user-sid <SID>" — the user sees their SID with ' +
            '"whoami /user".',
        ),
      );
    }
  } catch (err) {
    if (err instanceof ConfigRestoreRefusedError) {
      console.error(chalk.red(`Restore refused: ${RESTORE_REFUSAL_TEXT[err.reason]}`));
      console.error(chalk.gray('  Nothing was changed.'));
      process.exit(EXIT_ERROR);
    }
    console.error(chalk.red(`Restore failed: ${err instanceof Error ? err.message : String(err)}`));
    if (opts.service && process.platform === 'win32') {
      console.error(chalk.gray('  The service database needs an Administrator prompt.'));
    }
    process.exit(EXIT_ERROR);
  }
}

// ---------------------------------------------------------------------------
// Completion
// ---------------------------------------------------------------------------

const SHELL_COMMANDS = [
  'list',
  'run',
  'job',
  'workflow',
  'allow',
  'disallow',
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
          '    service) COMPREPLY=($(compgen -W "install uninstall start stop status pair clients unpair reconfigure grant" -- "$cur")) ; return ;;',
          '    job) COMPREPLY=($(compgen -W "add remove set show" -- "$cur")) ; return ;;',
          '    workflow) COMPREPLY=($(compgen -W "remove" -- "$cur")) ; return ;;',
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
          "  _arguments '1:command:->command' '2:subcommand:->subcommand'",
          '  case $state in',
          '    command)',
          '      local commands',
          '      commands=(',
          "        'list:List all configured jobs'",
          "        'run:Trigger a job run'",
          "        'job:Add, remove, change or show a job'",
          "        'workflow:Remove a workflow'",
          "        'allow:Allow folders for jobs (service folder list)'",
          "        'disallow:Remove folders from the service folder list'",
          "        'status:Show service status'",
          "        'logs:Show recent logs'",
          "        'service:Manage Windows service'",
          "        'export:Export jobs as JSON'",
          "        'import:Import jobs from a JSON file'",
          "        'backup:Create a config backup'",
          "        'restore:Restore the config database'",
          "        'completion:Output shell completion script'",
          '      )',
          "      _describe 'commands' commands",
          '    ;;',
          '    subcommand)',
          '      case $words[2] in',
          "        job) _values 'job command' add remove set show ;;",
          "        workflow) _values 'workflow command' remove ;;",
          '      esac',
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
          '  $words = @($commandAst.CommandElements | ForEach-Object { $_.ToString() })',
          "  $sub = $words.Count -gt 2 -or ($words.Count -eq 2 -and $wordToComplete -eq '')",
          "  if ($sub -and $words[1] -eq 'job') { $commands = @('add', 'remove', 'set', 'show') }",
          "  elseif ($sub -and $words[1] -eq 'workflow') { $commands = @('remove', 'set') }",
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
    .version(SERVICE_VERSION)
    .addHelpText('after', PROGRAM_HELP_TEXT);

  program
    .command('list')
    .description('List all configured jobs')
    .action(async () => {
      await listJobs();
    });

  program
    .command('run')
    .description('Trigger a job run')
    .argument('<job>', 'Job id (or the 8 characters "list" shows) or exact name')
    .action(async (ref: string) => {
      await runJob(ref);
    });

  program
    .command('allow')
    .description("Add folders to the service's folder list (which folders jobs may use)")
    .argument('[folders...]', 'Folders to allow')
    .option('--list', 'Show the folder list (and whether it is stored or the computed default)')
    .addHelpText('after', ALLOW_HELP_TEXT)
    .action(async (folders: string[], opts: { list?: boolean }) => {
      await allowFolders(folders, opts);
    });

  program
    .command('disallow')
    .description("Remove folders from the service's folder list")
    .argument('<folders...>', 'Entries of the list (as "allow --list" shows them)')
    .addHelpText('after', ALLOW_HELP_TEXT)
    .action(async (folders: string[]) => {
      await disallowFolders(folders);
    });

  const job = program.command('job').description('Add, remove, change or show a job');
  job
    .command('add')
    .description('Create a job (defaults as in the app: copy, newer wins, runs on file changes)')
    .requiredOption('--name <name>', 'Job name')
    .requiredOption('--source <folder>', 'Source folder')
    .requiredOption('--dest <folder>', 'Destination folder')
    .option(
      '--type <type>',
      `${Object.values(JobType).join(' | ')} (default ${NEW_JOB_DEFAULTS.type}: copy, never deletes)`,
    )
    .option(
      '--cron <expr>',
      'Run on a schedule, e.g. "0 1 * * *" (default: on file changes; required for a network share)',
    )
    .option('--disabled', 'Create the job switched off')
    .option(
      '--conflict <strategy>',
      `${Object.values(ConflictStrategy).join(' | ')} (default ${NEW_JOB_DEFAULTS.conflictStrategy})`,
    )
    .option('--delete-orphans', 'Delete what is gone from the source (default: sync-one only)')
    .option('--no-delete-orphans', 'Never delete in the destination')
    .action(async (opts: JobAddOptions) => {
      await addJob(opts);
    });
  job
    .command('remove')
    .description('Delete a job (asks first; --yes on a non-interactive console)')
    .argument('<job>', 'Job id (or the 8 characters "list" shows) or exact name')
    .option('--yes', 'Do not ask')
    .option('--keep-undo', "Keep the job's undo trash (deleted with it otherwise)")
    .action(async (ref: string, opts: { yes?: boolean; keepUndo?: boolean }) => {
      await removeEntry('job', ref, opts);
    });
  job
    .command('set')
    .description('Change a job: switch it on/off, its schedule or its name')
    .argument('<job>', 'Job id (or the 8 characters "list" shows) or exact name')
    .option('--enabled <true|false>', 'Switch the job on or off')
    .option('--cron <expr>', 'Replace the schedule (other triggers stay)')
    .option('--name <name>', 'Rename the job')
    .action(async (ref: string, opts: JobSetOptions) => {
      await setJob(ref, opts);
    });
  job
    .command('show')
    .description('Print a job as JSON')
    .argument('<job>', 'Job id (or the 8 characters "list" shows) or exact name')
    .action(async (ref: string) => {
      await showJob(ref);
    });

  const workflow = program.command('workflow').description('Manage workflows (Sicherungen)');
  workflow
    .command('set')
    .description('Switch a workflow (Sicherung) on or off')
    .argument('<workflow>', 'Workflow id or exact name')
    .option('--enabled <true|false>', 'Switch the workflow on or off')
    .action(async (ref: string, opts: { enabled?: string }) => {
      await setWorkflow(ref, opts);
    });
  workflow
    .command('remove')
    .description('Delete a workflow (asks first; --yes on a non-interactive console)')
    .argument('<workflow>', 'Workflow id or exact name')
    .option('--yes', 'Do not ask')
    .option('--keep-undo', "Keep the workflow's undo trash (deleted with it otherwise)")
    .action(async (ref: string, opts: { yes?: boolean; keepUndo?: boolean }) => {
      await removeEntry('workflow', ref, opts);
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
    .description(
      'Manage Windows service (install|uninstall|start|stop|status|pair|clients|unpair|reconfigure|grant|revoke-grants|uninstall-backup|planned-stop)',
    )
    .argument('<action>', 'Action: install, uninstall, start, stop, status, pair, clients, unpair')
    .argument('[args...]', 'unpair: client id; grant: folders')
    .option('--user-sid <sid>', 'pair: the SID of the user whose desktop app may connect')
    .option('--name <name>', 'pair: a label for the paired client')
    .option(
      '--force',
      'reconfigure: switch even if job folders would stop working, or away from a custom ' +
        'service account; install: re-register over a custom service account (the job-folder ' +
        'check still keeps it on LocalSystem until the folders are ready)',
    )
    .option(
      '--migrate-desktop-jobs [path]',
      "install: take the desktop app's jobs and workflows over into the service (default: " +
        "this user's app database; without the option a console asks when it has any). Another " +
        "user's database: jobs only — its folders are allowed and granted only after a console " +
        'confirms the full list; never from a network path',
    )
    .option(
      '--migrate-desktop-jobs-if-present',
      'install: like --migrate-desktop-jobs, but no app database is no error (used by the setup)',
    )
    .option('--no-pair', 'install: do not pair the installing user with the service')
    .option(
      '--read-only',
      'grant: read & execute only (RX) — for a folder the jobs only read; without it the ' +
        "right follows the folder's role in the jobs (RX if only read, else modify)",
    )
    .option(
      '--modify',
      'grant: modify (M) regardless of the jobs — for a folder something else writes into ' +
        '(photo destination, config backup)',
    )
    .action(async (action: string, args: string[], opts: PairOptions) => {
      await manageService(action, args[0], opts, args);
    });

  program
    .command('export')
    .description('Export jobs and workflows as JSON')
    .option('--output <file>', 'Output file path (stdout if omitted)')
    .action(async (opts: { output?: string }) => {
      await exportJobs(opts);
    });

  program
    .command('import')
    .description('Import jobs and workflows from a "syncvault export" file')
    .argument('<file>', 'Path to the JSON file')
    .option('--allow-duplicates', 'Also import entries whose name already exists')
    .option(
      '--replace',
      'Replace a job whose name already exists, in place (same id and run history)',
    )
    .addHelpText('after', IMPORT_HELP_TEXT)
    .action(async (file: string, opts: { allowDuplicates?: boolean; replace?: boolean }) => {
      await importJobs(file, opts);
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
    .option('--service', 'Restore the Windows Service database instead of the app database')
    .action(async (source: string, opts: { service?: boolean }) => {
      await restoreBackup(source, opts);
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
