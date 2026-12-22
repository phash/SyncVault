// ---------------------------------------------------------------------------
// SyncVault — Sync Engine Service
// Orchestrates sync operations: scheduler, scanner, diff, executor
// ---------------------------------------------------------------------------

import { EventEmitter } from 'node:events';
import { lstat, stat, rm, rmdir } from 'node:fs/promises';
import { dirname, join, relative, isAbsolute, resolve as resolvePath, win32 } from 'node:path';
import type { FastifyInstance } from 'fastify';
import cron, { type ScheduledTask } from 'node-cron';
import type { FSWatcher } from 'chokidar';
import {
  JobScheduler,
  LOCATION_TYPE_UNSUPPORTED_CODE,
  FileScanner,
  DiffCalculator,
  hashEqualSizePairs,
  isDstShiftedPair,
  SyncExecutor,
  PauseController,
  WorkflowExecutor,
  RunStatus,
  JobType,
  LogLevel,
  TriggerType,
  resolveAllowedRootsForSync,
  resolveSafePath,
  isCanonicalPathWithin,
  createWorkflowWatchIgnore,
  watchSourceRoots,
  resolveWatchRoots,
  resolveWatchRootLimited,
  sweepExecutorTempFiles,
  findSyncRootOverlap,
  findUncAliasOverlap,
  type ShareAddressResolver,
  describeOverlap,
  SYNC_ROOTS_OVERLAP_CODE,
  probeRoots as defaultProbeRoots,
  probePolicyRoots,
  probeUnlessAborted,
  pauseEndsAt,
  parseHistoryRetentionDays,
  historyCutoff,
  volumeRootOf,
  RootUnreachableError,
  ROOT_UNREACHABLE_CODE,
  SyncVaultError,
  lateRunCronOptions,
  startDstGapGuard,
  parseUndoRetention,
  collectJobLocalPaths,
  collectWorkflowLocalPaths,
  sourceStepPath,
  isNetworkPath,
  uncAccessPermitted,
  linkLeadsOntoShareAsync,
  resolveSafePathAsync,
  WATCH_ON_NETWORK_SHARE_CODE,
  buildComparePreview,
} from '@syncvault/core';
import type {
  ComparePreview,
  DstGapGuard,
  DiffPlan,
  FileTree,
  ScannedFileTree,
  SyncPlan,
  RootProber,
  RootProbeResult,
  RunOwner,
  Trigger,
} from '@syncvault/core';
import type {
  Job,
  LogParams,
  Run,
  UndoItem,
  Workflow,
  SyncProgress,
  JobTriggerEvent,
  JobMissedEvent,
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from '@syncvault/core';
import type { Repositories } from '../server.js';
import { getFileLogger, logRouteError, logRouteWarn } from '../logger.js';
import {
  BACKUP_STAGING_SETTING,
  defaultStagingRoot as defaultStagingRootFor,
  findStagingConflicts,
  resolveStagingRoot,
} from '../backup-staging-root.js';
import { ProgressThrottle, bigFileUrgency } from '../progress-throttle.js';
import { JobStateError, JobStateErrorCode } from './job-state-error.js';
import { RUN_LOG_LINE_CODES, WorkflowRunLog } from './workflow-run-log.js';
import { LiveLogLimiter } from './live-log-limiter.js';
import { classifyDestinationRoot } from './destination-root.js';
import { RUN_ID_PATTERN, isStrictlyInside, locateUndoBackup } from './undo-trash-path.js';
import { NetworkShareConnectError, type ShareLease } from '../network-share-connect.js';
import { networkDriveTarget, type NetworkDriveTarget } from '../network-drive-target.js';
import { COMPARE_PREVIEW_MAX_ITEMS, SHUTDOWN_ROOT_PROBE_TIMEOUT_MS } from '../constants.js';

// Perf audit (2026-05) C1: coalesce the per-file `job:progress` stream to at
// most one emit per this interval before it fans out to WebSocket clients.
// ~10 fps is already beyond what the UI can paint; the executor's per-file
// `progress` events (which also drive the log buffer) are untouched.
const PROGRESS_THROTTLE_MS = 100;

// PERF-01 (v0.5.x): number of file copies/deletes the SyncExecutor processes
// concurrently. Overlaps per-file syscall latency so a many-small-file backup
// is bounded by the disk, not by serial syscall round-trips, while staying low
// enough not to thrash the disk queue or exhaust file descriptors.
const SYNC_FILE_CONCURRENCY = 4;

// UNDO-RETENTION-1: how often the expired-undo sweep runs. The undo backups
// carry a 30-day expiry; a 6h cadence keeps both the undo_items table and the
// on-disk undo-trash bounded without adding meaningful load.
const UNDO_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
/**
 * Review 2026-11-12 #14: the first undo sweep waits this long after start().
 * Its DB purge is synchronous, and start() runs — in embedded mode on the
 * Electron main thread — while the window loads.
 */
const UNDO_START_SWEEP_DELAY_MS = 5_000;
/**
 * Review 2026-11-12 #37: the run history is pruned once shortly after start
 * (later than the undo sweep, away from the window load) and then daily.
 */
const HISTORY_PRUNE_START_DELAY_MS = 20_000;
const HISTORY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** One chunk: this many runs, their logs at most this many rows at a time. */
const HISTORY_PRUNE_MAX_RUNS = 100;
const HISTORY_PRUNE_MAX_LOGS = 5_000;
/** #74: free pages given back per step after a prune (8 MiB at 4 KiB pages). */
const HISTORY_RECLAIM_PAGES = 2_048;

/**
 * Review 2026-11-12 #13: job ids whose folders may hold staging debris (JSON
 * list). Internal bookkeeping, persisted so a crash during the sweep does not
 * lose it; a job leaves the list only after its folders were swept.
 */
const TEMP_SWEEP_PENDING_KEY = 'temp_sweep_pending_jobs';
/** Set once every job has been queued for one full sweep (installs before #13). */
const TEMP_SWEEP_FULL_DONE_KEY = 'temp_sweep_full_done';
/**
 * Fix-up of review 2026-11-12 run 3: workflow copy / move / destination
 * folders are swept too. A workflow is queued as `workflow:<id>` in the same
 * list, and once every workflow on the first start that knows about them.
 */
const TEMP_SWEEP_WORKFLOWS_FULL_DONE_KEY = 'temp_sweep_workflows_full_done';
/**
 * Review 2026-11-12 #29: per queued id, how many starts walked its folders
 * without finishing (JSON map). After {@link TEMP_SWEEP_MAX_ATTEMPTS} the id
 * leaves the list — a tree too large for the entry limit or a staging file
 * locked for good must not cost a full walk at every start forever. A start
 * that could not reach the drive does not count: it walked nothing.
 */
const TEMP_SWEEP_ATTEMPTS_KEY = 'temp_sweep_attempts';
export const TEMP_SWEEP_MAX_ATTEMPTS = 5;
const WORKFLOW_SWEEP_PREFIX = 'workflow:';

function workflowSweepEntry(workflowId: string): string {
  return `${WORKFLOW_SWEEP_PREFIX}${workflowId}`;
}

/**
 * The folders a workflow's copy, move and destination steps write their
 * staging files into, as configured. Sources are read only — never swept.
 */
function workflowWriteFolders(workflow: Workflow): string[] {
  const out: string[] = [];
  for (const step of workflow.steps) {
    const key =
      step.type === 'destination'
        ? 'path'
        : step.type === 'copy' || step.type === 'move'
          ? 'destPath'
          : null;
    if (key === null) continue;
    const value = step.config[key];
    if (typeof value === 'string' && value.trim() !== '') out.push(value);
  }
  return out;
}

/**
 * Review 2026-11-12 #31: the folders a workflow writes to (backup `destDir`,
 * copy / move `destPath`, destination `path`) that lie INSIDE one of its
 * watched source folders once links, junctions and subst drives are resolved
 * — given in the watched folder's own spelling, the one its watcher reports.
 * Review A2: every folder is resolved through the path policy (its link walk
 * refuses a local link onto a share before any realpath — that realpath
 * would log on to the server as the process identity); a refused folder or
 * one that resolves onto a share is left out. A destination the first run
 * has yet to create resolves through its nearest existing ancestor. A folder
 * equal to a source or containing it is never returned: ignoring it would
 * switch the watcher off.
 */
export async function ownWriteRootsInside(
  watched: readonly string[],
  steps: ReadonlyArray<{ type: string; config: Record<string, unknown> }>,
  // Review N1: asynchronous — a sleeping NAS behind a mapped drive must not
  // block the event loop (the Electron main process in embedded mode).
  // Round 3, T5: through the process-wide watch-root limiter.
  resolve: (p: string) => string | Promise<string> = resolveWatchRootLimited,
): Promise<string[]> {
  // `pack` (legacy) writes its archive into its own `destDir` too.
  const keyOf = (type: string): string | null =>
    type === 'backup' || type === 'pack'
      ? 'destDir'
      : type === 'destination'
        ? 'path'
        : type === 'copy' || type === 'move'
          ? 'destPath'
          : null;
  // WP10 10c: a folder on a network share is never resolved here (no
  // credentialed connection outside a run); a share is never watched either.
  const targets = steps.flatMap((step) => {
    const key = keyOf(step.type);
    const value = key === null ? undefined : step.config[key];
    return typeof value === 'string' && value.trim() !== '' && !isNetworkPath(value.trim())
      ? [value.trim()]
      : [];
  });
  if (targets.length === 0) return [];
  // The policy resolves a missing tail through its nearest existing ancestor
  // — a subst drive or junction above it still says where it will land.
  const real = async (p: string): Promise<string | null> => {
    if (isNetworkPath(p)) return null;
    try {
      const resolved = await resolve(p);
      return isNetworkPath(resolved) ? null : resolved;
    } catch {
      return null;
    }
  };
  const roots = await Promise.all(watched.map(async (w) => ({ watched: w, real: await real(w) })));
  const outs = await Promise.all(targets.map(real));
  const found: string[] = [];
  for (const out of outs) {
    if (out === null) continue;
    for (const root of roots) {
      if (root.real === null) continue;
      const rel = relative(root.real, out);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
      found.push(join(root.watched, rel), out);
    }
  }
  return [...new Set(found)];
}

/** Review A5: a run whose two share roots could not be compared by identity. */
export const UNC_IDENTITY_UNRESOLVED_CODE = 'share-identity-unresolved';

const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/** False when `a` and `b` cannot be one share under two server names (no I/O). */
function maybeShareAlias(a: string, b: string): boolean {
  const network = (p: string): boolean => isNetworkPath(p) || DRIVE_PATH.test(p);
  if (!network(a) || !network(b)) return false;
  // One drive letter: the ordinary overlap guard already compared them.
  return !(DRIVE_PATH.test(a) && DRIVE_PATH.test(b) && a[0]?.toLowerCase() === b[0]?.toLowerCase());
}

/** `p` as a UNC path: a mapped drive by its target; null: local; undefined: unknown. */
async function uncFormOf(
  p: string,
  driveTarget: NetworkDriveTarget,
): Promise<string | null | undefined> {
  if (!DRIVE_PATH.test(p)) return p;
  const target = await driveTarget(`${p.charAt(0).toUpperCase()}:\\`);
  if (target === null || target === undefined) return target;
  const rest = win32.normalize(p).slice(2);
  return `${target.replace(/\\+$/, '')}${rest}`.replace(/\\+$/, '');
}

/**
 * {@link findUncAliasOverlap} with mapped drives (review 2026-12-22): `M:\docs`
 * is compared as `\\nas\data\docs`. Before, only UNC spellings were compared,
 * and a mirror from a mapped drive into the same share under its IP address
 * deleted its own source.
 */
async function findShareAliasOverlap(
  source: string,
  dest: string,
  resolve: ShareAddressResolver,
  driveTarget: NetworkDriveTarget,
): Promise<Awaited<ReturnType<typeof findUncAliasOverlap>>> {
  if (!maybeShareAlias(source, dest)) return undefined;
  const [s, d] = await Promise.all([uncFormOf(source, driveTarget), uncFormOf(dest, driveTarget)]);
  if (s === null || d === null) return undefined;
  if (s === undefined || d === undefined) return 'unresolved';
  return findUncAliasOverlap(s, d, resolve);
}

/**
 * Review A5: the run-time check for one share under two server names
 * (`\\nas\s`, `\\192.168.1.5\s`), which the lexical overlap guard reads as
 * two shares. An overlap refuses like ENG-1. A name that does not resolve
 * refuses a run that can delete (two-way, or one-way with deleteOrphans) —
 * fail closed; a run that never deletes goes on.
 */
export async function uncAliasRefusal(
  job: { type: JobType; deleteOrphans: boolean },
  sourceRoot: string,
  destRoot: string,
  resolve: ShareAddressResolver,
  driveTarget: NetworkDriveTarget = networkDriveTarget,
): Promise<{ message: string; code: string } | undefined> {
  const overlap = await findShareAliasOverlap(sourceRoot, destRoot, resolve, driveTarget);
  if (overlap === undefined) return undefined;
  if (overlap === 'unresolved') {
    const canDelete =
      job.type === JobType.SyncTwo || (job.type === JobType.SyncOne && job.deleteOrphans);
    if (!canDelete) return undefined;
    return {
      message:
        'Source and destination are network shares whose server names could not be resolved, so ' +
        'SyncVault cannot tell whether they are the same share — a run that can delete files is ' +
        `refused (${UNC_IDENTITY_UNRESOLVED_CODE})`,
      code: UNC_IDENTITY_UNRESOLVED_CODE,
    };
  }
  return {
    message: `${describeOverlap(overlap)} (${SYNC_ROOTS_OVERLAP_CODE})`,
    code: SYNC_ROOTS_OVERLAP_CODE,
  };
}

/**
 * Where each step type writes (the folder a Sicherung's step creates files in).
 * Every key is a path field of its step type (`STEP_PATH_FIELDS`; drift guard
 * in `sync-engine-service.unc-alias.spec.ts`).
 */
export const WORKFLOW_TARGET_KEY: Readonly<Record<string, string>> = {
  backup: 'destDir',
  pack: 'destDir',
  destination: 'path',
  copy: 'destPath',
  move: 'destPath',
};

/** Step types that remove files from where they read them. */
const WORKFLOW_DELETING_STEPS: ReadonlySet<string> = new Set([
  'move',
  'delete',
  'delete-condition',
]);

/**
 * Review round 2 (A5-rest): every (source folder, target folder) pair of a
 * workflow where both are UNC or drive paths — the only pairs that can be one
 * share under two server names. Synchronous, no I/O.
 */
export function workflowUncPairs(
  steps: ReadonlyArray<{ type: string; config: Record<string, unknown> }>,
): Array<[string, string]> {
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const sources = steps
    .filter((s) => s.type === 'source')
    // Round 3, T8: the executor's own reading (`path ?? localPath`) — a
    // legacy `localPath` source was invisible here and a move onto it ran.
    .map((s) => sourceStepPath(s.config).trim());
  const targets = steps.map((s) => {
    const key = WORKFLOW_TARGET_KEY[s.type];
    return key === undefined ? '' : str(s.config[key]);
  });
  return sources.flatMap((source) =>
    targets
      .filter((target) => maybeShareAlias(source, target))
      .map((target): [string, string] => [source, target]),
  );
}

/** A workflow run refused before its first step (review round 2, A5-rest). */
export class WorkflowRootsRefusedError extends SyncVaultError {
  constructor(message: string, code: string) {
    super(message, code);
    this.name = 'WorkflowRootsRefusedError';
  }
}

/**
 * Review round 2 (A5-rest): the job runs' alias check for a Sicherung. A
 * target folder that is (or lies in / contains) a source folder under
 * another server name refuses the run like a job's overlap. A server name
 * that does not resolve refuses a Sicherung that can delete (a move, delete
 * or conditional delete step) — fail closed; one that only copies goes on.
 */
export async function workflowUncAliasRefusal(
  workflow: { steps: ReadonlyArray<{ type: string; config: Record<string, unknown> }> },
  resolve: ShareAddressResolver,
  driveTarget: NetworkDriveTarget = networkDriveTarget,
): Promise<{ message: string; code: string } | undefined> {
  const canDelete = workflow.steps.some((s) => WORKFLOW_DELETING_STEPS.has(s.type));
  for (const [source, target] of workflowUncPairs(workflow.steps)) {
    const overlap = await findShareAliasOverlap(source, target, resolve, driveTarget);
    if (overlap === undefined) continue;
    // A target ABOVE its source is allowed under one server name, and such a
    // Sicherung on a mapped drive has always run: it stays allowed.
    if (overlap === 'source-inside-dest' && !(isNetworkPath(source) && isNetworkPath(target))) {
      continue;
    }
    if (overlap === 'unresolved') {
      if (!canDelete) continue;
      return {
        message:
          'A source and a target folder are network shares whose server names could not be ' +
          'resolved, so SyncVault cannot tell whether they are the same share — a Sicherung ' +
          `that can delete files is refused (${UNC_IDENTITY_UNRESOLVED_CODE})`,
        code: UNC_IDENTITY_UNRESOLVED_CODE,
      };
    }
    return {
      message: `${describeOverlap(overlap)} (${SYNC_ROOTS_OVERLAP_CODE})`,
      code: SYNC_ROOTS_OVERLAP_CODE,
    };
  }
  return undefined;
}

// REL-07: persisted paused-run state. A paused run may only be resumed
// against the SAME roots it was started with, so the resolved source/dest
// roots are stored with it.
//
// Review 2026-11-12 #85: and nothing else but a count. Until then the whole
// remaining plan was stored — every pending action, tens of MB for a large
// first sync, stringified on the engine thread at pause and shipped with
// every run list afterwards — although resume re-plans from a fresh scan
// (SVC-11) and never replayed it.
interface PausedState {
  __v: 3;
  sourceRoot: string;
  destRoot: string;
  /** Copies and deletes that were still pending at pause — for the log. */
  remainingCount: number;
}

function serializePausedState(plan: SyncPlan, sourceRoot: string, destRoot: string): string {
  const state: PausedState = {
    __v: 3,
    sourceRoot,
    destRoot,
    remainingCount: plan.toCopy.length + plan.toDelete.length,
  };
  return JSON.stringify(state);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** `toCopy.length + toDelete.length` of a stored plan of unknown shape. */
function pendingActionCount(plan: unknown): number {
  if (!isRecord(plan)) return 0;
  const lengthOf = (list: unknown): number => (Array.isArray(list) ? list.length : 0);
  return lengthOf(plan['toCopy']) + lengthOf(plan['toDelete']);
}

/**
 * Reads a paused row of any version: v3 (roots + count), v2 (roots + the
 * whole plan) and the pre-REL-07 bare plan, which has no roots to compare
 * against — its check is skipped, as before.
 */
function parsePausedState(raw: string): {
  sourceRoot?: string;
  destRoot?: string;
  remainingCount: number;
} {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return { remainingCount: 0 };
  const version = parsed['__v'];
  const sourceRoot = parsed['sourceRoot'];
  const destRoot = parsed['destRoot'];
  const roots =
    typeof sourceRoot === 'string' && typeof destRoot === 'string' ? { sourceRoot, destRoot } : {};
  if (version === 3) {
    const count = parsed['remainingCount'];
    return { ...roots, remainingCount: typeof count === 'number' ? count : 0 };
  }
  if (version === 2 && 'plan' in parsed) {
    return { ...roots, remainingCount: pendingActionCount(parsed['plan']) };
  }
  // Legacy bare-SyncPlan format — no snapshot to compare against.
  return { remainingCount: pendingActionCount(parsed) };
}

// Review 2026-11-12 #19: per-file error rows of one pass that are written to
// the run's log. A destination that drops out mid-run fails every remaining
// file with the same message; 80,000 identical rows per nightly run help
// nobody and are never pruned. The rest is summed up in one closing row.
const MAX_FILE_ERROR_LOG_ROWS = 500;

// Review 2026-11-12 #8: planned runs that were given up (the timer fired more
// than a day late, or a newer slot was already due) are reported once per
// job or Sicherung, not once per slot — a job that runs every minute misses
// hundreds of slots in one night of sleep. Slots reported within this window
// are summed up into one history row.
const MISSED_RUN_REPORT_DELAY_MS = 1_000;

// Review 2026-11-12 #9: how long after a run ends its ONE coalesced
// follow-up starts (a file change arrived while the job was busy). Long
// enough for the finished run's listeners and the pages' refresh, short next
// to any watcher debounce.
const FOLLOW_UP_DELAY_MS = 1_000;

type FileEventTrigger = Extract<
  Trigger,
  { type: TriggerType.FileWatcher | TriggerType.FileAdded | TriggerType.FileDeleted }
>;
type WatchEvent = 'add' | 'change' | 'unlink';

function isFileEventTrigger(trigger: Trigger): trigger is FileEventTrigger {
  return (
    trigger.type === TriggerType.FileWatcher ||
    trigger.type === TriggerType.FileAdded ||
    trigger.type === TriggerType.FileDeleted
  );
}

/** The file events a trigger type stands for. */
function watchEventsOf(trigger: FileEventTrigger): WatchEvent[] {
  if (trigger.type === TriggerType.FileAdded) return ['add'];
  if (trigger.type === TriggerType.FileDeleted) return ['unlink'];
  return ['add', 'change', 'unlink'];
}

/**
 * True if a filesystem node (file, directory, or the target of a symlink)
 * exists at `p`. Used by the start-up temp-file sweep to skip a job folder
 * that is missing or offline. Review P1: `stat` follows every link — a local
 * link onto a share would open an SMB session as the process identity before
 * the policy (which refuses such a folder) is asked; the policy's link walk
 * answers first and such a folder counts as absent.
 */
async function pathExists(p: string): Promise<boolean> {
  // Review N1: the walk itself is asynchronous too (a sleeping mapped drive).
  if (await linkLeadsOntoShareAsync(p).catch(() => true)) return false;
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Review 2026-11-12 #53: stable codes of the run reasons the service writes
 * itself (the step codes come from the steps). The renderer maps them in
 * `step-log-codes.ts`.
 */
export const RUN_REASON_CODES = {
  cancelled: 'RUN_CANCELLED',
  partial: 'RUN_PARTIAL',
  alreadyRunning: 'RUN_ALREADY_RUNNING',
  missedSchedule: 'RUN_MISSED_SCHEDULE',
  // Review 2026-11-12 #58: the reasons of a plain sync job's run.
  fileErrors: 'RUN_FILE_ERRORS',
  scanErrors: 'RUN_SCAN_ERRORS',
  conflicts: 'RUN_CONFLICTS',
  withheldDeletes: 'RUN_WITHHELD_DELETES',
  nothingDone: 'RUN_NOTHING_DONE',
  serviceStopped: 'RUN_SERVICE_STOPPED',
  destinationUnreachable: 'RUN_DESTINATION_UNREACHABLE',
  // Review 2026-11-12 #15: a pause ended by itself after 24 h.
  pauseLifted: 'RUN_PAUSE_LIFTED',
  // Review 2026-11-12 #172: the destination refused modification times.
  timestampsNotKept: 'RUN_TIMESTAMPS_NOT_KEPT',
} as const;

/**
 * Review 2026-11-12 #40: codes of a plain job's own run log lines. The
 * English message stays (file log, CSV, tooltip); the renderer tells the
 * line in the user's language from the code and its params.
 */
export const JOB_LOG_LINE_CODES = {
  started: 'JOB_RUN_STARTED',
  finished: 'JOB_RUN_FINISHED',
  paused: 'JOB_RUN_PAUSED',
  moreFileErrors: 'FILE_ERRORS_MORE',
  linkSkipped: 'SOURCE_LINK_SKIPPED',
  // #55: the job waits a second time for a drive that is not answering yet.
  driveWait: 'JOB_DRIVE_WAIT',
} as const;

/**
 * Review 2026-11-12 #40: the explanation code of a per-file error row, from
 * the executor's errno / SyncVaultError code. Undefined: no explanation, the
 * English message alone.
 */
export function fileErrorCode(code: string | undefined): string | undefined {
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return 'FILE_ACCESS_DENIED';
    case 'EBUSY':
      return 'FILE_IN_USE';
    case 'ENOSPC':
      return 'FILE_DISK_FULL';
    case 'ENOENT':
      return 'FILE_VANISHED';
    case 'ENAMETOOLONG':
      return 'FILE_PATH_TOO_LONG';
    case 'FILE_CASE_TWIN':
      return 'FILE_CASE_TWIN';
    default:
      return undefined;
  }
}

/**
 * The `errorMessage` a finished workflow run is recorded with (0.10.4 §A.3).
 * For a failed run the FIRST cause: when a missing source makes the backup
 * step refuse to write, the history names the source, not the refusal.
 */
function workflowRunReason(
  status: RunStatus,
  runLog: WorkflowRunLog,
  summary: RunSummaryEvent | undefined,
  executionError: string | undefined,
): { message: string | undefined; code: string | undefined } {
  // Review 2026-11-12 #53: the English text stays (file log, CSV, specs); the
  // code beside it is what the history translates.
  switch (status) {
    case RunStatus.Success:
      return { message: undefined, code: undefined };
    case RunStatus.Warning:
      return runLog.firstWarning !== undefined
        ? { message: runLog.firstWarning, code: runLog.firstWarningCode }
        : { message: 'Some files were not backed up', code: RUN_REASON_CODES.partial };
    case RunStatus.Cancelled:
      return { message: 'Cancelled by user', code: RUN_REASON_CODES.cancelled };
    default:
      if (runLog.firstStepFailure !== undefined) {
        return { message: runLog.firstStepFailure, code: runLog.firstStepFailureCode };
      }
      if (runLog.firstErrorLine !== undefined) {
        return { message: runLog.firstErrorLine, code: runLog.firstErrorCode };
      }
      return {
        message: executionError ?? `${summary?.errors ?? 1} step(s) failed`,
        code: undefined,
      };
  }
}

/** The summary of a workflow run whose executor never produced one. */
function failedWorkflowSummary(
  workflowId: string,
  runId: string,
  durationMs: number,
): RunSummaryEvent {
  return {
    runId,
    workflowId,
    success: false,
    durationMs,
    filesScanned: 0,
    filesCopied: 0,
    bytesTransferred: 0,
    throughputBytes: 0,
    errors: 1,
    skipped: 0,
    stepResults: [],
  };
}

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export interface OwnerChangedEvent {
  ownerId: string;
  kind: 'job' | 'workflow';
  change: 'deleted' | 'updated';
  enabled?: boolean;
}

/**
 * Review 2026-11-12 #23: what `job:finished` tells its listeners about a run.
 * Display-only and bounded: the per-file errors and conflicts are counted,
 * never listed — the run's log rows hold them. A spread of the executor's
 * result is what once sent every per-file error to every WebSocket client.
 */
export interface JobFinishedResult {
  runId: string;
  filesScanned: number;
  filesCopied: number;
  filesDeleted: number;
  filesSkipped: number;
  bytesTotal: number;
  throughputBytes: number;
  startedAt: number;
  finishedAt: number;
  errorCount: number;
  conflictCount: number;
}

export interface SyncEngineEvents {
  'job:started': [{ jobId: string; runId: string }];
  'job:progress': [SyncProgress];
  'job:finished': [{ jobId: string; runId: string; status: RunStatus; result?: JobFinishedResult }];
  'job:error': [{ jobId: string; runId: string; error: string }];
  'job:skipped': [{ jobId: string; reason: string }];
  'job:paused': [{ jobId: string; runId: string }];
  'job:resumed': [{ jobId: string; runId: string }];
  /**
   * Review 2026-11-12 #165: a job or Sicherung was deleted or edited
   * (`enabled` after the edit). Clients drop a deleted or switched-off owner
   * from their "last run had problems" state.
   */
  'owners:changed': [OwnerChangedEvent];
  'service:status': [{ running: boolean; activeJobs: string[] }];
  'step:started': [StepStartedEvent];
  'step:progress': [StepProgressEvent];
  'step:completed': [StepCompletedEvent];
  'step:log': [StepLogEvent];
  'run:summary': [RunSummaryEvent];
  /**
   * A workflow run has ended and its `runs` row is final — status,
   * statistics, first error (0.10.4). Workflows send no `job:*` events, so
   * this is their only terminal event; `cancelled` keeps the email notifier
   * quiet about a run the user stopped. `status` maps CORE-19: a successful
   * run with a partial step is a Warning.
   */
  /**
   * Review 2026-11-12 #12: a workflow run is registered and has its `runs`
   * row — sent before anything async (the drive probe can take 30 s), so the
   * pages and the tray show the run, and its Stop, at once. Workflows still
   * send no `job:*` events; `workflow:finished` stays the terminal one.
   */
  'workflow:started': [{ workflowId: string; runId: string; origin: RunOrigin }];
  'workflow:finished': [
    {
      workflowId: string;
      runId: string;
      summary: RunSummaryEvent;
      cancelled: boolean;
      status: RunStatus;
    },
  ];
}

/** Options of `removeJobFromScheduler` / `removeWorkflowFromScheduler` (#158). */
export interface SchedulerRemoval {
  keepFollowUp?: boolean;
}

/**
 * Who asked for a run. A manual start (button, API) is the user's word and
 * supersedes a paused run; an automatic one — `schedule` (cron, system start,
 * shutdown job) or `watcher` (a file change) — never does.
 */
export type RunOrigin = 'manual' | 'schedule' | 'watcher';

function originOfTrigger(triggerType: TriggerType): RunOrigin {
  return triggerType === TriggerType.FileWatcher ||
    triggerType === TriggerType.FileAdded ||
    triggerType === TriggerType.FileDeleted
    ? 'watcher'
    : 'schedule';
}

/** One entry in `runningJobs` — a legacy Job run or a workflow run. */
/** A drive probe and the paths it covered. */
interface StagingProbe {
  paths: readonly string[];
  probe: RootProbeResult;
}

/**
 * The executor's prober after a staging probe (review 2026-11-12 #4).
 *
 * The FIRST call is the executor's start probe. A drive the staging probe
 * found silent is not waited on a second time; every other path the request
 * names that the staging probe did not ask — the allowlist and the recorded
 * destination folders — is asked with the request's own roles and budget,
 * and both answers are merged. Every LATER call (the re-probe before each
 * step attempt, #85) goes straight to `prober`: a drive that woke up since
 * must be able to answer again.
 */
function reuseProbe(done: StagingProbe, prober: RootProber): RootProber {
  const asked = new Set(done.paths);
  const deadVolumes = new Set(done.probe.unreachable.map((v) => volumeRootOf(v)));
  const fresh = (p: string): boolean =>
    p !== '' && !asked.has(p) && !deadVolumes.has(volumeRootOf(p));
  let used = false;
  return async (paths, request) => {
    if (used) return prober(paths, request);
    used = true;
    const required = paths.filter(fresh);
    const optional = (request?.optional ?? []).filter(fresh);
    if (required.length === 0 && optional.length === 0) return done.probe;
    const more = await prober(required, { ...request, optional });
    return {
      unreachable: [...new Set([...done.probe.unreachable, ...more.unreachable])],
      isReachable: (p) => done.probe.isReachable(p) && more.isReachable(p),
    };
  };
}

/**
 * What `planJob` found: the plan with the trees and roots it was built from,
 * a refusal the run reports as its Error (`code` for the UI), or a cancel.
 */
type PlanOutcome =
  | {
      kind: 'planned';
      plan: DiffPlan;
      sourceTree: ScannedFileTree;
      destTree: FileTree;
      sourceRoot: string;
      destRoot: string;
      allowedRoots: string[];
    }
  | { kind: 'refused'; message: string; code?: string }
  | { kind: 'aborted' };

/** Answer of `previewJob` (review 2026-11-12 #10). */
export type PreviewOutcome =
  | { kind: 'planned'; preview: ComparePreview }
  | { kind: 'refused'; message: string; code?: string }
  | { kind: 'aborted' }
  | { kind: 'not-found' };

interface RunningEntry {
  kind: 'job' | 'workflow';
  runId: string;
  abortController: AbortController;
  pauseController: PauseController;
  /**
   * Review 2026-11-12 #18: settles (never rejects) once the run has let go —
   * success, error or cancelled. `stop()` hands these to `drain()`, so the
   * database is closed only after a file already in flight was recorded.
   */
  settled?: Promise<void>;
}

// ---------------------------------------------------------------------------
// SyncEngineService
// ---------------------------------------------------------------------------

export class SyncEngineService extends EventEmitter<SyncEngineEvents> {
  private scheduler: JobScheduler;
  /** Compare previews in flight; `stop()` aborts them. */
  private readonly previewAborts = new Set<AbortController>();
  private scanner: FileScanner;
  private diffCalc: DiffCalculator;
  /**
   * Everything currently executing, keyed by job id OR workflow id.
   *
   * `kind` is load-bearing, not decoration. Both kinds have a `runs` row
   * since 0.10.4 (`runId` is its id) and are closed alike by cancel, stop and
   * the start sweep — but `pauseController` is only meaningful for the
   * legacy Job path, whose executor polls it per file, and workflows send no
   * `job:*` events (the email notifier and the renderer's F7 attribution read
   * those as plain jobs).
   *
   * Before v0.9 workflows were never registered here at all: the dedup guard
   * in `runWorkflow` was dead code, `cancelJob` threw "is not running" for
   * every Sicherung, `stop()` left a running backup alive on shutdown, and the
   * whole AbortSignal path in `backup.ts` was unreachable in production.
   */
  private runningJobs: Map<string, RunningEntry>;
  private workflowCronTasks: Map<string, ScheduledTask[]>;
  /** Review 2026-11-12 #71: the spring-forward guards beside those tasks. */
  private workflowDstGuards = new Map<string, DstGapGuard[]>();
  private workflowWatchers: Map<string, FSWatcher[]>;
  /** Review N1: see `addWorkflowToScheduler` — the watcher follows its async lookups. */
  private workflowWatchGeneration = new Map<string, number>();
  private workflowWatchCounter = 0;
  private pendingWorkflowWatchSetups = new Set<Promise<void>>();
  private repos: Repositories;
  private stopped: boolean = false;
  /** The runs `stop()` aborted, until `drain()` has seen them let go (#18). */
  private draining: Promise<void>[] = [];
  private undoDir: string | undefined;
  /** 0.10.4 §C.1: the service-mode default work folder lives in the data dir. */
  private readonly serviceMode: boolean;
  private undoCleanupTimer: NodeJS.Timeout | undefined;
  /** The first sweep after start() (#14); cleared by stop(). */
  private undoStartTimer: NodeJS.Timeout | undefined;
  /** The undo sweep in progress, if any (see sweepExpiredUndo). */
  private undoSweep: Promise<void> | undefined;
  /** #37: the history prune timers, and the prune in progress. */
  private historyStartTimer: NodeJS.Timeout | undefined;
  private historyPruneTimer: NodeJS.Timeout | undefined;
  private historyPrune: Promise<number> | undefined;
  private historyPruneAgain = false;
  private undoSweepAgain = false;
  /**
   * SVC-7: pending file-watcher debounce timers per workflow. Kept so that
   * unscheduling a workflow (edit, delete, disable) and `stop()` can cancel a
   * trigger that is already counting down — before, it fired anyway and ran
   * a workflow that had been deleted or reconfigured seconds earlier.
   */
  private workflowDebounceTimers: Map<string, Set<NodeJS.Timeout>> = new Map();
  /**
   * Review 2026-11-12 #0: asks, on the thread pool, whether the drives a run
   * needs are answering — BEFORE the synchronous path policy touches them.
   * In the desktop app this class runs in the Electron main process, where a
   * `realpathSync` against a sleeping network drive freezes the whole app.
   */
  private rootProber: RootProber = defaultProbeRoots;
  /**
   * Review 2026-11-12 #0 (routes): the probe the folder check, the allowlist
   * grant and the job / Sicherung save ask before their policy call. Only a
   * drive that does not reply counts (an unplugged one fails the policy call
   * at once, as before).
   */
  private policyProber: RootProber = probePolicyRoots;
  /**
   * Review 2026-11-12 #185: the jobs `runShutdownJobsWithDeadline` started.
   * Their drive probe is capped at {@link SHUTDOWN_ROOT_PROBE_TIMEOUT_MS}.
   */
  private shutdownJobIds = new Set<string>();
  /**
   * Review 2026-11-12 #8: planned runs that were given up, per job or
   * workflow id, waiting to be written as ONE skipped run.
   */
  private missedRuns: Map<
    string,
    { owner: RunOwner; count: number; first: Date; timer: NodeJS.Timeout }
  > = new Map();

  /**
   * Review 2026-11-12 #83: paused runs whose "automatic start held back"
   * note is already written — one note per paused run, not one per file
   * change in a busy folder.
   */
  private heldBackRuns: Set<string> = new Set();

  /**
   * Review C1/D1: jobs and workflows whose file-change trigger on a network
   * share was already recorded as a failed run — once per process, not once
   * per (re)scheduling.
   */
  private watchOnShareReported: Set<string> = new Set();
  /**
   * Review 2026-11-12 #9: job and workflow ids for which a FILE CHANGE
   * arrived while their run was under way. A set, so there is at most one
   * entry per id however many changes come: when the run ends well, exactly
   * one follow-up run starts — never a queue. Dropped, not run, on Stop,
   * Pause, a failed run, an unscheduled (edited, disabled, deleted) job and
   * `stop()`.
   */
  private followUpWanted: Set<string> = new Set();
  /** #9: armed follow-up starts of jobs (a workflow's is a debounce timer). */
  private jobFollowUpTimers: Map<string, NodeJS.Timeout> = new Map();

  constructor(
    repos: Repositories,
    private app: FastifyInstance,
    options: { undoDir?: string; serviceMode?: boolean } = {},
  ) {
    super();
    this.repos = repos;
    this.undoDir = options.undoDir;
    this.serviceMode = options.serviceMode === true;
    this.scheduler = new JobScheduler();
    // Review 2026-11-12 #102: the scanner's one summary line per scan goes
    // to the app's file log (looked up per call: the file logger is set up
    // after the engine is built), not to the console.
    this.scanner = new FileScanner({
      info: (msg, meta): void => {
        getFileLogger().info(msg, meta);
      },
      warn: (msg, meta): void => {
        getFileLogger().warn(msg, meta);
      },
      error: (msg, meta): void => {
        getFileLogger().error(msg, meta);
      },
    });
    this.diffCalc = new DiffCalculator();
    this.runningJobs = new Map();
    this.workflowCronTasks = new Map();
    this.workflowWatchers = new Map();

    // Listen for scheduler trigger events
    this.scheduler.on('job:trigger', (event: JobTriggerEvent) => {
      getFileLogger().info(`Scheduler triggered job "${event.jobId}"`, { jobId: event.jobId });
      this.runJobFromTrigger(event);
    });

    this.scheduler.on('job:missed', (event: JobMissedEvent) => {
      this.noteMissedRun(event.jobId, { jobId: event.jobId }, event.scheduledFor);
    });

    this.scheduler.on('job:error', (event) => {
      getFileLogger().error(`Scheduler error for job "${event.jobId}": ${event.error}`, {
        jobId: event.jobId,
      });
      this.app.log.error({ jobId: event.jobId, error: event.error }, 'Scheduler error');
      if (event.code === WATCH_ON_NETWORK_SHARE_CODE) {
        const runId = this.recordWatchOnShare({ jobId: event.jobId }, event.jobId, event.error);
        if (runId !== null)
          this.emit('job:error', { jobId: event.jobId, runId, error: event.error });
      }
    });
  }

  /** Replace the drive probe — for tests standing in for a silent drive. */
  useRootProber(prober: RootProber): void {
    this.rootProber = prober;
  }

  /** Replace the routes' drive probe (#0) — for tests standing in for a silent drive. */
  usePolicyProber(prober: RootProber): void {
    this.policyProber = prober;
  }

  /**
   * Review 2026-11-12 #0: which of `paths` (and of the `optional` allowed
   * folders) lie on a drive that does not reply within `timeoutMs`. A route
   * asks this before its synchronous policy call, which on a sleeping NAS
   * froze the desktop app's window and tray on every folder check.
   */
  probePolicyDrives(
    paths: readonly string[],
    optional: readonly string[],
    timeoutMs: number,
  ): Promise<RootProbeResult> {
    return this.policyProber(paths, { optional, timeoutMs });
  }

  /**
   * A schedule, file-watcher or system-start trigger of a job.
   *
   * `runJob` throws for a stopped engine, a job deleted a moment ago and a
   * run that is still stopping — and this is called from inside the
   * scheduler's timer and watcher callbacks, where a throw is an uncaught
   * exception of the whole process (review 2026-11-12 #47 / #83). Nothing
   * leaves this method; what could not be started is logged.
   */
  private runJobFromTrigger(event: JobTriggerEvent): void {
    try {
      this.runJob(event.jobId, originOfTrigger(event.triggerType));
    } catch (err) {
      if (
        err instanceof JobStateError &&
        (err.code === JobStateErrorCode.EngineStopped || err.code === JobStateErrorCode.Stopping)
      ) {
        getFileLogger().info(`Trigger for job "${event.jobId}" not started: ${err.message}`, {
          jobId: event.jobId,
        });
        return;
      }
      logRouteError(this.app.log, 'Job trigger error', { jobId: event.jobId, err });
    }
  }

  /**
   * Run a job by ID. Creates a run record, scans, diffs, executes, and
   * updates the DB. Returns the run ID — or `''` when nothing was started:
   * a duplicate start (recorded as skipped), an automatic start held back by
   * a paused run (#83), or a file change during a run, which plans one
   * follow-up instead (#9). `origin` is `'manual'` for every caller but the
   * triggers.
   */
  runJob(jobId: string, origin: RunOrigin = 'manual'): string {
    // SVC-16: after `stop()` nothing would ever finish this run — the row
    // would sit in `running` until the next start's orphan sweep. Refuse.
    if (this.stopped) {
      throw new JobStateError('The sync engine is stopped', JobStateErrorCode.EngineStopped);
    }
    const job = this.repos.jobs.findById(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    // Review 2026-11-12 #47: a cancelled run keeps its entry until it has let
    // go of the file in hand. A start in that window is not a duplicate: the
    // user stopped the run and wants a new one. It used to get the generic
    // 409 ("check that the service is reachable") and an "Übersprungen" row
    // in the history per click. Refused with its own code, nothing recorded.
    //
    // Only for the user's starts (and a file change: Stop is the user's word).
    // A scheduled slot that hits a stopping run falls through to the
    // duplicate check below and is recorded as skipped — dropping it left the
    // nightly slot with no trace in the history.
    if (
      origin !== 'schedule' &&
      this.runningJobs.get(jobId)?.abortController.signal.aborted === true
    ) {
      throw new JobStateError(
        `Job "${jobId}" is still stopping — try again in a moment`,
        JobStateErrorCode.Stopping,
      );
    }

    // Review 2026-11-12 #9: a file change while the job is running. It used
    // to be dropped like a duplicate start (plus an "Übersprungen" row per
    // debounce) — but the run may already be past that file, and for a
    // folder then left alone nothing ever synced it: a green run over a
    // stale destination. Remembered instead; ONE follow-up run starts when
    // this one has ended well (see `endJobRun`).
    if (origin === 'watcher' && this.runningJobs.has(jobId)) {
      this.followUpWanted.add(jobId);
      getFileLogger().info(
        `Job "${job.name}" (${jobId}) changed while running: one follow-up run is planned`,
        { jobId },
      );
      return '';
    }

    // Prevent duplicate runs of the same job — silent skip instead of exception
    if (this.runningJobs.has(jobId)) {
      getFileLogger().info(`Job "${job.name}" (${jobId}) skipped: already running`);
      this.repos.runs.createSkipped(
        { jobId },
        'Job läuft bereits',
        RUN_REASON_CODES.alreadyRunning,
      );
      this.emit('job:skipped', { jobId, reason: 'already-running' });
      return '';
    }

    // Review 2026-11-12 #83: Pause holds against automatic starts. Pausing
    // frees the job id, so the next file change (the default "automatic"
    // trigger) or schedule tick started a new run — which cancelled the
    // paused one as "superseded": on a folder in use, Pause lasted one
    // debounce window. Nothing is lost by waiting: Resume re-plans against
    // the folders as they are then (SVC-11).
    //
    // Review 2026-11-12 #15: but not for good. A pause lifts itself 24 h
    // after it began; the first automatic start after that ends the paused
    // run and runs the job again.
    if (origin !== 'manual') {
      const paused = this.repos.runs.findLatestByJobIdAndStatus(jobId, RunStatus.Paused);
      const until = paused ? pauseEndsAt(paused) : null;
      if (paused && until !== null && until > Date.now()) {
        this.holdBackWhilePaused(job, paused.id, until);
        return '';
      }
      if (paused) {
        this.supersedePausedRun(
          jobId,
          'Pause ended after 24 hours — automatic runs start again',
          RUN_REASON_CODES.pauseLifted,
        );
      }
    }

    // SVC-11: a fresh MANUAL run supersedes a paused one. Leaving the paused
    // run in place meant a later "resume" replayed its stale plan on top of
    // the newer run's work — and the UI showed two unfinished runs for one job.
    this.supersedePausedRun(jobId, 'Superseded by a new run');

    // Create a new run record
    const run = this.repos.runs.create({ jobId });
    const entry: RunningEntry = {
      kind: 'job',
      runId: run.id,
      abortController: new AbortController(),
      pauseController: new PauseController(),
    };
    this.runningJobs.set(jobId, entry);

    getFileLogger().info(`Job "${job.name}" started (run: ${run.id})`, { jobId, runId: run.id });
    this.emit('job:started', { jobId, runId: run.id });

    // Execute the sync asynchronously
    entry.settled = this.executeRun(job, run, entry, false).catch(() => undefined);

    return run.id;
  }

  /**
   * An automatic trigger found its job paused (#83). No run, and no skipped
   * row either — a watcher on a busy folder would fill the history. The
   * FIRST one leaves a note in the paused run's own log and asks the pages
   * to refresh; every one goes to the file log.
   */
  private holdBackWhilePaused(job: Job, pausedRunId: string, until: number): void {
    const untilIso = new Date(until).toISOString();
    getFileLogger().info(
      `Automatic start of job "${job.name}" held back: the job is paused until ${untilIso}`,
      { jobId: job.id, runId: pausedRunId },
    );
    if (this.heldBackRuns.has(pausedRunId)) return;
    this.heldBackRuns.add(pausedRunId);
    try {
      this.repos.logs.create({
        runId: pausedRunId,
        level: LogLevel.Info,
        message: `Automatic start held back while the job is paused (until ${untilIso}) — resume or stop the job to let automatic runs start again sooner`,
        filePath: null,
        timestamp: Date.now(),
        // #135: the UI tells it in the user's language and local time.
        code: RUN_LOG_LINE_CODES.heldBackPaused,
        params: { until },
      });
    } catch (err) {
      logRouteWarn(this.app.log, 'Could not note a held-back automatic start', {
        jobId: job.id,
        runId: pausedRunId,
        err,
      });
    }
    this.emit('job:skipped', { jobId: job.id, reason: 'paused' });
  }

  /**
   * #9: a job run has let go of its id. `endedWell` (Success or Warning)
   * starts the one follow-up a file change asked for; every other end —
   * cancelled, paused, failed, could not start — drops it. A follow-up after
   * a failed run would only fail again, and Stop and Pause are the user's
   * word.
   */
  private endJobRun(jobId: string, endedWell: boolean): void {
    if (!this.followUpWanted.delete(jobId)) return;
    if (!endedWell || this.stopped) return;
    this.armJobFollowUp(jobId);
  }

  /** Start one follow-up run of the job after FOLLOW_UP_DELAY_MS. */
  private armJobFollowUp(jobId: string): void {
    this.clearJobFollowUp(jobId);
    const timer = setTimeout(() => {
      this.jobFollowUpTimers.delete(jobId);
      if (this.stopped) return;
      try {
        // Still there, still enabled? (Unscheduling clears the timer; this
        // covers a row changed underneath.)
        if (this.repos.jobs.findById(jobId)?.enabled !== true) return;
      } catch (err) {
        logRouteWarn(this.app.log, 'Could not start a follow-up run', { jobId, err });
        return;
      }
      getFileLogger().info(`Follow-up run of job "${jobId}": files changed during the last run`, {
        jobId,
      });
      // Through the trigger path: paused → held back (#83); busy again → one
      // follow-up is planned again; refusals are logged, never thrown.
      this.runJobFromTrigger({ jobId, triggerType: TriggerType.FileWatcher });
    }, FOLLOW_UP_DELAY_MS);
    timer.unref();
    this.jobFollowUpTimers.set(jobId, timer);
  }

  private clearJobFollowUp(jobId: string): void {
    const timer = this.jobFollowUpTimers.get(jobId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.jobFollowUpTimers.delete(jobId);
  }

  /** #9: forget a planned follow-up of a job or workflow (Stop, unschedule). */
  private dropFollowUp(id: string): void {
    this.followUpWanted.delete(id);
    this.clearJobFollowUp(id);
  }

  /**
   * #9: follow-up runs that are planned or armed, jobs and workflows — for
   * tests and diagnostics.
   */
  pendingFollowUps(): number {
    return new Set([...this.followUpWanted, ...this.jobFollowUpTimers.keys()]).size;
  }

  /** Finish a paused run of `jobId` as Cancelled. Returns its id, or null. */
  private supersedePausedRun(jobId: string, reason: string, code?: string): string | null {
    const paused = this.repos.runs.findLatestByJobIdAndStatus(jobId, RunStatus.Paused);
    if (!paused) return null;
    this.heldBackRuns.delete(paused.id);
    this.repos.runs.markAsFinished(paused.id, RunStatus.Cancelled, reason, code);
    this.repos.runs.clearRemainingPlan(paused.id);
    this.repos.logs.create({
      runId: paused.id,
      level: LogLevel.Info,
      message: reason,
      filePath: null,
      timestamp: Date.now(),
    });
    getFileLogger().info(`Paused run of job "${jobId}" cancelled: ${reason}`, {
      jobId,
      runId: paused.id,
    });
    return paused.id;
  }

  /**
   * Cancel a running job.
   */
  cancelJob(jobId: string): void {
    const entry = this.runningJobs.get(jobId);
    if (!entry) {
      // SVC-11: a PAUSED run has no executor to abort, but it is not finished
      // either — "not running" left the user with a run they could neither
      // resume (stale) nor get rid of.
      const pausedRunId = this.supersedePausedRun(
        jobId,
        'Cancelled by user',
        RUN_REASON_CODES.cancelled,
      );
      if (pausedRunId !== null) {
        this.emit('job:finished', { jobId, runId: pausedRunId, status: RunStatus.Cancelled });
        return;
      }
      throw new JobStateError(`Job "${jobId}" is not running`, JobStateErrorCode.NotRunning);
    }

    // #9: Stop is the user's word — no follow-up run afterwards.
    this.dropFollowUp(jobId);

    // Signal abort but do NOT delete from runningJobs here — let executeSync
    // (or, for a workflow, `runWorkflow`'s own `finally`) handle cleanup when
    // it detects the aborted signal.  This avoids a race where executeSync
    // might still be between abort-checks and would later overwrite the
    // cancelled status or fail to clean up.
    entry.abortController.abort();

    // A workflow run is closed here like a job run (0.10.4): it has a `runs`
    // row, and the Verlauf must say "Abgebrochen" at once, not when the step
    // it is in gets round to noticing the abort. The run's own finish later
    // records its statistics; the status is idempotent (REL-04). NO
    // `job:finished`: workflows send no job:* events — the email notifier and
    // the renderer's F7 attribution read those as plain jobs. Their end is
    // `workflow:finished`, once the executor has really let go.
    if (entry.kind === 'workflow') {
      getFileLogger().info(`Workflow "${jobId}" cancelled by user (run: ${entry.runId})`, {
        jobId,
        runId: entry.runId,
      });
      try {
        this.repos.runs.markAsFinished(
          entry.runId,
          RunStatus.Cancelled,
          'Cancelled by user',
          RUN_REASON_CODES.cancelled,
        );
        this.repos.logs.create({
          runId: entry.runId,
          level: LogLevel.Info,
          message: 'Workflow cancelled by user',
          filePath: null,
          timestamp: Date.now(),
        });
      } catch (err) {
        // The abort above IS the cancellation; the run's own finish closes the
        // row as Cancelled once the database takes writes again.
        logRouteWarn(this.app.log, 'Could not record a workflow cancel', {
          jobId,
          runId: entry.runId,
          err,
        });
      }
      return;
    }

    getFileLogger().info(`Job "${jobId}" cancelled by user (run: ${entry.runId})`, {
      jobId,
      runId: entry.runId,
    });
    this.repos.runs.markAsFinished(
      entry.runId,
      RunStatus.Cancelled,
      'Cancelled by user',
      RUN_REASON_CODES.cancelled,
    );
    this.repos.logs.create({
      runId: entry.runId,
      level: LogLevel.Info,
      message: 'Job cancelled by user',
      filePath: null,
      timestamp: Date.now(),
    });

    this.emit('job:finished', {
      jobId,
      runId: entry.runId,
      status: RunStatus.Cancelled,
    });
  }

  /**
   * Pause a running job. The executor finishes the current file, then stops.
   * The remaining plan is persisted so the job can be resumed later.
   */
  pauseJob(jobId: string): void {
    const entry = this.runningJobs.get(jobId);
    if (!entry) {
      throw new JobStateError(`Job "${jobId}" is not running`, JobStateErrorCode.NotRunning);
    }

    if (entry.kind === 'workflow') {
      // The workflow executor's granularity is a whole step, and there is no
      // persisted remaining-plan to resume from. Refusing loudly beats a
      // pause button that reports success and pauses nothing.
      throw new JobStateError(
        `Workflow "${jobId}" cannot be paused — stop it instead`,
        JobStateErrorCode.NotPausable,
      );
    }

    getFileLogger().info(`Job "${jobId}" pause requested (run: ${entry.runId})`, {
      jobId,
      runId: entry.runId,
    });
    entry.pauseController.pause();
    // The actual pause handling happens in executeSync when the executor returns
  }

  /**
   * Resume a paused job on the same run row.
   *
   * SVC-11 (review 2026-10-03): the resumed pass RE-PLANS against the trees
   * as they are now instead of replaying the plan persisted at pause time.
   * That plan can be days old: a delete it scheduled could hit a file that
   * has since reappeared in the source, and a copy could name a source file
   * that is gone. A fresh scan + diff skips everything the first pass already
   * copied (identical size + mtime) and acts only on what is still needed.
   * The paused row keeps the two roots for the configuration check below and
   * the "remaining" figure for the log — not the plan itself (#85).
   */
  resumeJob(jobId: string): string {
    if (this.stopped) {
      throw new JobStateError('The sync engine is stopped', JobStateErrorCode.EngineStopped);
    }
    const job = this.repos.jobs.findById(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    // Prevent resuming if already running
    if (this.runningJobs.has(jobId)) {
      throw new JobStateError(
        `Job "${jobId}" is already running`,
        JobStateErrorCode.AlreadyRunning,
      );
    }

    // Find the paused run — use a status-filtered query so a later skipped run
    // (inserted by the silent-skip logic from issue #55) cannot mask it.
    const pausedRun = this.repos.runs.findLatestByJobIdAndStatus(jobId, RunStatus.Paused);
    if (!pausedRun?.remainingPlan) {
      throw new JobStateError(
        `No paused run found for job "${jobId}"`,
        JobStateErrorCode.NoPausedRun,
      );
    }

    const paused = parsePausedState(pausedRun.remainingPlan);

    // REL-07: refuse to resume against a changed configuration. The remaining
    // plan stores relative paths; if the job's source/destination was edited
    // since the pause, replaying it would silently read/write the WRONG roots.
    // Force a fresh run instead (409 via JobStateError).
    if (paused.sourceRoot !== undefined && paused.destRoot !== undefined) {
      const currentSourceRoot = job.source.type === 'local' ? job.source.path : '';
      const currentDestRoot = job.destination.type === 'local' ? job.destination.path : '';
      if (paused.sourceRoot !== currentSourceRoot || paused.destRoot !== currentDestRoot) {
        throw new JobStateError(
          `Job "${jobId}" configuration changed since it was paused — start a fresh run`,
          JobStateErrorCode.ConfigChanged,
        );
      }
    }

    // Mark run as running again
    this.heldBackRuns.delete(pausedRun.id);
    this.repos.runs.updateStatus(pausedRun.id, RunStatus.Running);
    this.repos.runs.clearRemainingPlan(pausedRun.id);

    const entry: RunningEntry = {
      kind: 'job',
      runId: pausedRun.id,
      abortController: new AbortController(),
      pauseController: new PauseController(),
    };
    this.runningJobs.set(jobId, entry);

    getFileLogger().info(`Job "${job.name}" resumed (run: ${pausedRun.id})`, {
      jobId,
      runId: pausedRun.id,
    });
    this.emit('job:resumed', { jobId, runId: pausedRun.id });

    this.repos.logs.create({
      runId: pausedRun.id,
      level: LogLevel.Info,
      message: `Resuming sync for job "${job.name}" — ${paused.remainingCount} action(s) were pending; re-planning against the current files`,
      filePath: null,
      timestamp: Date.now(),
    });

    entry.settled = this.executeRun(job, pausedRun, entry, true).catch(() => undefined);

    return pausedRun.id;
  }

  /**
   * Currently running legacy Job ids — the ones that have a row in `jobs` and
   * a row in `runs`.
   *
   * Job-shaped, on purpose. `runningJobs` is keyed by job id OR workflow id
   * since workflow runs were registered in it, and handing the mixed set to a
   * caller that counts it against `jobs` made `/mobile/status` report more
   * active jobs than it has jobs at all. Callers that want everything
   * currently executing ask for {@link getRunningIds}.
   */
  getRunningJobs(): string[] {
    return this.runningIdsOfKind('job');
  }

  /** Currently running workflow ids (a Sicherung is one of these). */
  getRunningWorkflows(): string[] {
    return this.runningIdsOfKind('workflow');
  }

  /** Everything currently executing, jobs and workflows together. */
  getRunningIds(): string[] {
    return Array.from(this.runningJobs.keys());
  }

  private runningIdsOfKind(kind: 'job' | 'workflow'): string[] {
    const ids: string[] = [];
    for (const [id, entry] of this.runningJobs) {
      if (entry.kind === kind) ids.push(id);
    }
    return ids;
  }

  /**
   * Start the scheduler with all enabled jobs and workflows.
   *
   * `fireSystemStart: false` (review 2026-11-12 #73): the app restarts the
   * engine after a config restore — the system-start jobs and Sicherungen
   * ran at the process start already and must not run again.
   */
  start({ fireSystemStart = true }: { fireSystemStart?: boolean } = {}): void {
    // SVC-16: a stop() followed by start() (Electron relaunch, the e2e
    // harness) must leave a working engine, not one that refuses every run.
    this.stopped = false;

    // S4 (audit v0.4.2 re-review): sweep orphan `status='running'` rows
    // left over by a previous crash / taskkill / power loss. Without this
    // the Dashboard and `GET /api/runs` show a ghost active job forever.
    const orphans = this.repos.runs.sweepOrphanRunningRunsDetailed();
    const swept = orphans.length;
    if (swept > 0) {
      getFileLogger().info(`Startup: marked ${swept} orphan running run(s) as error`);
      this.app.log.info(`Startup: marked ${swept} orphan running run(s) as error`);
    }
    // #13: only an interrupted run can leave staging files behind — its job's
    // folders are queued for the temp-file sweep below (persisted first).
    this.queueTempSweep(
      orphans.flatMap((r) =>
        r.jobId !== null
          ? [r.jobId]
          : r.workflowId !== null
            ? [workflowSweepEntry(r.workflowId)]
            : [],
      ),
    );

    const enabledJobs = this.repos.jobs.findEnabled();
    this.scheduler.start(enabledJobs, { fireSystemStart });
    getFileLogger().info(`Scheduler started with ${enabledJobs.length} enabled job(s)`);
    this.app.log.info(`Scheduler started with ${enabledJobs.length} enabled jobs`);

    // Schedule enabled workflows with all trigger types
    const allWorkflows = this.repos.workflows.findAll();
    let workflowsScheduled = 0;
    for (const workflow of allWorkflows) {
      if (!workflow.enabled) continue;
      this.addWorkflowToScheduler(workflow);
      workflowsScheduled++;
    }
    getFileLogger().info(`Workflow scheduler started with ${workflowsScheduled} workflow(s)`);
    this.app.log.info(`Workflow scheduler started with ${workflowsScheduled} workflow(s)`);

    // Review 2026-11-12 #21: a Sicherung with the "at system start" trigger
    // was saved and shown as such, and never ran — only jobs were started
    // here. Fired from start() and nowhere else (CORE-17 parity): saving a
    // workflow re-schedules it and must not run it. #73: once per process.
    for (const workflow of fireSystemStart ? allWorkflows : []) {
      if (!workflow.enabled) continue;
      if (!workflow.triggers.some((t) => t.type === TriggerType.SystemStart)) continue;
      getFileLogger().info(`System start triggered workflow "${workflow.id}"`, {
        workflowId: workflow.id,
      });
      void this.runWorkflow(workflow.id, 'schedule').catch((err: unknown) => {
        this.logTriggerError('Workflow system-start trigger error', workflow.id, err);
      });
    }

    // UNDO-RETENTION-1: enforce the 30-day undo retention. Run once shortly
    // after startup (#14: not inside start() — its DB purge is synchronous),
    // then periodically. `unref()` so these timers never keep the event loop
    // (or the e2e harness / before-quit path) alive on their own.
    clearTimeout(this.undoStartTimer);
    this.undoStartTimer = setTimeout(() => {
      this.undoStartTimer = undefined;
      void this.sweepExpiredUndo();
    }, UNDO_START_SWEEP_DELAY_MS);
    this.undoStartTimer.unref?.();
    void this.sweepStaleTempFiles();
    this.undoCleanupTimer = setInterval(() => {
      void this.sweepExpiredUndo();
    }, UNDO_CLEANUP_INTERVAL_MS);
    this.undoCleanupTimer.unref?.();

    // #37: prune the run history after start, then daily.
    clearTimeout(this.historyStartTimer);
    this.historyStartTimer = setTimeout(() => {
      this.historyStartTimer = undefined;
      void this.pruneHistory();
    }, HISTORY_PRUNE_START_DELAY_MS);
    this.historyStartTimer.unref?.();
    clearInterval(this.historyPruneTimer);
    this.historyPruneTimer = setInterval(() => {
      void this.pruneHistory();
    }, HISTORY_PRUNE_INTERVAL_MS);
    this.historyPruneTimer.unref?.();

    this.emit('service:status', {
      running: true,
      // Everything executing, jobs and workflows — this is a status
      // broadcast, not a count measured against the `jobs` table.
      activeJobs: this.getRunningIds(),
    });
  }

  /**
   * Review 2026-11-12 #37: remove finished runs (and their per-file log
   * rows) older than the history setting — default 90 days, 0 keeps all.
   * Works in bounded chunks ({@link RunRepository.pruneHistoryChunk}) and
   * lets the event loop turn between them, so a big database never blocks
   * the service. Running and paused runs, runs with undo entries and the
   * newest run of each job or Sicherung are never removed. Stops when the
   * engine stops. Resolves with the number of runs removed; a failure is
   * logged, never thrown. One prune at a time.
   */
  pruneHistory(): Promise<number> {
    // A call while a prune runs (a lowered setting saved during the start-up
    // prune) gets one more pass after it, which reads the setting again —
    // like the undo sweep. Without it the new value waited for the daily timer.
    if (this.historyPrune !== undefined) {
      this.historyPruneAgain = true;
      return this.historyPrune;
    }
    this.historyPrune = (async (): Promise<number> => {
      let removed = 0;
      do {
        this.historyPruneAgain = false;
        removed += await this.pruneHistoryOnce();
      } while (this.historyPruneAgain && !this.stopped);
      return removed;
    })().finally(() => {
      this.historyPrune = undefined;
    });
    return this.historyPrune;
  }

  private async pruneHistoryOnce(): Promise<number> {
    let removed = 0;
    try {
      const days = parseHistoryRetentionDays((key) => this.repos.settings.get(key));
      const cutoff = historyCutoff(days, Date.now());
      if (cutoff === null) return 0;
      let logs = 0;
      for (;;) {
        const chunk = this.repos.runs.pruneHistoryChunk({
          cutoff,
          maxRuns: HISTORY_PRUNE_MAX_RUNS,
          maxLogs: HISTORY_PRUNE_MAX_LOGS,
        });
        removed += chunk.runsDeleted;
        logs += chunk.logsDeleted;
        if (!chunk.more || this.stopped) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
        // Again after the turn: a stop (and the database closed after it)
        // during it must not run one more chunk on a closed handle.
        if (this.stopped) break;
      }
      if (removed > 0 || logs > 0) {
        getFileLogger().info('Run history pruned', { days, runs: removed, logRows: logs });
        // #74: hand the freed pages back to the file system in small steps
        // (incremental auto-vacuum), the event loop turning between them. A
        // file still without auto-vacuum (its switch was skipped for lack of
        // room) gives nothing back: stop as soon as a step frees nothing.
        let free = Number.POSITIVE_INFINITY;
        while (!this.stopped) {
          const left = this.repos.runs.reclaimFreePages(HISTORY_RECLAIM_PAGES);
          if (left === 0 || left >= free) break;
          free = left;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    } catch (err) {
      logRouteWarn(this.app.log, 'Pruning the run history failed', { err });
    }
    return removed;
  }

  /** #13: the persisted list of job ids whose folders still need a sweep. */
  private readTempSweepPending(): string[] {
    try {
      const parsed: unknown = JSON.parse(this.repos.settings.get(TEMP_SWEEP_PENDING_KEY) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }

  /** #29: queued id → starts that walked its folders without finishing. */
  private readTempSweepAttempts(): Map<string, number> {
    const attempts = new Map<string, number>();
    try {
      const parsed: unknown = JSON.parse(this.repos.settings.get(TEMP_SWEEP_ATTEMPTS_KEY) ?? '{}');
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [id, count] of Object.entries(parsed)) {
          if (typeof count === 'number' && Number.isFinite(count)) attempts.set(id, count);
        }
      }
    } catch {
      // A damaged value starts the count over; the list itself is intact.
    }
    return attempts;
  }

  /**
   * Fix-up of run 3: a run that ENDED (not one cut short) still left a
   * staging file, because removing it failed (a lock). Its folders are queued
   * for the next start's sweep like an interrupted run's — once per run.
   */
  private tempLeftBehindHandler(entry: string): () => void {
    let queued = false;
    return () => {
      if (queued) return;
      queued = true;
      this.queueTempSweep([entry]);
    };
  }

  /**
   * #13: add `jobIds` to the persisted sweep list (`workflow:<id>` for a
   * workflow). On the first start after
   * this change every job is queued once (debris from before it may exist
   * anywhere). Best effort: a settings failure is logged, never thrown.
   */
  private queueTempSweep(jobIds: string[]): void {
    try {
      const pending = new Set(this.readTempSweepPending());
      if (this.repos.settings.get(TEMP_SWEEP_FULL_DONE_KEY) === null) {
        for (const job of this.repos.jobs.findAll()) pending.add(job.id);
      }
      if (this.repos.settings.get(TEMP_SWEEP_WORKFLOWS_FULL_DONE_KEY) === null) {
        for (const wf of this.repos.workflows.findAll()) pending.add(workflowSweepEntry(wf.id));
      }
      for (const id of jobIds) pending.add(id);
      this.repos.settings.set(TEMP_SWEEP_PENDING_KEY, JSON.stringify([...pending]));
      this.repos.settings.set(TEMP_SWEEP_FULL_DONE_KEY, '1');
      this.repos.settings.set(TEMP_SWEEP_WORKFLOWS_FULL_DONE_KEY, '1');
    } catch (err) {
      getFileLogger().warn('Temp-file sweep: could not record the jobs to sweep', { err });
    }
  }

  /** True while a run with this id is registered (job or workflow). */
  private isRunIdActive(runId: string): boolean {
    for (const entry of this.runningJobs.values()) {
      if (entry.runId === runId) return true;
    }
    return false;
  }

  /**
   * #13: the folders a queued sweep entry walks — a job's destination (and
   * the source of a two-way job, whose reverse copies stage there), or the
   * folders a workflow's copy, move and destination steps write to.
   */
  private tempSweepRootsOf(id: string): string[] {
    if (id.startsWith(WORKFLOW_SWEEP_PREFIX)) {
      const workflow = this.repos.workflows.findById(id.slice(WORKFLOW_SWEEP_PREFIX.length));
      return workflow ? workflowWriteFolders(workflow) : [];
    }
    const job = this.repos.jobs.findById(id);
    if (!job) return [];
    const mine: string[] = [];
    if (job.destination.type === 'local' && job.destination.path) {
      mine.push(job.destination.path);
    }
    if (job.type === JobType.SyncTwo && job.source.type === 'local' && job.source.path) {
      mine.push(job.source.path);
    }
    return mine;
  }

  /**
   * WP10 10d: the start-up sweep never touches a network share (no
   * credentialed connection exists then, 10c), so a queued job or workflow
   * with a folder there stays queued. The next run of it that connected its
   * shares calls this — after the connect, before the first file — and
   * walks the entry's write folders with the same `sweepExecutorTempFiles`
   * (only the executor's own `.svtmp-<run id>` names, an hour old, a run's
   * own files spared). Nothing queued: nothing walked. A walk that finished
   * cleanly in every folder takes the entry off the list; otherwise it stays
   * for the next run or start. Never throws — a failed sweep must not fail
   * the backup it precedes.
   */
  private async sweepQueuedTempAfterConnect(entry: string): Promise<void> {
    try {
      if (!this.readTempSweepPending().includes(entry)) return;
      const configuredRoots = resolveAllowedRootsForSync(
        this.repos.settings.get('file_path_allowed_roots'),
      );
      const roots = this.tempSweepRootsOf(entry);
      // Round 3, T4: like the start-up sweep (#0) — ask the drives first and
      // resolve without blocking (N1). An allowed root on a silent drive is
      // left out of the allowlist; a folder on one is not walked and the
      // entry stays queued.
      const drives = await this.rootProber(roots, { optional: configuredRoots });
      if (this.stopped) return;
      const allowedRoots = configuredRoots.filter((root) => drives.isReachable(root));
      let finished = true;
      for (const root of roots) {
        if (this.stopped) return;
        if (!uncAccessPermitted(root) || !drives.isReachable(root)) {
          finished = false;
          continue;
        }
        if (!(await pathExists(root))) continue;
        let canonical: string;
        try {
          canonical = await resolveSafePathAsync(root, { allowedRoots });
        } catch {
          continue; // outside the allowlist: not ours to clean
        }
        const result = await sweepExecutorTempFiles(canonical, {
          isRunActive: (runId) => this.isRunIdActive(runId),
        });
        if (result.truncated || result.skipped > 0 || result.errors.length > 0) finished = false;
        if (result.removed.length > 0) {
          getFileLogger().info(
            `Temp-file sweep: removed ${result.removed.length} stale staging file(s) after connecting`,
            { root: canonical },
          );
        }
        for (const e of result.errors.slice(0, 20)) {
          getFileLogger().warn('Temp-file sweep: could not remove a staging file', e);
        }
      }
      if (!finished) return;
      const left = this.readTempSweepPending().filter((id) => id !== entry);
      this.repos.settings.set(TEMP_SWEEP_PENDING_KEY, JSON.stringify(left));
    } catch (err) {
      getFileLogger().warn('Temp-file sweep after connecting failed', { entry, err });
    }
  }

  /**
   * CORE-22: remove the `*.svtmp-<runId>` staging files a crash, taskkill or
   * power loss left in job folders. Only roots that pass the allowlist are
   * touched. Best effort: every failure is logged and the start carries on.
   *
   * Review 2026-11-12 #13: only the folders of jobs whose run was cut short
   * are walked (the persisted list from {@link queueTempSweep}) — not every
   * source and destination of every job at every start, NAS included: the
   * destination of every job type, and the source only for a two-way job,
   * whose reverse copies stage there. A queued workflow (`workflow:<id>`)
   * contributes the folders its copy, move and destination steps write to —
   * never its sources — through the same guards. A job leaves the list once all its
   * folders were walked to the end with nothing left behind (or are gone /
   * no longer allowed); a folder on a silent drive, a walk cut short by the
   * entry limit, a staging file too young to remove or an entry that failed
   * keeps it queued for the next start.
   *
   * This runs while the scheduler is ALREADY live (a file-watcher or a
   * catch-up trigger can start a run mid-sweep), so three things keep it off
   * live data: only staging files untouched for an hour are candidates (the
   * core default — a file being written has a fresh mtime; only the exact
   * `.svtmp-<uuid>` shape counts, ENG-7); the active run ids are
   * asked per file, right before the unlink, instead of snapshotted per root
   * (workflow copies name their temps after the run id too — such a temp
   * carries the source's old mtime until its rename, so the age alone does
   * not protect it);
   * and a root nested inside another is walked once, not twice.
   */
  private async sweepStaleTempFiles(): Promise<void> {
    const pending = this.readTempSweepPending();
    if (pending.length === 0) return;
    /** Job id → its candidate roots; a job with none left is done. */
    const jobRoots = new Map<string, string[]>();
    let roots: string[];
    /** Canonical root → the jobs whose folder it is (or contains). */
    const rootJobs = new Map<string, Set<string>>();
    /** Jobs that keep a folder for a later start (silent drive). */
    const deferred = new Set<string>();
    /** #29: jobs whose folders were walked but not finished. */
    const rewalk = new Set<string>();
    try {
      const configuredRoots = resolveAllowedRootsForSync(
        this.repos.settings.get('file_path_allowed_roots'),
      );
      const candidates = new Set<string>();
      for (const id of pending) {
        const mine = this.tempSweepRootsOf(id);
        jobRoots.set(id, mine);
        for (const root of mine) candidates.add(root);
      }
      // Review 2026-11-12 #0: the policy canonicalises allowlist entries one
      // by one until one matches, so an allowed folder on a silent drive froze
      // the sweep of folders that had nothing to do with it. Ask the drives
      // first; a folder or allowed root on a silent one is left out.
      const drives = await this.rootProber([...candidates], { optional: configuredRoots });
      if (this.stopped) return;
      const allowedRoots = configuredRoots.filter((root) => drives.isReachable(root));
      const safe = new Map<string, Set<string>>();
      const ownersOf = (raw: string): string[] =>
        [...jobRoots].filter(([, list]) => list.includes(raw)).map(([id]) => id);
      for (const root of candidates) {
        if (this.stopped) return;
        if (!drives.isReachable(root)) {
          for (const id of ownersOf(root)) deferred.add(id);
          continue;
        }
        // Field report 0.10.4: start() runs in the Electron main process and
        // resolveSafePath is synchronous. On a mapped NAS drive still waking
        // up, that realpath can freeze every IPC call of the UI. Wait for the
        // folder asynchronously (thread pool) first: a missing or offline
        // root is skipped, a present one is then resolved without the wait.
        // WP10 10c: a folder on a network share is left alone — no
        // credentialed connection exists at start-up, and the stat would log
        // on as this computer. 10d: its job stays queued; the next run that
        // connects the share sweeps it (`sweepQueuedTempAfterConnect`).
        if (!uncAccessPermitted(root)) {
          for (const id of ownersOf(root)) deferred.add(id);
          continue;
        }
        if (!(await pathExists(root))) continue;
        try {
          // Round 3, T4: without blocking the event loop (N1).
          const canonical = await resolveSafePathAsync(root, { allowedRoots });
          const owners = safe.get(canonical) ?? new Set<string>();
          for (const id of ownersOf(root)) owners.add(id);
          safe.set(canonical, owners);
        } catch {
          // Outside the allowlist: not ours to clean.
        }
      }
      // Shortest first, so a parent is kept and its nested roots dropped —
      // their jobs ride along with the parent's walk.
      const sorted = [...safe.keys()].sort((a, b) => a.length - b.length);
      roots = [];
      for (const root of sorted) {
        // Round 4, U8: both are canonical already — lexical, no realpath.
        const parent = roots.find((kept) => isCanonicalPathWithin(root, kept));
        const owners = safe.get(root) ?? new Set<string>();
        if (parent === undefined) {
          roots.push(root);
          rootJobs.set(root, owners);
        } else {
          for (const id of owners) rootJobs.get(parent)?.add(id);
        }
      }
    } catch (err) {
      getFileLogger().warn('Temp-file sweep: could not enumerate job roots', { err });
      return;
    }

    const isRunActive = (runId: string): boolean => this.isRunIdActive(runId);

    for (const root of roots) {
      if (this.stopped) return;
      try {
        const result = await sweepExecutorTempFiles(root, { isRunActive });
        // The walk stops at the same place every time when truncated; a
        // staging file too young to remove (a crash mid-copy, restarted within
        // the hour) or an entry that failed (locked file, unreadable folder)
        // is still there. Either way the job stays queued for the next start.
        // #29: a folder below the root that cannot be listed is reported on
        // its own (unreadableDirs) and keeps nothing queued — it will not
        // become listable by walking it again at the next start.
        if (result.truncated || result.skipped > 0 || result.errors.length > 0) {
          // Only a walk that could not finish counts towards giving up; a
          // staging file merely too young finishes by itself once old enough.
          const counts = result.truncated || result.errors.length > 0;
          for (const id of rootJobs.get(root) ?? []) {
            deferred.add(id);
            if (counts) rewalk.add(id);
          }
        }
        if (result.removed.length > 0) {
          getFileLogger().info(
            `Temp-file sweep: removed ${result.removed.length} stale staging file(s)`,
            { root },
          );
        }
        if (result.truncated) {
          getFileLogger().info(
            'Temp-file sweep: stopped early in a large folder; staging files beyond the limit stay',
            { root },
          );
        }
        for (const e of result.errors.slice(0, 20)) {
          getFileLogger().warn('Temp-file sweep: could not remove a staging file', e);
        }
        for (const d of result.unreadableDirs.slice(0, 20)) {
          getFileLogger().warn('Temp-file sweep: could not list a folder', d);
        }
        if (result.unreadableDirs.length > 20) {
          getFileLogger().warn(
            `Temp-file sweep: ${result.unreadableDirs.length - 20} more folders could not be listed`,
            { root },
          );
        }
        if (result.errors.length > 20) {
          getFileLogger().warn(
            `Temp-file sweep: ${result.errors.length - 20} more entries could not be processed`,
            { root },
          );
        }
      } catch (err) {
        for (const id of rootJobs.get(root) ?? []) deferred.add(id);
        getFileLogger().warn('Temp-file sweep failed for a job root', { root, err });
      }
    }

    // #13: every queued job whose folders were all walked is done. Re-read
    // the list: a start may have queued more meanwhile.
    try {
      const done = new Set(pending.filter((id) => !deferred.has(id)));
      // #29: an id walked without finishing too often is given up.
      const attempts = this.readTempSweepAttempts();
      for (const id of done) attempts.delete(id);
      for (const id of rewalk) {
        const count = (attempts.get(id) ?? 0) + 1;
        if (count < TEMP_SWEEP_MAX_ATTEMPTS) {
          attempts.set(id, count);
          continue;
        }
        attempts.delete(id);
        done.add(id);
        getFileLogger().info(
          `Temp-file sweep: gave up on the folders of "${id}" after ${count} starts; leftover staging files there stay`,
          { id },
        );
      }
      const left = this.readTempSweepPending().filter((id) => !done.has(id));
      this.repos.settings.set(TEMP_SWEEP_PENDING_KEY, JSON.stringify(left));
      this.repos.settings.set(
        TEMP_SWEEP_ATTEMPTS_KEY,
        JSON.stringify(Object.fromEntries(attempts)),
      );
    } catch (err) {
      getFileLogger().warn('Temp-file sweep: could not update the jobs to sweep', { err });
    }
  }

  /**
   * UNDO-RETENTION-1: delete expired undo rows AND their backup files. The
   * 30-day expiry was previously written but never enforced — `deleteExpired`
   * had no caller and nothing removed the on-disk undo-trash. Runs on a timer
   * (see {@link start}). Best-effort and self-contained: a failure to unlink a
   * single backup is logged and skipped, never throwing into the timer.
   */
  private async sweepExpiredUndo(): Promise<void> {
    // One sweep at a time; a request during a sweep runs once more after it,
    // so a run that ends mid-sweep still has its copies counted.
    if (this.undoSweep) {
      this.undoSweepAgain = true;
      return this.undoSweep;
    }
    this.undoSweep = (async () => {
      do {
        this.undoSweepAgain = false;
        await this.sweepUndoOnce();
      } while (this.undoSweepAgain && !this.stopped);
    })().finally(() => {
      this.undoSweep = undefined;
    });
    return this.undoSweep;
  }

  /**
   * Review 2026-11-12 #13: apply the Undo page's "Automatische Bereinigung"
   * now — after its settings were saved. Lowering the age or the size takes
   * effect at once instead of at the next timer tick.
   */
  applyUndoRetention(): Promise<void> {
    return this.sweepExpiredUndo();
  }

  private async sweepUndoOnce(): Promise<void> {
    let candidates: Array<{ id: string; backupPath: string }>;
    try {
      // Expired by the age written with the entry, then (#13) by the age the
      // user set now (a lowered limit reaches older entries), then the size
      // limit, oldest first. Review 2026-11-12 #173: only LISTED here — a row
      // is deleted once its file is gone, so a file that could not be removed
      // keeps its row and is tried again at the next sweep.
      const retention = parseUndoRetention((key) => this.repos.settings.get(key));
      candidates = this.repos.undo.retentionCandidates({
        olderThan: Date.now() - retention.ageMs,
        maxBytes: retention.maxBytes,
      });
    } catch (err) {
      getFileLogger().warn('Undo retention sweep: DB purge failed', { err });
      return;
    }
    if (candidates.length === 0) return;

    const dirsToTry = new Set<string>();
    const gone: string[] = [];
    let removed = 0;
    let refused = 0;
    let kept = 0;
    for (const { id, backupPath } of candidates) {
      // #151: a row is data — a restored config DB can name any file. Only a
      // regular file inside the undo-trash (links resolved) is deleted; the
      // row of any other is dropped and the path left alone.
      const located = await locateUndoBackup(this.undoDir, backupPath);
      if (located.kind === 'missing') {
        removed++;
        gone.push(id);
        continue;
      }
      if (located.kind === 'refused') {
        if (located.transient === true) {
          kept++;
          continue;
        }
        refused++;
        gone.push(id);
        continue;
      }
      try {
        await rm(located.path, { force: true });
        removed++;
        gone.push(id);
        const parent = dirname(backupPath);
        if (this.undoDir !== undefined && isStrictlyInside(parent, this.undoDir)) {
          dirsToTry.add(parent);
        }
      } catch (err) {
        kept++;
        getFileLogger().warn('Undo retention sweep: could not remove backup file', {
          backupPath,
          err,
        });
      }
    }
    try {
      this.repos.undo.deleteByIds(gone);
    } catch (err) {
      // The files are gone; their rows point at nothing and the restore
      // answers "missing". The next sweep finds them missing and drops them.
      getFileLogger().warn('Undo retention sweep: could not delete the rows', { err });
    }
    if (refused > 0) {
      getFileLogger().warn(
        `Undo retention sweep: left ${refused} file(s) alone that are not in the undo-trash`,
      );
    }
    if (kept > 0) {
      getFileLogger().warn(
        `Undo retention sweep: ${kept} expired backup file(s) could not be removed now; tried again at the next sweep`,
      );
    }

    // Best-effort: prune now-empty run directories under the undo-trash.
    for (const dir of dirsToTry) {
      await rmdir(dir).catch(() => undefined);
    }

    getFileLogger().info(
      `Undo retention sweep: removed ${removed}/${candidates.length} expired backup file(s)`,
    );
  }

  /**
   * Run a workflow by ID using WorkflowExecutor. Resolves with the run id —
   * the id of the workflow's row in `runs` (0.10.4 §A.3) — or with `''` when
   * the workflow was already running and this trigger was recorded as a
   * skipped run instead.
   */
  runWorkflow(workflowId: string, origin: RunOrigin = 'manual'): Promise<string> {
    // SVC-7 / SVC-16: a cron tick or a debounced watcher trigger that lands
    // after stop() must not start a run the shutdown can no longer abort.
    if (this.stopped) {
      return Promise.reject(
        new JobStateError('The sync engine is stopped', JobStateErrorCode.EngineStopped),
      );
    }
    const workflow = this.repos.workflows.findById(workflowId);
    if (!workflow) {
      return Promise.reject(new Error(`Workflow not found: ${workflowId}`));
    }

    // #47, as for a job: the cancelled run has not let go yet. A scheduled
    // start is recorded as skipped below instead.
    if (
      origin !== 'schedule' &&
      this.runningJobs.get(workflowId)?.abortController.signal.aborted === true
    ) {
      return Promise.reject(
        new JobStateError(
          `Workflow "${workflowId}" is still stopping — try again in a moment`,
          JobStateErrorCode.Stopping,
        ),
      );
    }

    // #9, as for a job: a file change during the run plans ONE follow-up
    // run instead of being dropped as a duplicate.
    if (origin === 'watcher' && this.runningJobs.has(workflowId)) {
      this.followUpWanted.add(workflowId);
      getFileLogger().info(
        `Workflow "${workflow.name}" (${workflowId}) changed while running: one follow-up run is planned`,
        { workflowId },
      );
      return Promise.resolve('');
    }

    // Prevent duplicate concurrent runs of the same workflow — a silent skip,
    // recorded like a job's (0.10.4): a nightly Sicherung that did not run
    // because the previous one was still going belongs in the history. The
    // `job:skipped` event stays: it only asks the pages to refresh, and
    // neither the mails nor the renderer's job attribution (F7) read it.
    if (this.runningJobs.has(workflowId)) {
      getFileLogger().info(`Workflow "${workflow.name}" (${workflowId}) skipped: already running`);
      try {
        this.repos.runs.createSkipped(
          { workflowId },
          'Sicherung läuft bereits',
          RUN_REASON_CODES.alreadyRunning,
        );
      } catch (err) {
        logRouteWarn(this.app.log, 'Could not record a skipped workflow run', { workflowId, err });
      }
      this.emit('job:skipped', { jobId: workflowId, reason: 'already-running' });
      return Promise.resolve('');
    }

    // The run row first: its id IS the run id (it replaced the synthetic
    // `wf-run-<uuid>` of SVC-25), so the ledger rows, every step event and the
    // history name one and the same run. A database that cannot take the row
    // refuses the run before anything is registered.
    let run: Run;
    try {
      run = this.repos.runs.create({ workflowId });
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }

    // Register BEFORE anything async can interleave: the dedup guard above is
    // only real if a second caller (cron, file watcher, POST /run) finds the
    // entry already there. Two concurrent runs of one Sicherung resolve the
    // same target name, compute the same `<target>.tmp`, and
    // `writePackedArtifact` unconditionally removes that directory at start —
    // wiping the sibling run's half-written archive.
    const entry: RunningEntry = {
      kind: 'workflow',
      runId: run.id,
      abortController: new AbortController(),
      pauseController: new PauseController(),
    };
    this.runningJobs.set(workflowId, entry);
    // #12: announced the moment it is registered. Guarded: a throwing
    // listener must not leave the id registered with nothing running.
    try {
      this.emit('workflow:started', { workflowId, runId: run.id, origin });
    } catch (listenerError) {
      logRouteError(this.app.log, 'workflow:started listener threw', {
        workflowId,
        err: listenerError,
      });
    }

    // Everything from here to `executor.execute(...)` can throw (the one
    // await — the drive probe for a stored work folder — sits in front of it): `settings.get` is a better-sqlite3 read that raises on
    // SQLITE_BUSY / a closed or corrupt DB, `resolveAllowedRootsForSync`
    // rejects a malformed allowlist, and the constructor plus the listener
    // wiring are ordinary code. Without this guard the id stayed in the map
    // FOREVER on any of them — every later cron tick hit the dedup check
    // above, logged `job:skipped`, and that Sicherung never ran again until
    // the service was restarted. A permanently disabled backup is a worse
    // outage than the race the registration exists to prevent, so the
    // registration is undone on the way out. Rejected rather than thrown so
    // the cron / watcher callers' `.catch(...)` sees it — a synchronous throw
    // out of this method would escape them entirely. The run row is closed
    // as an Error with the reason (0.10.4), instead of sitting in `running`
    // until the next start's orphan sweep.
    const failStart = (err: unknown): Promise<string> => {
      // Identity, not the key: `stop()` may have cleared the map meanwhile
      // and a restarted run registered under the same id. Review 2026-11-12
      // #159: a follow-up asked for during this start goes with it, as for a
      // job whose run failed — or the next unrelated green run starts one.
      if (this.runningJobs.get(workflowId) === entry) {
        this.runningJobs.delete(workflowId);
        this.followUpWanted.delete(workflowId);
      }
      const error = err instanceof Error ? err : new Error(String(err));
      try {
        this.repos.runs.markAsFinished(run.id, RunStatus.Error, error.message);
      } catch {
        // The database is most likely what failed; the orphan sweep at the
        // next start closes the row.
      }
      // Review 2026-11-12 #96: this path ended without any event. For an
      // unattended run (schedule, watcher) that meant no failure mail, no red
      // tray, no page refresh and no line in the daily log. `workflow:finished`
      // is a workflow's only terminal event — sent here too, in the usual
      // order: row final, id free, then the event. Guarded, so a throwing
      // listener cannot replace the error the caller is waiting for.
      getFileLogger().error(`Workflow "${workflow.name}" could not start: ${error.message}`, {
        workflowId,
        runId: run.id,
      });
      try {
        this.emit('workflow:finished', {
          workflowId,
          runId: run.id,
          summary: failedWorkflowSummary(workflowId, run.id, 0),
          cancelled: false,
          status: RunStatus.Error,
        });
      } catch (listenerError) {
        logRouteError(this.app.log, 'workflow:finished listener threw', {
          workflowId,
          runId: run.id,
          err: listenerError,
        });
      }
      return Promise.reject(error);
    };
    // #186: cancelled (or the engine stopped) before the executor existed.
    // cancelJob / stop() already closed the row as Cancelled; the guarded
    // update below only covers a row nobody closed. Same order as failStart:
    // row final, id free, then the workflow's terminal event.
    const abandonStart = (): Promise<string> => {
      if (this.runningJobs.get(workflowId) === entry) {
        this.runningJobs.delete(workflowId);
        this.followUpWanted.delete(workflowId); // #159
      }
      try {
        this.repos.runs.markAsFinished(
          run.id,
          RunStatus.Cancelled,
          'Cancelled by user',
          RUN_REASON_CODES.cancelled,
        );
      } catch {
        // The DB may already be closed in the tail end of shutdown.
      }
      try {
        this.emit('workflow:finished', {
          workflowId,
          runId: run.id,
          summary: failedWorkflowSummary(workflowId, run.id, 0),
          cancelled: true,
          status: RunStatus.Cancelled,
        });
      } catch (listenerError) {
        logRouteError(this.app.log, 'workflow:finished listener threw', {
          workflowId,
          runId: run.id,
          err: listenerError,
        });
      }
      return Promise.resolve(run.id);
    };
    const start = (staging?: StagingProbe): Promise<string> => {
      try {
        return this.startWorkflowRun(workflow, entry, staging);
      } catch (err) {
        return failStart(err);
      }
    };

    try {
      // Review 2026-11-12 #0: a stored work folder for archives is resolved
      // and checked against every job's and Sicherung's folders — synchronous
      // realpath calls. The drives behind all of them are asked first; with
      // no stored folder there is nothing to ask and the run starts at once.
      const stored = this.repos.settings.get(BACKUP_STAGING_SETTING)?.trim() ?? '';
      if (stored === '') return start();
      const paths = [stored, ...this.allConfiguredLocalPaths()];
      // #186: Stop (and stop()) end the wait at once — a silent drive takes up
      // to the probe timeout, and meanwhile the id stayed registered.
      const signal = entry.abortController.signal;
      // #87: the other jobs' and Sicherungen's folders are optional — one of
      // them on a dead NAS must not hold every Sicherung up for 30 s.
      //
      // WP10 10b/10c: folders on a network share are not asked here — a
      // share is connected only when the run starts (asking before would log
      // on as this computer), and a "silent" answer from before the connect
      // would be reused by the executor.
      const askNow = (p: string): boolean => !isNetworkPath(p);
      const required = [stored, ...collectWorkflowLocalPaths(workflow)].filter(askNow);
      const optional = paths.filter(askNow);
      return probeUnlessAborted(this.rootProber, required, signal, { optional }).then(
        (probe) =>
          probe === undefined || signal.aborted || this.stopped
            ? abandonStart()
            : start({ paths: optional, probe }),
        (err: unknown) => failStart(err),
      );
    } catch (err) {
      return failStart(err);
    }
  }

  /** Every local folder of every job and Sicherung (the staging-conflict set). */
  private allConfiguredLocalPaths(): string[] {
    return [
      ...this.repos.jobs.findAll().flatMap((job) => collectJobLocalPaths(job)),
      ...this.repos.workflows.findAll().flatMap((wf) => collectWorkflowLocalPaths(wf)),
    ];
  }

  /**
   * 0.10.4 §C.1: this mode's default work folder for archives — `C:\temp` /
   * `/tmp` embedded, `<data dir>\staging` as the service.
   */
  defaultStagingRoot(): string {
    return defaultStagingRootFor({ serviceMode: this.serviceMode });
  }

  /**
   * 0.10.4 §C.1: where the next packed Sicherung is built — the stored
   * setting while the path policy accepts it and no job or Sicherung
   * contains it, else the default. A refused stored value is logged and
   * never used. `isReachable` comes from a drive probe that covered the
   * stored folder and every job's folders (review 2026-11-12 #0).
   */
  effectiveStagingRoot(isReachable?: (p: string) => boolean): string {
    const stored = this.repos.settings.get(BACKUP_STAGING_SETTING);
    return resolveStagingRoot({
      stored: stored ?? undefined,
      serviceMode: this.serviceMode,
      isReachable,
      isInUse: (c) => findStagingConflicts(this.repos, c, isReachable).length > 0,
      onIgnored: (value, err) => {
        getFileLogger().warn(
          'Ignoring the configured work folder for archives; using the default instead',
          { stored: value, error: err instanceof Error ? err.message : String(err) },
        );
      },
    });
  }

  /**
   * The registered half of {@link runWorkflow}: builds the executor and hands
   * the run off. Split out so every failure between the registration and the
   * executor taking ownership lands in one `catch` that frees the id again.
   */
  private startWorkflowRun(
    workflow: Workflow,
    entry: RunningEntry,
    staging?: StagingProbe,
  ): Promise<string> {
    const workflowId = workflow.id;
    const { runId, abortController } = entry;
    this.app.log.info({ workflowId, runId }, 'Starting workflow run');

    // SEC-C2: load the user-configured path allowlist from settings.
    // FILE-POLICY-H1 (v0.2.2): use `resolveAllowedRootsForSync` which falls
    // back to `getDefaultAllowedRoots()` on an unset setting, so workflows
    // are also never run without an allowlist enforced.
    const allowedRoots = resolveAllowedRootsForSync(
      this.repos.settings.get('file_path_allowed_roots'),
    );

    // 0.10.4 §A.3: the run's own log rows, buffered like a job's per-file
    // log. Its methods never throw — they run inside the executor's emit.
    const runLog = new WorkflowRunLog({
      runId,
      workflow,
      persist: (rows) => this.repos.logs.createMany(rows),
      onPersistError: (err, count) => {
        if (this.stopped) return; // DB closed during shutdown
        this.app.log.warn({ err, workflowId, runId }, 'Failed to persist workflow log rows');
        getFileLogger().warn(`Could not persist ${count} workflow log row(s)`, {
          workflowId,
          runId,
          err,
        });
      },
    });
    runLog.info(`Starting workflow "${workflow.name}"`);

    // The ledger is injected here and nowhere else: without it the
    // `retention` step refuses every deletion (see WorkflowExecutor).
    const executor = new WorkflowExecutor(allowedRoots, this.repos.backupArtifacts, {
      // §C: packed archives are built in the effective work folder and verified
      // at the destination by hash before they take their name.
      stagingRoot: this.effectiveStagingRoot(
        staging ? (p: string): boolean => staging.probe.isReachable(p) : undefined,
      ),
      // Review 2026-11-12 #0: the executor asks the drives before its first
      // synchronous policy call. Drives the staging probe already asked are
      // not asked twice — a silent one would cost the timeout again.
      probeRoots: staging ? reuseProbe(staging, this.rootProber) : this.rootProber,
      // Review 2026-11-12 #46: a replaced destination file goes to the undo
      // trash first, with a row on this run — as in a job's run.
      ...(this.undoDir ? { undoDir: this.undoDir } : {}),
    });
    const undoRows = this.recordWorkflowUndoRows(executor, workflowId, runId);
    executor.onProgress((event) => {
      this.app.log.info(
        { workflowId, runId, event },
        `Workflow step ${event.stepId} (${event.stepType}): ${event.status}`,
      );
    });
    executor.onFinished((event) => {
      this.app.log.info(
        { workflowId, runId, event },
        `Workflow "${workflow.name}" ${event.success ? 'completed' : 'finished with errors'}`,
      );
    });

    // Forward step-level events to WebSocket clients — after recording them,
    // so a throwing listener cannot cost the run its log line.
    executor.on('temp:left-behind', this.tempLeftBehindHandler(workflowSweepEntry(workflowId)));
    executor.on('step:started', (event: StepStartedEvent) => {
      runLog.stepStarted(event);
      this.emit('step:started', event);
    });
    //
    // Review 2026-11-12 #48: progress, completed and log go out with the
    // workflow id. Only `step:started` and `run:summary` carried it, so a
    // window that opened inside a long step could not tell which Sicherung
    // the progress belonged to once a second thing was active.
    executor.on('step:progress', (event: StepProgressEvent) => {
      this.emit('step:progress', { ...event, workflowId });
    });
    // Review 2026-11-12 #137: the LIVE stream of info lines is limited per
    // step (a source with 20 000 unreadable files sent 20 000 WebSocket
    // frames to every window). Every line still reaches the run's log rows;
    // warn / error / coded lines are never held back.
    const liveLog = new LiveLogLimiter<StepLogEvent>((event) => {
      this.emit('step:log', { ...event, workflowId });
    });
    executor.on('step:completed', (event: StepCompletedEvent) => {
      runLog.stepCompleted(event);
      liveLog.flush(event.stepId);
      this.emit('step:completed', { ...event, workflowId });
    });
    executor.on('step:log', (event: StepLogEvent) => {
      runLog.stepLog(event);
      liveLog.push(event);
      // Every level reaches the run's log rows above (0.10.4). Warn + error
      // ALSO go to the daily file log, which carries every other unattended
      // event of this service: the Sicherung step types decide to warn
      // instead of fail ("no files were backed up", "could not remove an old
      // backup") on the strength of somebody seeing the warning, and the file
      // log is the trace that survives a database that could not take a row.
      if (event.level === 'warn' || event.level === 'error') {
        const context = { workflowId, runId, stepId: event.stepId };
        if (event.level === 'error') {
          getFileLogger().error(`Workflow step ${event.stepId}: ${event.message}`, context);
        } else {
          getFileLogger().warn(`Workflow step ${event.stepId}: ${event.message}`, context);
        }
      }
    });
    let summary: RunSummaryEvent | undefined;
    executor.on('run:summary', (event: RunSummaryEvent) => {
      summary = event;
      liveLog.flushAll();
      this.emit('run:summary', event);
    });
    const startedAt = Date.now();
    const emitFinished = (status: RunStatus): void => {
      this.emit('workflow:finished', {
        workflowId,
        runId,
        // An executor that threw never produced a summary; report the run as
        // failed rather than leaving listeners without a terminal event.
        summary: summary ?? failedWorkflowSummary(workflowId, runId, Date.now() - startedAt),
        cancelled: abortController.signal.aborted,
        status,
      });
    };
    // CORE-19: `success && partial` (a source with unreadable folders, a
    // backup that skipped unreadable files) is a Warning, never a clean run.
    const workflowStatus = (): RunStatus => {
      if (abortController.signal.aborted) return RunStatus.Cancelled;
      if (!summary?.success) return RunStatus.Error;
      return partial || summary.partial === true ? RunStatus.Warning : RunStatus.Success;
    };

    let partial = false;
    let executionError: string | undefined;
    // WP10 10b: the registered shares of every step's folder are connected
    // before the first step runs, and let go once the run is closed —
    // whatever the outcome (cancel and shutdown included). A share that
    // cannot be connected fails the run before any file is touched. Nothing
    // to connect: the executor starts synchronously, as before.
    let shareLease: ShareLease | undefined;
    const connector = this.app.networkShareConnector;
    const workflowPaths = collectWorkflowLocalPaths(workflow);
    const start = (): ReturnType<typeof executor.execute> =>
      connector.needsConnect(workflowPaths)
        ? connector.acquireForPaths(workflowPaths).then(async (lease) => {
            shareLease = lease;
            // 10d: leftovers of an interrupted run on the share, now reachable.
            await this.sweepQueuedTempAfterConnect(workflowSweepEntry(workflowId));
            return executor.execute(workflow, runId, abortController.signal);
          })
        : executor.execute(workflow, runId, abortController.signal);
    // Review round 2 (A5-rest): one share under two server names, as for a
    // job run — checked before any share is connected. Only workflows with
    // a UNC or drive path on both sides look anything up (the rest start as before).
    const executed =
      workflowUncPairs(workflow.steps).length > 0
        ? workflowUncAliasRefusal(
            workflow,
            (uncRoot) => this.app.networkShareServerAddresses(uncRoot),
            this.app.networkDriveTarget,
          ).then((refusal) => {
            if (refusal !== undefined) {
              throw new WorkflowRootsRefusedError(refusal.message, refusal.code);
            }
            return start();
          })
        : start();
    entry.settled = executed
      .then((result) => {
        partial = result.partial === true;
      })
      .catch((err: unknown) => {
        executionError = err instanceof Error ? err.message : String(err);
        if (err instanceof NetworkShareConnectError || err instanceof WorkflowRootsRefusedError) {
          // The run's reason, with its code, in the run's own log.
          runLog.error(err.message, err.code);
          getFileLogger().error(`Workflow "${workflow.name}" could not start: ${err.message}`, {
            workflowId,
            runId,
            code: err.code,
          });
          return;
        }
        logRouteError(this.app.log, 'Workflow execution error', { workflowId, runId, err });
      })
      .finally(() => {
        // Held-back lines are said before the run's end; no timer survives it.
        try {
          liveLog.flushAll();
        } finally {
          liveLog.dispose();
        }
        const status = workflowStatus();
        // The row first, while the id is still registered: `deleteWorkflow`
        // waits for the id to be released and must find the row final then.
        // Guarded inside — nothing here may reject this detached promise.
        this.finishWorkflowRun(runId, runLog, status, summary, executionError);
        // #46 follow-up: like a job run — the trash grew, so the user's
        // size limit (#13) is applied now, not at the next timer tick.
        if (undoRows.written() > 0) void this.sweepExpiredUndo();
        // Frees the id for the next scheduled run — but ONLY if the map still
        // holds THIS run. `stop()` clears the whole map while this promise is
        // still settling, so a shutdown immediately followed by a restart (the
        // e2e harness does exactly that, and so does an Electron relaunch)
        // could otherwise have the stale `.finally` of the old run delete the
        // fresh entry of the new one — leaving a live Sicherung unregistered
        // again, with no dedup, no cancel and no shutdown abort. Identity, not
        // the key: a restarted run of the same workflow registers under the
        // same workflow id.
        const owned = this.runningJobs.get(workflowId) === entry;
        if (owned) this.runningJobs.delete(workflowId);
        // #9: the one follow-up a file change asked for during this run —
        // only after a run that ended well, and through the tracked,
        // unref'ed debounce timer that unscheduling and stop() clear (SVC-7).
        if (owned && this.followUpWanted.delete(workflowId)) {
          const endedWell = status === RunStatus.Success || status === RunStatus.Warning;
          if (endedWell && !this.stopped) {
            this.triggerWorkflowDebounced(workflowId, FOLLOW_UP_DELAY_MS);
          }
        }
        // After the id is free, so a listener that starts the next run is not
        // skipped as a duplicate — and guarded, so a throwing listener cannot
        // turn into an unhandled rejection of this detached promise.
        try {
          emitFinished(status);
        } catch (err) {
          logRouteError(this.app.log, 'workflow:finished listener threw', {
            workflowId,
            runId,
            err,
          });
        }
        // Review C5: the share goes LAST, like a job run's — removing the
        // mapping can take up to 20 s, and the row and the UI must not say
        // "running" meanwhile. `settled` still waits for it (stop()).
        return shareLease?.release();
      });

    return Promise.resolve(runId);
  }

  /**
   * Close a workflow run's row (0.10.4 §A.3).
   *
   * The statistics come from the run summary: files found at the source,
   * files that went into the artifact, and the artifact's size. The row also
   * gets the status and the first cause. Idempotent: a row that `cancelJob`
   * or `stop()` already closed keeps its status and reason (REL-04), and its
   * statistics are still recorded (REL-05). Never throws.
   */
  private finishWorkflowRun(
    runId: string,
    runLog: WorkflowRunLog,
    status: RunStatus,
    summary: RunSummaryEvent | undefined,
    executionError: string | undefined,
  ): void {
    const filesScanned = summary?.filesScanned ?? 0;
    const filesCopied = summary?.filesCopied ?? 0;
    const bytes = summary?.bytesTransferred ?? 0;
    // #58: the values beside the English line, for the user's language.
    runLog.info(
      `Workflow finished: ${status} — ${filesScanned} file(s) found, ` +
        `${filesCopied} written, ${bytes} byte(s)`,
      RUN_LOG_LINE_CODES.runFinished,
      { status, filesScanned, filesCopied, bytes },
    );
    runLog.flush();
    try {
      if (summary) {
        this.repos.runs.updateStats(runId, {
          filesScanned: summary.filesScanned,
          filesCopied: summary.filesCopied,
          filesSkipped: summary.skipped,
          bytesTotal: summary.bytesTransferred,
          throughputBytes: summary.throughputBytes,
        });
      }
      const reason = workflowRunReason(status, runLog, summary, executionError);
      this.repos.runs.markAsFinished(runId, status, reason.message, reason.code);
    } catch (err) {
      if (this.stopped) return; // DB closed during shutdown
      this.app.log.error({ runId, err }, 'Could not close the workflow run row');
      getFileLogger().error('Could not close a workflow run row', { runId, err });
    }
  }

  /**
   * v0.2.3 FEATURE (SystemShutdown trigger): run every enabled job whose
   * trigger list contains a `SystemShutdown` trigger, bounded by a hard
   * deadline. Intended to be called from the Electron main `before-quit`
   * handler BEFORE `stop()` — so the shutdown sync executes a real pass
   * while the scheduler + watchers are still alive.
   *
   * Behaviour:
   *   - Enumerate enabled jobs via `this.repos.jobs.findAll()` and filter
   *     for a SystemShutdown trigger
   *   - Kick each one off via `runJob(jobId)` which already wires up the
   *     abort controller + pause controller
   *   - Await ALL of them concurrently with a Promise.race against the
   *     deadline timeout
   *   - When the deadline hits, abort all still-running shutdown jobs so
   *     the STABILITY-H1 AbortSignal path stops the executor loops at
   *     the next file boundary — nothing is left hanging
   *
   * Returns when every shutdown job has finished (successfully or
   * cancelled-by-deadline). Does NOT throw — any per-job error is logged
   * and does not block the other jobs.
   */
  async runShutdownJobsWithDeadline(deadlineMs: number = 15_000): Promise<void> {
    if (this.stopped) return;

    const allJobs = this.repos.jobs.findAll();
    const shutdownJobs = allJobs.filter(
      (j) => j.enabled && j.triggers.some((t) => t.type === TriggerType.SystemShutdown),
    );

    if (shutdownJobs.length === 0) return;

    this.app.log.info(
      { count: shutdownJobs.length, deadlineMs },
      'Running SystemShutdown jobs before exit',
    );

    // Kick off each shutdown job. `runJob` is synchronous-ish — it creates
    // a Run row, starts the executor via `void this.executeSync(...)`, and
    // returns. The actual completion is tracked via `runningJobs`.
    const runIds: string[] = [];
    for (const job of shutdownJobs) {
      try {
        this.shutdownJobIds.add(job.id);
        // An automatic start: the quit asked for it, not the user — a
        // paused job stays paused (review 2026-11-12 #83).
        const runId = this.runJob(job.id, 'schedule');
        if (runId !== '') runIds.push(runId);
        else this.shutdownJobIds.delete(job.id);
      } catch (err) {
        this.shutdownJobIds.delete(job.id);
        logRouteWarn(this.app.log, 'Failed to start SystemShutdown job', { jobId: job.id, err });
      }
    }
    try {
      await this.awaitShutdownJobs(shutdownJobs, runIds, deadlineMs);
    } finally {
      // A run that never reached its probe must not cap a later one.
      this.shutdownJobIds.clear();
    }
  }

  private async awaitShutdownJobs(
    shutdownJobs: readonly Job[],
    runIds: readonly string[],
    deadlineMs: number,
  ): Promise<void> {
    // Wait for all of them to drain out of `runningJobs`, with the deadline.
    // When a job finishes (success, error, or cancelled), `executeSync`
    // calls `this.runningJobs.delete(job.id)`. Poll every 100 ms — cheap
    // and responsive.
    const startedAt = Date.now();
    const relevantJobIds = new Set(shutdownJobs.map((j) => j.id));
    while (Date.now() - startedAt < deadlineMs) {
      const stillRunning = Array.from(this.runningJobs.keys()).some((id) => relevantJobIds.has(id));
      if (!stillRunning) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // Deadline hit — abort any still-running shutdown jobs. Their
    // AbortSignal paths (STABILITY-H1) stop the executor loops at the
    // next file boundary, so they don't keep Node alive forever.
    logRouteWarn(this.app.log, 'SystemShutdown deadline exceeded — aborting remaining jobs', {
      runIds,
      deadlineMs,
    });
    for (const [jobId, entry] of this.runningJobs) {
      if (!relevantJobIds.has(jobId)) continue;
      entry.abortController.abort();
      try {
        this.repos.runs.markAsFinished(
          entry.runId,
          RunStatus.Cancelled,
          'SystemShutdown deadline exceeded',
        );
      } catch {
        // DB may already be closed in the tail end of shutdown.
      }
    }

    // Brief grace period so the aborted executors have time to exit their
    // current file cleanly before the caller proceeds to `stop()`.
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  /**
   * Review 2026-11-12 #18: wait — at most `deadlineMs` — until every run
   * `stop()` aborted has let go. A file already in flight still lands (its
   * move into the undo trash, an archive taking its name), and its undo or
   * ledger row needs the open database. Call between `stop()` and closing
   * the database. Resolves false when the deadline passed first.
   */
  async drain(deadlineMs: number): Promise<boolean> {
    const pending = this.draining;
    if (pending.length === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      Promise.allSettled(pending).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), deadlineMs);
      }),
    ]);
    clearTimeout(timer);
    if (done) this.draining = this.draining.filter((p) => !pending.includes(p));
    return done;
  }

  /**
   * Gracefully stop the scheduler and wait for running jobs to finish.
   */
  stop(): void {
    this.stopped = true;
    getFileLogger().info('Scheduler stopping');
    this.scheduler.stop();
    // Open compare previews (follow-up of #10): they are not runs, but they
    // scan both folders and must not outlive the engine.
    for (const preview of this.previewAborts) preview.abort();
    this.previewAborts.clear();

    // UNDO-RETENTION-1: stop the retention sweep timers.
    clearTimeout(this.undoStartTimer);
    this.undoStartTimer = undefined;
    if (this.undoCleanupTimer) {
      clearInterval(this.undoCleanupTimer);
      this.undoCleanupTimer = undefined;
    }
    clearTimeout(this.historyStartTimer);
    this.historyStartTimer = undefined;
    clearInterval(this.historyPruneTimer);
    this.historyPruneTimer = undefined;

    // Stop workflow cron tasks. Review 2026-11-12 #104: `destroy`, which
    // also removes them from node-cron's module-level registry.
    for (const tasks of this.workflowCronTasks.values()) {
      for (const task of tasks) void task.destroy();
    }
    this.workflowCronTasks.clear();
    for (const guards of this.workflowDstGuards.values()) {
      for (const guard of guards) guard.stop();
    }
    this.workflowDstGuards.clear();

    // Close workflow file watchers, and drop the triggers they already armed
    // (SVC-7) — a debounce timer firing after stop() started a run the
    // shutdown could no longer abort.
    for (const watchers of this.workflowWatchers.values()) {
      for (const w of watchers) void w.close();
    }
    this.workflowWatchers.clear();
    this.workflowWatchGeneration.clear();
    for (const id of Array.from(this.workflowDebounceTimers.keys())) {
      this.clearWorkflowTriggers(id);
    }
    for (const pending of this.missedRuns.values()) clearTimeout(pending.timer);
    this.missedRuns.clear();
    // #9: no follow-up run after the engine stopped.
    for (const timer of this.jobFollowUpTimers.values()) clearTimeout(timer);
    this.jobFollowUpTimers.clear();
    this.followUpWanted.clear();

    // Cancel all running jobs AND workflows. Without the workflow half, a
    // Sicherung kept writing its archive through `before-quit` and the run
    // outlived the process that was supposed to own it. Both kinds have a
    // `runs` row (0.10.4), and both are closed here.
    for (const [jobId, entry] of this.runningJobs) {
      entry.abortController.abort();
      if (entry.settled !== undefined) this.draining.push(entry.settled);
      try {
        this.repos.runs.markAsFinished(
          entry.runId,
          RunStatus.Cancelled,
          'Service stopped',
          RUN_REASON_CODES.serviceStopped,
        );
      } catch {
        // DB may already be closed during shutdown
      }
      this.app.log.info(
        { jobId, runId: entry.runId, kind: entry.kind },
        'Cancelled running job during shutdown',
      );
    }
    this.runningJobs.clear();

    this.emit('service:status', {
      running: false,
      activeJobs: [],
    });
  }

  /**
   * Add a job to the scheduler.
   */
  addJobToScheduler(job: Job): void {
    this.scheduler.addJob(job);
  }

  /**
   * Remove a job from the scheduler. `keepFollowUp` (review 2026-11-12 #158):
   * an edit that leaves the job enabled re-registers its triggers right
   * after — the follow-up a file change asked for stays, since the new
   * watcher never sees that change again.
   */
  removeJobFromScheduler(jobId: string, { keepFollowUp = false }: SchedulerRemoval = {}): void {
    // A watcher change still waiting out its debounce dies with the timer
    // below, and the new watcher never sees it: re-armed as a follow-up, as
    // removeWorkflowFromScheduler does.
    const armed = keepFollowUp && this.scheduler.hasPendingTrigger(jobId);
    this.scheduler.removeJob(jobId);
    // #9: a disabled or deleted job gets no follow-up run.
    if (!keepFollowUp) {
      this.dropFollowUp(jobId);
    } else if (armed && !this.stopped) {
      if (this.runningJobs.has(jobId)) this.followUpWanted.add(jobId);
      else this.armJobFollowUp(jobId);
    }
  }

  /**
   * Add a workflow's triggers (cron + file-watcher) to the scheduler.
   */
  addWorkflowToScheduler(workflow: {
    id: string;
    enabled: boolean;
    triggers: import('@syncvault/core').Trigger[];
    steps: Array<{ type: string; config: Record<string, unknown> }>;
  }): void {
    if (!workflow.enabled) return;
    const tasks: ScheduledTask[] = [];
    const guards: DstGapGuard[] = [];
    const fileTriggers: FileEventTrigger[] = [];

    for (const trigger of workflow.triggers) {
      if (trigger.type === TriggerType.Schedule) {
        if (!cron.validate(trigger.cron)) {
          // Review 2026-11-12 #50: this was a bare `continue` — a Sicherung
          // whose stored schedule cannot be armed never ran and said so
          // nowhere. New schedules are refused at save time; this is for
          // rows saved before that check.
          getFileLogger().error(
            `Schedule of workflow "${workflow.id}" is not armed: invalid cron expression "${trigger.cron}"`,
            { workflowId: workflow.id },
          );
          logRouteError(this.app.log, 'Invalid cron expression — schedule not armed', {
            workflowId: workflow.id,
          });
          continue;
        }
        const runScheduled = (): void => {
          void this.runWorkflow(workflow.id, 'schedule').catch((err: unknown) => {
            this.logTriggerError('Workflow cron trigger error', workflow.id, err);
          });
        };
        // Filled in once the task exists; the task's callbacks re-arm it.
        const dst: { guard?: DstGapGuard } = {};
        // Review 2026-11-12 #8: a timer that fires late (sleep, a busy
        // process) still runs its most recent slot.
        const task = cron.schedule(
          trigger.cron,
          () => {
            dst.guard?.rearm(); // #71
            runScheduled();
          },
          lateRunCronOptions(),
        );
        task.on('execution:missed', (context) => {
          dst.guard?.rearm(); // #71
          this.noteMissedRun(workflow.id, { workflowId: workflow.id }, context.date);
        });
        tasks.push(task);
        // Review 2026-11-12 #71: node-cron drops a slot in the
        // spring-forward gap (02:00 on the last Sunday of March) without a
        // word; the guard runs it once at the moment of the jump.
        const guard = startDstGapGuard(trigger.cron, {
          onSlot: runScheduled,
          onMissed: (slot) => this.noteMissedRun(workflow.id, { workflowId: workflow.id }, slot),
          nextRegularRun: () => task.getNextRuns(1)[0],
        });
        dst.guard = guard;
        guards.push(guard);
      } else if (isFileEventTrigger(trigger)) {
        fileTriggers.push(trigger);
      } else if (trigger.type === TriggerType.SystemShutdown) {
        // Review 2026-11-12 #21: only reachable through the API. A packed
        // Sicherung cannot finish inside the quit deadline, so this is not
        // run — but it is said, not dropped.
        getFileLogger().warn(
          `Workflow "${workflow.id}" has a system-shutdown trigger, which is not supported for a Sicherung: it will not run at shutdown`,
          { workflowId: workflow.id },
        );
      }
    }

    // ONE watcher per workflow, over EVERY local source folder.
    //
    // Review 2026-11-12 #24: only the first source step was watched — a
    // Sicherung over two folders never started for a change in the second.
    // Review 2026-11-12 #20: each file-event trigger opened its own
    // recursive watcher on the same tree (up to three).
    const sourcePaths = [
      ...new Set(
        workflow.steps
          .filter((s) => s.type === 'source')
          .map((s) => sourceStepPath(s.config).trim())
          .filter((p) => p !== ''),
      ),
    ];
    // Review N1: the folders are resolved asynchronously (a sleeping NAS
    // behind a mapped drive must not block the event loop); the watcher is
    // put on once they are known, if the workflow is still scheduled then.
    if (fileTriggers.length > 0) {
      const generation = ++this.workflowWatchCounter;
      this.workflowWatchGeneration.set(workflow.id, generation);
      const setup = resolveWatchRoots(sourcePaths)
        .then((realOf) => {
          if (this.stopped || this.workflowWatchGeneration.get(workflow.id) !== generation) return;
          this.armWorkflowWatcher(workflow, fileTriggers, sourcePaths, realOf);
        })
        .catch((err: unknown) => {
          logRouteError(this.app.log, 'Could not set up the file watcher of a workflow', {
            workflowId: workflow.id,
            err,
          });
        })
        .finally(() => {
          this.pendingWorkflowWatchSetups.delete(setup);
        });
      this.pendingWorkflowWatchSetups.add(setup);
    }

    if (tasks.length > 0) {
      this.workflowCronTasks.set(workflow.id, tasks);
    }
    if (guards.length > 0) {
      this.workflowDstGuards.set(workflow.id, guards);
    }
  }

  /**
   * Resolves once every watch root asked for so far (jobs and workflows) is
   * resolved and its watcher set up — review N1 made that asynchronous.
   */
  async watchersSettled(): Promise<void> {
    await this.scheduler.watchersSettled();
    while (this.pendingWorkflowWatchSetups.size > 0) {
      await Promise.all([...this.pendingWorkflowWatchSetups]);
    }
  }

  /**
   * The watcher of a workflow once its source folders are resolved: `realOf`
   * holds the watchable ones (review N1).
   */
  private armWorkflowWatcher(
    workflow: { id: string; steps: Array<{ type: string; config: Record<string, unknown> }> },
    fileTriggers: FileEventTrigger[],
    sourcePaths: string[],
    realOf: ReadonlyMap<string, string>,
  ): void {
    const watchers: FSWatcher[] = [];
    // WP10 10c: a watcher would hold an SMB session open for good, logged on
    // as this computer (no credentialed connection exists outside a run).
    // Review A2: and a local folder that leads onto a share through a link
    // (or that the path policy refuses) is not watched either.
    const watchPaths = sourcePaths.filter((p) => realOf.has(p));
    if (fileTriggers.length > 0 && watchPaths.length < sourcePaths.length) {
      const message =
        'File watcher triggers are not supported on a network share — its share folders ' +
        '(or folders that lead onto one, or cannot be checked) are not watched; use a schedule';
      getFileLogger().error(`Workflow "${workflow.id}": ${message}`, { workflowId: workflow.id });
      // Review C1/D1: visible in the history, the e-mail and the event log.
      const runId = this.recordWatchOnShare({ workflowId: workflow.id }, workflow.id, message);
      if (runId !== null) {
        this.emit('workflow:finished', {
          workflowId: workflow.id,
          runId,
          summary: failedWorkflowSummary(workflow.id, runId, 0),
          cancelled: false,
          status: RunStatus.Error,
        });
      }
    }
    if (fileTriggers.length > 0 && watchPaths.length > 0) {
      const events = new Set<WatchEvent>(fileTriggers.flatMap(watchEventsOf));
      const debounceMs = Math.min(...fileTriggers.map((t) => t.debounceMs ?? 30_000));
      // STABILITY-M6 (v0.2.3): explicit atomic for the workflow watcher too.
      //
      // WATCHER-B1: since S7, a `backup` step's 7z staging tree lives
      // INSIDE this same `source` step's directory, so without `ignored`
      // the Sicherung's own staging churn (marker `add`, hardlink `add`s,
      // a hardlink-bump `change`, the cleanup `unlink`s) fires this exact
      // trigger, and the 30 s debounce is re-armed by the run's own
      // output — the loop never terminates. `isStagingWatchPath` is
      // name-only by design; see its doc comment in `backup.ts`.
      // Review 2026-11-12 #33: the executor's temp files too; #23: links are
      // not walked or watched (the source step does not follow them).
      // A source folder that is ITSELF a link is watched under its real path
      // (`watchSourceRoots`): the source step follows it, the watcher must too.
      // #31: filled in once the folders are resolved (asynchronously).
      let ownWriteRoots: readonly string[] = [];
      const watcher = watchSourceRoots(
        watchPaths,
        {
          ignoreInitial: true,
          persistent: true,
          atomic: true,
          followSymlinks: false,
        },
        () => createWorkflowWatchIgnore(() => ownWriteRoots),
        realOf,
      );
      void ownWriteRootsInside(watchPaths, workflow.steps).then(
        (roots) => {
          ownWriteRoots = roots;
        },
        (err: unknown) => {
          logRouteWarn(this.app.log, 'Could not resolve the folders a workflow writes to', {
            workflowId: workflow.id,
            err,
          });
        },
      );
      const debouncedRun = (): void => {
        this.triggerWorkflowDebounced(workflow.id, debounceMs);
      };
      for (const event of events) watcher.on(event, debouncedRun);

      watcher.on('error', (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logRouteError(this.app.log, 'Workflow file watcher error', {
          workflowId: workflow.id,
          error: message,
        });
      });

      watchers.push(watcher);
    }

    if (watchers.length > 0) {
      this.workflowWatchers.set(workflow.id, watchers);
    }
  }

  /**
   * Arm (or re-arm) the debounced file-watcher trigger of a workflow: the run
   * starts `debounceMs` after the LAST call. Public for the watchers above and
   * for tests; returns the timer.
   *
   * SVC-7 (review 2026-10-03): the timer is tracked per workflow so it can be
   * cancelled, and `unref()`ed so a pending trigger never keeps the process
   * (or a test, or Electron's before-quit) alive on its own.
   */
  /**
   * A scheduled or file-watch Sicherung that could not even start has no run
   * row — the log is its only trace. A trigger that fires while the engine
   * stops is expected and not an error.
   */
  private logTriggerError(message: string, workflowId: string, err: unknown): void {
    if (err instanceof JobStateError && err.code === JobStateErrorCode.EngineStopped) {
      getFileLogger().info(`${message}: the engine is stopped`, { workflowId });
      return;
    }
    if (err instanceof JobStateError && err.code === JobStateErrorCode.Stopping) {
      getFileLogger().info(`${message}: the previous run is still stopping`, { workflowId });
      return;
    }
    logRouteError(this.app.log, message, { workflowId, err });
  }

  /**
   * Review C1/D1: a stored file-change trigger on a network share is never
   * armed. Written as ONE failed run (`WATCH_ON_NETWORK_SHARE`) per entry and
   * process, so the history, the e-mail and the event log show why the entry
   * never runs. Returns the run id, or null when already recorded (or the
   * row could not be written — logged).
   */
  private recordWatchOnShare(owner: RunOwner, id: string, message: string): string | null {
    if (this.stopped || this.watchOnShareReported.has(id)) return null;
    this.watchOnShareReported.add(id);
    try {
      const run = this.repos.runs.create(owner);
      this.repos.runs.markAsFinished(run.id, RunStatus.Error, message, WATCH_ON_NETWORK_SHARE_CODE);
      return run.id;
    } catch (err) {
      logRouteWarn(this.app.log, 'Could not record a watch trigger on a network share', {
        ...owner,
        err,
      });
      return null;
    }
  }

  /**
   * A planned run was given up: its timer fired so late that the slot no
   * longer counts (review 2026-11-12 #8). Logged AND persisted — one skipped
   * run per job or Sicherung for all slots reported within a second, so the
   * history says "missed" instead of showing nothing.
   */
  private noteMissedRun(id: string, owner: RunOwner, scheduledFor: Date): void {
    if (this.stopped) return;
    const pending = this.missedRuns.get(id);
    if (pending) {
      pending.count++;
      if (scheduledFor < pending.first) pending.first = scheduledFor;
      return;
    }
    const timer = setTimeout(() => {
      const entry = this.missedRuns.get(id);
      this.missedRuns.delete(id);
      if (!entry || this.stopped) return;
      getFileLogger().warn(
        `${entry.count} planned run(s) missed since ${entry.first.toISOString()}: the computer was asleep or the timer fired too late`,
        { ...entry.owner, count: entry.count },
      );
      try {
        this.repos.runs.createSkipped(
          entry.owner,
          entry.count === 1
            ? 'Geplanter Lauf verpasst: Der Computer war im Ruhezustand oder ausgelastet.'
            : `${entry.count} geplante Läufe verpasst: Der Computer war im Ruhezustand oder ausgelastet.`,
          RUN_REASON_CODES.missedSchedule,
        );
      } catch (err) {
        logRouteWarn(this.app.log, 'Could not record a missed planned run', {
          ...entry.owner,
          err,
        });
      }
      // Only asks the pages to refresh (as for "already running").
      this.emit('job:skipped', { jobId: id, reason: 'missed-schedule' });
    }, MISSED_RUN_REPORT_DELAY_MS);
    timer.unref();
    this.missedRuns.set(id, { owner, count: 1, first: scheduledFor, timer });
  }

  triggerWorkflowDebounced(workflowId: string, debounceMs: number): NodeJS.Timeout {
    this.clearWorkflowTriggers(workflowId);
    const timers = new Set<NodeJS.Timeout>();
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (this.workflowDebounceTimers.get(workflowId) === timers) {
        this.workflowDebounceTimers.delete(workflowId);
      }
      // #158: still enabled? Unscheduling clears this timer; this covers a
      // row switched off underneath (as `endJobRun` does for a job).
      try {
        if (this.repos.workflows.findById(workflowId)?.enabled === false) return;
      } catch (err) {
        this.logTriggerError('Workflow file-watcher trigger error', workflowId, err);
        return;
      }
      void this.runWorkflow(workflowId, 'watcher').catch((err: unknown) => {
        this.logTriggerError('Workflow file-watcher trigger error', workflowId, err);
      });
    }, debounceMs);
    timer.unref();
    timers.add(timer);
    this.workflowDebounceTimers.set(workflowId, timers);
    return timer;
  }

  /** Number of armed, not yet fired watcher triggers for a workflow. */
  pendingWorkflowTriggers(workflowId: string): number {
    return this.workflowDebounceTimers.get(workflowId)?.size ?? 0;
  }

  private clearWorkflowTriggers(workflowId: string): void {
    const timers = this.workflowDebounceTimers.get(workflowId);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    this.workflowDebounceTimers.delete(workflowId);
  }

  /**
   * Remove a workflow's triggers from the scheduler. `keepFollowUp` as for
   * a job (#158): an edit that leaves it enabled keeps the follow-up wish,
   * and a watcher trigger or follow-up that was armed is armed again.
   */
  removeWorkflowFromScheduler(
    workflowId: string,
    { keepFollowUp = false }: SchedulerRemoval = {},
  ): void {
    const armed = this.pendingWorkflowTriggers(workflowId) > 0;
    this.clearWorkflowTriggers(workflowId);
    if (keepFollowUp) {
      if (armed) this.triggerWorkflowDebounced(workflowId, FOLLOW_UP_DELAY_MS);
    } else {
      this.followUpWanted.delete(workflowId); // #9
    }
    const tasks = this.workflowCronTasks.get(workflowId);
    if (tasks) {
      for (const task of tasks) void task.destroy(); // #104
      this.workflowCronTasks.delete(workflowId);
    }
    for (const guard of this.workflowDstGuards.get(workflowId) ?? []) guard.stop();
    this.workflowDstGuards.delete(workflowId);
    this.workflowWatchGeneration.delete(workflowId); // N1: drop a pending setup
    const watchers = this.workflowWatchers.get(workflowId);
    if (watchers) {
      for (const w of watchers) void w.close();
      this.workflowWatchers.delete(workflowId);
    }
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  /**
   * Perf audit (2026-05) C1: build a throttle that coalesces the executor's
   * per-file progress events into the outward `job:progress` stream. Shared
   * by executeSync + executeSyncResume so the two paths can't drift.
   *
   * Review 2026-11-12 #7: nothing goes out once `signal` is aborted. A cancel
   * sends `job:finished` at once, while the copies in flight still finish and
   * report; their frame arrived after the terminal event and brought the run
   * back as "running" in the app. Pause does not abort, so its last frame
   * still lands before `job:paused`.
   */
  private createProgressThrottle(signal: AbortSignal): ProgressThrottle<SyncProgress> {
    return new ProgressThrottle<SyncProgress>(
      PROGRESS_THROTTLE_MS,
      (progress) => {
        if (signal.aborted) return;
        this.emit('job:progress', progress);
      },
      // R7: a large file's announce and its post-copy sample are never coalesced away.
      bigFileUrgency<SyncProgress>(),
    );
  }

  /**
   * Scan both roots and diff them exactly as a run does — drive probe, path
   * policy, nested-roots refusal, destination check, filters, integrity
   * hashing — and change nothing. Shared by `executeRun` and the read-only
   * preview (review 2026-11-12 #10), so the preview can never show a plan
   * the run would not execute. A scan failure throws.
   */
  private async planJob(
    job: Job,
    signal: AbortSignal,
    {
      preview = false,
      onDriveWait,
    }: { preview?: boolean; onDriveWait?: (volume: string) => void } = {},
  ): Promise<PlanOutcome> {
    // A job stored with a removed location type (FTP / SFTP, read as
    // `unsupported`): refused with its own code, so the history and the job
    // card say why — every run of it, a schedule tick included.
    const unsupported = [job.source, job.destination].find((l) => l.type === 'unsupported');
    if (unsupported?.type === 'unsupported') {
      return {
        kind: 'refused',
        message:
          `This job uses the location type "${unsupported.adapter}", which SyncVault no longer ` +
          'supports (FTP and SFTP were removed). Choose a local folder or a mapped network drive.',
        code: LOCATION_TYPE_UNSUPPORTED_CODE,
      };
    }
    const sourceRoot = job.source.type === 'local' ? job.source.path : '';
    const destRoot = job.destination.type === 'local' ? job.destination.path : '';
    if (!sourceRoot || !destRoot) {
      return { kind: 'refused', message: 'Only local-to-local sync is currently supported' };
    }

    // SEC-C2 / FILE-POLICY-H1: enforce the allowlist at run time, with the
    // safe-default fallback so an unset setting still means "restricted".
    const configuredRoots = resolveAllowedRootsForSync(
      this.repos.settings.get('file_path_allowed_roots'),
    );

    // Review 2026-11-12 #0: everything from here to the scan is synchronous
    // path policy (`realpathSync`), and this method runs on the caller's
    // thread up to its first await — inside `start()` for a system-start
    // job, inside the quit drain for a shutdown job. Ask the drives on the
    // thread pool first: a sleeping network drive is woken there, and one
    // that does not answer ends the run as an Error instead of freezing
    // the app. The probe decides nothing about what is allowed.
    // Raced against the signal: a cancel must not wait out the probe
    // timeout on a silent drive with the job still registered.
    // #87: the allowed folders are optional — one on a dead NAS that this
    // job does not use is given a short wait, not the full 30 s.
    // #185: a shutdown job's wait is capped, so the quit deadline is spent
    // on the sync. Read once: the drain clears the set when it ends.
    const shutdownRun = this.shutdownJobIds.delete(job.id);
    let drives = await probeUnlessAborted(this.rootProber, [sourceRoot, destRoot], signal, {
      optional: configuredRoots,
      ...(shutdownRun ? { timeoutMs: SHUTDOWN_ROOT_PROBE_TIMEOUT_MS } : {}),
    });
    if (drives === undefined || signal.aborted || this.stopped) {
      return { kind: 'aborted' };
    }
    // Review 2026-11-12 #55: a NAS waking from sleep can need longer than one
    // budget, and the probe itself is what woke it. A run waits once more —
    // the request still in flight is picked up, not started again. Never a
    // shutdown job (#185 caps its wait) and never the preview.
    const firstSilent = [sourceRoot, destRoot].find((root) => !drives?.isReachable(root));
    if (firstSilent !== undefined && !shutdownRun && !preview) {
      const volume = volumeRootOf(firstSilent);
      getFileLogger().info(
        `Drive ${volume} is not answering yet; job "${job.name}" waits once more`,
        {
          jobId: job.id,
        },
      );
      onDriveWait?.(volume);
      drives = await probeUnlessAborted(this.rootProber, [sourceRoot, destRoot], signal, {
        optional: configuredRoots,
      });
      if (drives === undefined || signal.aborted || this.stopped) {
        return { kind: 'aborted' };
      }
    }
    const reachable = drives;
    const silent = [sourceRoot, destRoot].find((root) => !reachable.isReachable(root));
    if (silent !== undefined) {
      return {
        kind: 'refused',
        message: new RootUnreachableError(volumeRootOf(silent)).message,
        code: ROOT_UNREACHABLE_CODE,
      };
    }
    // Narrowing only: an allowed folder on a silent drive is left out, so
    // the policy never has to canonicalise it.
    const allowedRoots = configuredRoots.filter((root) => reachable.isReachable(root));
    try {
      resolveSafePath(sourceRoot, { allowedRoots });
      resolveSafePath(destRoot, { allowedRoots });
    } catch (err) {
      return {
        kind: 'refused',
        message: err instanceof Error ? err.message : 'Path not allowed by FilePathPolicy',
        ...(err instanceof SyncVaultError ? { code: err.code } : {}),
      };
    }

    // ENG-1: source and destination must not be the same folder or nested.
    // The job routes refuse such a job at save time; this guards every job
    // saved before that check existed and every link created after saving.
    // With the destination containing the source, a mirror deleted the
    // source files as destination "orphans" — and reported Success.
    const overlap = findSyncRootOverlap(sourceRoot, destRoot);
    if (overlap !== undefined) {
      return {
        kind: 'refused',
        message: `${describeOverlap(overlap)} (${SYNC_ROOTS_OVERLAP_CODE})`,
        code: SYNC_ROOTS_OVERLAP_CODE,
      };
    }
    // Review A5: one share under two server names (mapped drives included).
    const alias = await uncAliasRefusal(
      { type: job.type, deleteOrphans: job.options.deleteOrphans },
      sourceRoot,
      destRoot,
      (uncRoot) => this.app.networkShareServerAddresses(uncRoot),
      this.app.networkDriveTarget,
    );
    if (alias !== undefined) return { kind: 'refused', ...alias };

    if (signal.aborted) {
      return { kind: 'aborted' };
    }

    // Review 2026-11-12 #19: a destination that is MISSING is the normal
    // state before the first run (empty tree, everything gets copied). One
    // that cannot be reached — a path below a file, a folder that answers
    // with an I/O error, a drive letter that is not there — used to be
    // read as "missing" too: the whole source was planned, every file
    // failed at its own mkdir, and the run ended as a Warning with one
    // error row per file. Refuse it here, once, as an Error.
    const destination = await classifyDestinationRoot(destRoot);
    if (signal.aborted || this.stopped) {
      return { kind: 'aborted' };
    }
    if (destination.state === 'unreachable') {
      return {
        kind: 'refused',
        message: `Destination is not reachable: ${destRoot} (${destination.reason})`,
        code: RUN_REASON_CODES.destinationUnreachable,
      };
    }

    const scanOptions = {
      includePatterns: job.filters.include,
      excludePatterns: job.filters.exclude,
      minSize: job.filters.minSize,
      maxSize: job.filters.maxSize,
      includeHidden: job.filters.includeHidden,
      // FIND-2 / review 2026-11-12 #134: with integrity verification on,
      // the content hash is authoritative in the diff (FUNC-H-01) — but it
      // is computed after the scans, and only for pairs present on both
      // sides with the same size (hashEqualSizePairs below). Hashing every
      // file during the scan read new and resized files twice.
      computeHash: false,
      // Review 2026-11-12 #47: Stop reaches the scan. Before, both trees
      // were walked to the end (and hashed) after the user had stopped the
      // run. An aborted scan rejects; the catch below leaves quietly.
      signal,
    };

    // Review 2026-11-12 #31: the two trees are independent reads, usually
    // on different devices (local disk → NAS) — scanned at the same time,
    // the scan phase costs max(source, destination) instead of the sum.
    // A failure on one side stops the other, and only complete trees ever
    // reach the diff. The error reported is the FIRST real failure — never
    // the abort it caused on the other side (which may surface as an
    // AbortError from a stream rather than the abort reason). A Stop
    // reaches both scans (#47).
    const scanAbort = new AbortController();
    const bothScans = { ...scanOptions, signal: AbortSignal.any([signal, scanAbort.signal]) };
    let firstFailure: Error | undefined;
    const stopSiblingOnError = <T>(scan: Promise<T>): Promise<T> =>
      scan.catch((err: unknown) => {
        if (!scanAbort.signal.aborted) {
          firstFailure = err instanceof Error ? err : new Error(String(err));
          scanAbort.abort(err);
        }
        throw err;
      });
    // A missing DESTINATION is the normal state before the first run: an
    // empty tree, everything gets copied. A missing SOURCE fails in its
    // scan — you cannot back up from nothing. Regression-guarded.
    const [sourceScan, destScan] = await Promise.allSettled([
      stopSiblingOnError(this.scanner.scan(sourceRoot, bothScans)),
      destination.state === 'present'
        ? stopSiblingOnError(this.scanner.scan(destRoot, bothScans))
        : Promise.resolve(new Map<string, never>()),
    ]);
    if (signal.aborted) {
      return { kind: 'aborted' };
    }
    if (sourceScan.status === 'rejected' || destScan.status === 'rejected') {
      // Every rejection passed `stopSiblingOnError`, so the first is known.
      throw firstFailure ?? new Error('The scan of a job folder failed');
    }
    const sourceTree = sourceScan.value;
    const destTree = destScan.value;
    if (destination.state === 'present') {
      // A cancel rejects here and the catch below leaves quietly (#47).
      // Without integrity checking only the pairs an hour apart are read:
      // after a DST change on FAT32 their content decides, never the hour
      // alone (review 2026-11-12 #104).
      // A PREVIEW reads only the DST-shifted pairs even for an integrity
      // job: there almost every file is an equal-size pair, and hashing them
      // all read both folders in full — every real preview ran into its time
      // limit. The preview says the run checks their content.
      await hashEqualSizePairs(sourceRoot, destRoot, sourceTree, destTree, {
        signal,
        ...(job.options.verifyIntegrity === true && !preview ? {} : { only: isDstShiftedPair }),
      });
      if (signal.aborted) {
        return { kind: 'aborted' };
      }
    }

    // CORE-1: the plan carries every scan error of either tree; paths the
    // scan could not see are never planned as deletions.
    const plan: DiffPlan = this.diffCalc.calculate(
      sourceTree,
      destTree,
      job.type,
      job.options.conflictStrategy,
      // FIND-1: honour the user's deleteOrphans toggle for one-way sync.
      job.options.deleteOrphans,
    );
    return { kind: 'planned', plan, sourceTree, destTree, sourceRoot, destRoot, allowedRoots };
  }

  /**
   * Review 2026-11-12 #10: the plan the next run of `jobId` would execute,
   * as a bounded list for the compare view. Writes no run row, no log, no
   * undo entry and touches no file. `signal` ends the scan when the client
   * goes away or the time limit is reached.
   */
  async previewJob(jobId: string, signal: AbortSignal): Promise<PreviewOutcome> {
    const job = this.repos.jobs.findById(jobId);
    if (!job) return { kind: 'not-found' };
    if (this.stopped) return { kind: 'aborted' };
    // `stop()` ends a preview too: it scans (and reads) both folders, and
    // must not run on past before-quit against a database being closed.
    const own = new AbortController();
    this.previewAborts.add(own);
    // WP10 10b: a preview scans both folders — a share needing credentials
    // is connected for it like for a run.
    let shareLease: ShareLease | undefined;
    try {
      const jobPaths = collectJobLocalPaths(job);
      if (this.app.networkShareConnector.needsConnect(jobPaths)) {
        try {
          shareLease = await this.app.networkShareConnector.acquireForPaths(jobPaths);
        } catch (err) {
          if (!(err instanceof NetworkShareConnectError)) throw err;
          return { kind: 'refused', message: err.message, code: err.code };
        }
      }
      const planned = await this.planJob(job, AbortSignal.any([signal, own.signal]), {
        preview: true,
      });
      if (planned.kind !== 'planned') return planned;
      if (this.stopped) return { kind: 'aborted' };
      const preview = buildComparePreview(planned.plan, planned.sourceTree, planned.destTree, {
        platform: process.platform,
        maxItems: COMPARE_PREVIEW_MAX_ITEMS,
      });
      return {
        kind: 'planned',
        preview:
          job.options.verifyIntegrity === true
            ? { ...preview, contentCheckedAtRun: true }
            : preview,
      };
    } catch (err) {
      if (own.signal.aborted) return { kind: 'aborted' };
      throw err;
    } finally {
      this.previewAborts.delete(own);
      await shareLease?.release();
    }
  }

  /**
   * One sync pass: scan, diff, execute, record. Used for a fresh run and for
   * a resumed one (`resumed`), which re-plans on the same run row and adds
   * its copies/deletes/bytes to what the paused pass already recorded.
   *
   * SVC-25 (review 2026-10-03): this replaced two ~300-line copies
   * (`executeSync` / `executeSyncResume`) that had already drifted — the
   * resume copy's abort path did not record the work done before the cancel.
   */
  private async executeRun(
    job: Job,
    run: Run,
    entry: RunningEntry,
    resumed: boolean,
  ): Promise<void> {
    const signal = entry.abortController.signal;
    const pauseController = entry.pauseController;
    // Review 2026-11-12 #97: frees the job id — but ONLY while the map still
    // holds THIS run. `stop()` clears the map while a run is on its way out;
    // after a `start()` the same job id can be registered again, and the old
    // run then removed the new run's entry by key: no dedup, no cancel, no
    // shutdown abort for a run that was still copying. Identity, not the key
    // (the workflow path has done the same since W2-4).
    //
    // `endedWell` decides about the one follow-up run a file change may have
    // asked for meanwhile (#9); a stale run decides nothing.
    const release = (endedWell = false): void => {
      if (this.runningJobs.get(job.id) !== entry) return;
      this.runningJobs.delete(job.id);
      this.endJobRun(job.id, endedWell);
    };
    const prev = resumed
      ? {
          copied: run.filesCopied,
          deleted: run.filesDeleted,
          bytes: run.bytesTotal,
        }
      : { copied: 0, deleted: 0, bytes: 0 };

    // STABILITY-H4 (v0.2.3): the per-file log buffer lives at function scope
    // so every exit path, the catch included, can flush it.
    //
    // SVC-15: every flush — including the ones triggered from inside the
    // executor's event handlers — goes through this guarded function. A
    // throwing listener throws INTO the executor's `emit`, which recorded the
    // file as failed (or broke the loop) although it had been copied. A DB
    // that cannot take the log rows is logged, never thrown.
    const fileLogBuffer: Array<{
      runId: string;
      level: LogLevel;
      message: string;
      filePath: string | null;
      timestamp: number;
      code?: string;
      params?: LogParams;
    }> = [];
    const flushFileLogBuffer = (): void => {
      if (fileLogBuffer.length === 0) return;
      const batch = fileLogBuffer.splice(0);
      try {
        this.repos.logs.createMany(batch);
      } catch (err) {
        if (this.stopped) return; // DB closed during shutdown
        this.app.log.warn({ err, runId: run.id }, 'Failed to persist per-file log batch');
        getFileLogger().warn(`Could not persist ${batch.length} per-file log row(s)`, {
          runId: run.id,
          err,
        });
      }
    };

    // ENG-6: one undo row per trashed file, written the moment the file is in
    // the trash (`undo-backup-moved`) — not batched. The batch of 100 (perf
    // audit H2) meant a crash, taskkill or power cut left up to 99 files in
    // the trash with no row: invisible on the Undo page, deleted unseen by
    // the 30-day sweep. Each row is committed durably (review 2026-11-12
    // #191, durableWrite: one WAL fsync), so a power cut cannot roll back the
    // row of a file that is already in the trash; next to the rename into the
    // trash that is a small cost.
    // A failed write must NOT abort the run — the backup file is on disk.
    const undoRows = new Map<string, { id: string; action: 'overwrite' | 'delete' }>();
    // Review 2026-11-12 #13: the age the user set on the Undo page, read once
    // per run (it was a hard-coded 30 days).
    const undoAgeMs = parseUndoRetention((key) => this.repos.settings.get(key)).ageMs;
    let undoRowsWritten = 0;
    const persistUndo = (event: {
      originalPath: string;
      backupPath: string;
      action: 'overwrite' | 'delete';
      size: number;
    }): void => {
      try {
        const row = this.repos.undo.create({
          runId: run.id,
          originalPath: event.originalPath,
          backupPath: event.backupPath,
          action: event.action,
          size: event.size,
          expiresAt: Date.now() + undoAgeMs,
        });
        undoRows.set(event.backupPath, { id: row.id, action: event.action });
        undoRowsWritten += 1;
      } catch (err) {
        if (this.stopped) {
          // #18: past the drain deadline the database may be closed. The
          // file IS in the trash — say where, so it can be found.
          getFileLogger().error('Could not record an undo row during shutdown', {
            runId: run.id,
            backupPath: event.backupPath,
            originalPath: event.originalPath,
            err,
          });
          return;
        }
        this.app.log.warn({ err, runId: run.id }, 'Failed to persist an undo_items row');
        getFileLogger().warn('Could not persist an undo row', {
          runId: run.id,
          backupPath: event.backupPath,
          err,
        });
      }
    };
    const dropUndo = (backupPath: string): void => {
      const row = undoRows.get(backupPath);
      if (!row) return;
      undoRows.delete(backupPath);
      try {
        this.repos.undo.delete(row.id);
      } catch (err) {
        if (this.stopped) return;
        // A stale row whose backup is gone: restore fails loudly. Logged.
        getFileLogger().warn('Could not remove a void undo row', { runId: run.id, err });
      }
    };

    // Perf audit (2026-05) C1: function-scoped so the catch block can flush
    // the final progress frame too.
    const progressThrottle = this.createProgressThrottle(signal);
    const flushAll = (): void => {
      flushFileLogBuffer();
      progressThrottle.flush();
    };

    // The run ends here without a terminal status of its own: cancelled
    // (cancelJob / stop already finalised the row) or the service stopped.
    const abandon = (): void => {
      release();
    };

    // A run that cannot start at all (bad roots, policy). Error, logged.
    // #58: `code` beside the English message, so the history and the job
    // card can say the reason in the user's language.
    const failEarly = (message: string, code?: string): void => {
      this.repos.runs.markAsFinished(run.id, RunStatus.Error, message, code);
      // Logged AND persisted: the run's own log says why it never started.
      getFileLogger().error(`Job "${job.name}" could not start: ${message}`, {
        jobId: job.id,
        runId: run.id,
      });
      try {
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Error,
          message,
          filePath: null,
          timestamp: Date.now(),
          ...(code === undefined ? {} : { code }),
        });
      } catch (err) {
        this.app.log.warn({ err, runId: run.id }, 'Failed to persist the run start failure');
      }
      release();
      this.emit('job:error', { jobId: job.id, runId: run.id, error: message });
    };

    // WP10 10b: the registered shares this run's folders lie on, connected
    // before the first file is touched and let go in `finally` — on success,
    // error, pause, cancel and shutdown alike (a resume connects again).
    let shareLease: ShareLease | undefined;
    try {
      if (signal.aborted || this.stopped) {
        abandon();
        return;
      }

      if (!resumed) {
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Info,
          message: `Starting sync for job "${job.name}"`,
          filePath: null,
          timestamp: Date.now(),
          code: JOB_LOG_LINE_CODES.started,
          params: { job: job.name },
        });
      }

      const jobPaths = collectJobLocalPaths(job);
      if (this.app.networkShareConnector.needsConnect(jobPaths)) {
        try {
          shareLease = await this.app.networkShareConnector.acquireForPaths(jobPaths);
        } catch (err) {
          if (!(err instanceof NetworkShareConnectError)) throw err;
          failEarly(err.message, err.code);
          return;
        }
        if (signal.aborted || this.stopped) {
          abandon();
          return;
        }
        // 10d: leftovers of an interrupted run on the share, now reachable.
        await this.sweepQueuedTempAfterConnect(job.id);
        if (signal.aborted || this.stopped) {
          abandon();
          return;
        }
      }

      let planning: PlanOutcome | undefined = await this.planJob(job, signal, {
        // #55: the second wait for a sleeping drive is in the run's own log.
        onDriveWait: (volume) => {
          try {
            this.repos.logs.create({
              runId: run.id,
              level: LogLevel.Info,
              message: `Drive ${volume} is not answering yet; the job waits once more`,
              filePath: null,
              timestamp: Date.now(),
              code: JOB_LOG_LINE_CODES.driveWait,
              params: { volume },
            });
          } catch (err) {
            this.app.log.warn({ err, runId: run.id }, 'Failed to persist the drive wait note');
          }
        },
      });
      if (planning.kind === 'aborted') {
        abandon();
        return;
      }
      if (planning.kind === 'refused') {
        failEarly(planning.message, planning.code);
        return;
      }
      const { plan, sourceRoot, destRoot, allowedRoots } = planning;
      // Review 2026-11-12 #101: after the copy only the source's skipped
      // links are read. The trees themselves (a million entries for a large
      // job) are let go here instead of living until the run ends.
      const skippedLinks = planning.sourceTree.skippedLinks;
      planning = undefined;
      const plannedFiles =
        plan.toCopy.length + plan.toDelete.length + plan.toSkip.length + plan.conflicts.length;
      this.repos.runs.updateStats(run.id, { filesScanned: plannedFiles });
      if (signal.aborted) {
        abandon();
        return;
      }

      const executor = new SyncExecutor({
        dryRun: false,
        // STABILITY-H3: undo backups before overwrites/deletes (skipped when
        // no undoDir is configured).
        undoDir: this.undoDir,
        // REL-01: re-validate every per-file write target.
        allowedRoots,
        // REL-03: post-write size readback turns a silent bad write loud.
        verifyAfterWrite: true,
        // PERF-01: overlap per-file syscall latency.
        concurrency: SYNC_FILE_CONCURRENCY,
        // Transfer speed: the live run average divides by the run row's wall
        // time (scan and plan included; the original start on a resume), the
        // same as the stored one.
        runStartedAt: run.startedAt,
      });

      executor.on('progress', (progress: SyncProgress) => {
        progressThrottle.push(progress);
      });
      // STABILITY-H3 / ENGINE-B2: persist undo backups so the Undo page can
      // list and restore them. 30-day retention (konzept.md §2.5). ENG-6: the
      // row is written when the file reaches the trash, voided when a failed
      // overwrite moves it back, and re-typed when a failed rollback leaves
      // the trash copy as the only one (restorable as a delete, which refuses
      // to clobber anything the user puts at the original path meanwhile).
      type UndoEvent = {
        originalPath: string;
        backupPath: string;
        action: 'overwrite' | 'delete';
        size: number;
      };
      executor.on('temp-left-behind', this.tempLeftBehindHandler(job.id));
      executor.on('undo-backup-moved', (event: UndoEvent) => persistUndo(event));
      executor.on('undo-backup-restored', (event: { backupPath: string }) =>
        dropUndo(event.backupPath),
      );
      executor.on('undo-backup-created', (event: UndoEvent) => {
        const row = undoRows.get(event.backupPath);
        if (row?.action === event.action) {
          undoRows.delete(event.backupPath); // committed; nothing left to track
          return;
        }
        if (row) dropUndo(event.backupPath);
        persistUndo(event);
        undoRows.delete(event.backupPath);
      });
      executor.on('file-copied', (event: { source: string; dest: string; size: number }) => {
        fileLogBuffer.push({
          runId: run.id,
          level: LogLevel.Info,
          message: `${event.source} → ${event.dest}`,
          filePath: event.source,
          timestamp: Date.now(),
        });
        if (fileLogBuffer.length >= 100) flushFileLogBuffer();
      });
      executor.on('file-deleted', (event: { path: string }) => {
        fileLogBuffer.push({
          runId: run.id,
          level: LogLevel.Info,
          // FU3 (audit v0.4.2): language-neutral at the service layer.
          message: `${event.path} (deleted)`,
          filePath: event.path,
          timestamp: Date.now(),
        });
        if (fileLogBuffer.length >= 100) flushFileLogBuffer();
      });

      const result = await executor.execute(
        plan,
        sourceRoot,
        destRoot,
        run.id,
        pauseController,
        signal, // STABILITY-H1: the executor honours AbortSignal
      );

      // STABILITY-H4: flush before ANY early return, the abort one included.
      // C1: the final progress frame goes out before job:finished.
      flushAll();

      // Copies, deletes and bytes accumulate across a pause; scanned and
      // skipped describe the (re-)planned pass, which saw the whole tree.
      //
      // Review 2026-11-12 #108: that re-plan finds every file an earlier
      // pass of THIS run copied identical on both sides. They are not skips:
      // the history showed "1000 copied, 600 skipped" for 1000 files. They
      // are taken out again (`prev.copied` is cumulative over several
      // pauses). Never below zero — a file that changed again during the
      // pause is re-copied and was not in the skip list. Deleted files do
      // not come back in the re-plan and need no correction.
      const totals = {
        filesScanned: result.filesScanned,
        filesCopied: prev.copied + result.filesCopied,
        filesDeleted: prev.deleted + result.filesDeleted,
        filesSkipped: Math.max(0, result.filesSkipped - prev.copied),
        bytesTotal: prev.bytes + result.bytesTotal,
        throughputBytes: prev.bytes + result.bytesTotal,
      };
      // REL-05: record the work actually done, also when cancelled — the disk
      // and the recorded counts must agree. The Cancelled status itself was
      // set by cancelJob/stop; markAsFinished is idempotent (REL-04).
      this.repos.runs.updateStats(run.id, totals);
      if (signal.aborted) {
        abandon();
        return;
      }

      // Log rows describing what this pass could not do. Built once, used by
      // the paused AND the finished branch: ENG-10 — the pause branch used to
      // return without logging any of it, so the errors of the pass before a
      // pause existed nowhere but in the WebSocket payload.
      const conflicts = result.conflicts ?? [];
      // #172: the copies are right, but each of these files looks modified
      // to the next run and is copied again.
      const mtimeLost = result.timestampsNotKept;
      const mtimeLostText = mtimeLost
        ? `${mtimeLost.count} file(s) were copied, but the destination did not keep their modification time (${mtimeLost.code}, first: ${mtimeLost.firstPath}) — they will be compared and copied again on the next run`
        : undefined;
      const passDetail = (now: number): Array<(typeof fileLogBuffer)[number]> => [
        ...result.errors.slice(0, MAX_FILE_ERROR_LOG_ROWS).map((e) => {
          // #40: the cause as a code the UI explains in the user's language.
          const code = fileErrorCode(e.code);
          return {
            runId: run.id,
            level: LogLevel.Error,
            message: e.error,
            filePath: e.path,
            timestamp: now,
            ...(code === undefined ? {} : { code }),
          };
        }),
        ...(result.errors.length > MAX_FILE_ERROR_LOG_ROWS
          ? [
              {
                runId: run.id,
                level: LogLevel.Error,
                message: `… and ${result.errors.length - MAX_FILE_ERROR_LOG_ROWS} more file error(s), not listed one by one (first: ${result.errors[0]?.error ?? 'unknown'})`,
                filePath: null,
                timestamp: now,
                code: JOB_LOG_LINE_CODES.moreFileErrors,
                params: { count: result.errors.length - MAX_FILE_ERROR_LOG_ROWS },
              },
            ]
          : []),
        ...plan.scanErrors.map((e) => ({
          runId: run.id,
          level: LogLevel.Warn,
          message: `Could not scan (${e.kind}): ${e.path} — ${e.message}`,
          filePath: e.path,
          timestamp: now,
          code: RUN_REASON_CODES.scanErrors,
        })),
        ...conflicts.map((rel) => ({
          runId: run.id,
          level: LogLevel.Warn,
          message: `Conflict — changed on both sides, left untouched: ${rel}`,
          filePath: rel,
          timestamp: now,
          code: RUN_REASON_CODES.conflicts,
        })),
        // ENG-3: links are deliberately not followed; say which ones.
        ...skippedLinks.map((rel) => ({
          runId: run.id,
          level: LogLevel.Info,
          message: `Link / junction in the source not followed: ${rel}`,
          filePath: rel,
          timestamp: now,
          code: JOB_LOG_LINE_CODES.linkSkipped,
        })),
        ...(plan.withheldDeletes > 0
          ? [
              {
                runId: run.id,
                level: LogLevel.Warn,
                message: `Source folder is empty — ${plan.withheldDeletes} deletion(s) on the destination were withheld. If the source really is meant to be empty, delete the destination files yourself.`,
                filePath: null,
                timestamp: now,
                code: RUN_REASON_CODES.withheldDeletes,
              },
            ]
          : []),
        ...(mtimeLostText
          ? [
              {
                runId: run.id,
                level: LogLevel.Warn,
                message: mtimeLostText,
                filePath: null,
                timestamp: now,
                code: RUN_REASON_CODES.timestampsNotKept,
              },
            ]
          : []),
      ];

      if (result.paused && result.remainingPlan) {
        // Not spread: the list has no upper bound (one row per scan error).
        for (const row of passDetail(Date.now())) fileLogBuffer.push(row);
        flushFileLogBuffer();
        // REL-07: snapshot the resolved roots alongside the plan.
        this.repos.runs.markAsPaused(
          run.id,
          serializePausedState(result.remainingPlan, sourceRoot, destRoot),
        );
        const remaining = result.remainingPlan.toCopy.length + result.remainingPlan.toDelete.length;
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Info,
          message: `Job paused: ${totals.filesCopied} copied so far, ${remaining} remaining`,
          filePath: null,
          timestamp: Date.now(),
          code: JOB_LOG_LINE_CODES.paused,
          params: { copied: totals.filesCopied, remaining },
        });
        getFileLogger().info(
          `Job "${job.name}" paused — ${totals.filesCopied} copied, ${remaining} remaining`,
          { jobId: job.id, runId: run.id },
        );
        release();
        this.emit('job:paused', { jobId: job.id, runId: run.id });
        return;
      }

      // Anything the run could not do is a Warning, never a quiet Success:
      // per-file errors, paths the scan could not read (CORE-1), conflicts
      // left for the user under the manual strategy (TST-9), and deletions
      // withheld because the source was empty (ENG-4).
      const problems: string[] = [];
      if (result.errors.length > 0) problems.push(`${result.errors.length} file(s) had errors`);
      if (plan.scanErrors.length > 0) {
        problems.push(`${plan.scanErrors.length} path(s) could not be scanned`);
      }
      if (conflicts.length > 0) {
        problems.push(`${conflicts.length} conflict(s) need a manual decision`);
      }
      if (plan.withheldDeletes > 0) {
        problems.push(
          `Source folder is empty — ${plan.withheldDeletes} deletion(s) on the destination were withheld`,
        );
      }
      if (mtimeLostText) {
        problems.push(mtimeLostText);
        getFileLogger().warn(`Job "${job.name}": ${mtimeLostText}`, {
          jobId: job.id,
          runId: run.id,
        });
      }
      // Review 2026-11-12 #19: a run that had work to do and did none of it
      // is not "finished with warnings". A destination that became read-only,
      // full, or dropped out right after the checks above fails every single
      // action — that is a failed backup, and it gets the failure mail.
      const planned = plan.toCopy.length + plan.toDelete.length;
      const nothingDone =
        planned > 0 &&
        result.errors.length >= planned &&
        totals.filesCopied === 0 &&
        totals.filesDeleted === 0;
      const finalStatus = nothingDone
        ? RunStatus.Error
        : problems.length > 0
          ? RunStatus.Warning
          : RunStatus.Success;
      const finalMessage = nothingDone
        ? `No file could be processed: ${problems.join('; ')}`
        : problems.length > 0
          ? problems.join('; ')
          : undefined;
      // #58: one code for the reason, the most severe problem first — the
      // English message above still lists all of them.
      const finalCode = nothingDone
        ? RUN_REASON_CODES.nothingDone
        : plan.withheldDeletes > 0
          ? RUN_REASON_CODES.withheldDeletes
          : result.errors.length > 0
            ? RUN_REASON_CODES.fileErrors
            : plan.scanErrors.length > 0
              ? RUN_REASON_CODES.scanErrors
              : conflicts.length > 0
                ? RUN_REASON_CODES.conflicts
                : mtimeLost
                  ? RUN_REASON_CODES.timestampsNotKept
                  : undefined;
      this.repos.runs.markAsFinished(run.id, finalStatus, finalMessage, finalCode);

      const now = Date.now();
      for (const row of passDetail(now)) fileLogBuffer.push(row);
      fileLogBuffer.push({
        runId: run.id,
        level: LogLevel.Info,
        message: `Sync ${nothingDone ? 'failed' : 'completed'}${resumed ? ' (resumed)' : ''}: ${totals.filesCopied} copied, ${totals.filesDeleted} deleted, ${totals.filesSkipped} skipped`,
        filePath: null,
        timestamp: now,
        code: JOB_LOG_LINE_CODES.finished,
        params: {
          status: nothingDone ? 'failed' : 'completed',
          resumed,
          copied: totals.filesCopied,
          deleted: totals.filesDeleted,
          skipped: totals.filesSkipped,
        },
      });
      flushFileLogBuffer();

      getFileLogger().info(
        `Job "${job.name}" ${resumed ? 'resumed and ' : ''}finished: ${finalStatus} — ${totals.filesCopied} copied, ${totals.filesDeleted} deleted, ${totals.filesSkipped} skipped${problems.length > 0 ? ` (${problems.join('; ')})` : ''}`,
        { jobId: job.id, runId: run.id, status: finalStatus },
      );

      release(!nothingDone);

      // #13: hold the undo-trash to the user's size limit after every run
      // that added to it — not only at the next timer tick. Never awaited
      // into the run: the sweep logs its own failures.
      if (undoRowsWritten > 0) void this.sweepExpiredUndo();

      // CODE-H4: WS consumers see the cumulative statistics of the run, not
      // only the resumed portion. #23: errors and conflicts are only counted —
      // the logs table holds the full history; the WS payload is display-only.
      const cumulative: JobFinishedResult = {
        runId: result.runId,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        ...totals,
        errorCount: result.errors.length,
        conflictCount: conflicts.length,
      };
      if (nothingDone) {
        this.emit('job:error', {
          jobId: job.id,
          runId: run.id,
          error: finalMessage ?? 'No file could be processed',
        });
        return;
      }
      this.emit('job:finished', {
        jobId: job.id,
        runId: run.id,
        status: finalStatus,
        result: cumulative,
      });
    } catch (err: unknown) {
      // After stop() the DB may already be closed: drop pending progress,
      // kill the throttle timer, and leave quietly.
      if (this.stopped) {
        progressThrottle.dispose();
        abandon();
        return;
      }

      flushAll();

      // A cancelled run keeps the Cancelled status cancelJob set.
      if (signal.aborted) {
        abandon();
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      getFileLogger().error(`Job "${job.name}" ${resumed ? 'resume ' : ''}failed: ${message}`, {
        jobId: job.id,
        runId: run.id,
      });

      // #58: a SyncVaultError's code goes with it, as on a Sicherung.
      const code = err instanceof SyncVaultError ? err.code : undefined;
      try {
        this.repos.runs.markAsFinished(run.id, RunStatus.Error, message, code);
        this.repos.logs.create({
          runId: run.id,
          level: LogLevel.Error,
          message: `${resumed ? 'Resume' : 'Sync'} failed: ${message}`,
          filePath: null,
          timestamp: Date.now(),
          ...(code === undefined ? {} : { code }),
        });
      } catch {
        // DB may be closed; the file log above already has the failure.
      }

      release();
      this.emit('job:error', { jobId: job.id, runId: run.id, error: message });
    } finally {
      await shareLease?.release();
    }
  }

  // ---------------------------------------------------------------------------
  // Job deletion (SVC-10)
  // ---------------------------------------------------------------------------

  /**
   * Delete a job safely.
   *
   * SVC-10 (review 2026-10-03): the route used to delete the row while a run
   * of it was still executing. The cascade removed the run's rows, the
   * executor kept copying, and every later log/undo flush failed on the
   * foreign key; the run's undo-trash files were orphaned on disk with no row
   * left to find them. Now: cancel, wait for the executor to let go (bounded),
   * remove the undo-trash files of every run of the job, then delete.
   *
   * Returns `'still-running'` when the run did not stop within the deadline —
   * nothing is deleted then, the triggers are restored, and the caller should
   * ask the user to retry.
   */
  async deleteJob(
    jobId: string,
    deadlineMs = 10_000,
    { keepUndo = false }: { keepUndo?: boolean } = {},
  ): Promise<'deleted' | 'still-running'> {
    this.removeJobFromScheduler(jobId);
    if (this.runningJobs.has(jobId)) {
      try {
        this.cancelJob(jobId);
      } catch {
        // Finished between the check and the cancel — fine.
      }
      const startedAt = Date.now();
      while (this.runningJobs.has(jobId)) {
        if (Date.now() - startedAt > deadlineMs) {
          // Nothing is deleted, so nothing may stay unscheduled either
          // (review 2026-11-12 #35): the job is still there, enabled, with
          // its schedule on the card — it must keep firing.
          const job = this.repos.jobs.findById(jobId);
          if (job) this.addJobToScheduler(job);
          return 'still-running';
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    await this.deleteOwnerKeepingUndo(
      this.allRunsOf((opts) => this.repos.runs.findByJobId(jobId, opts)),
      keepUndo,
      () => {
        this.repos.jobs.delete(jobId);
        return true;
      },
      jobId,
    );
    this.emit('owners:changed', { ownerId: jobId, kind: 'job', change: 'deleted' });
    return 'deleted';
  }

  /** #165: an edit of a job or Sicherung, announced to the clients. */
  notifyOwnerUpdated(ownerId: string, kind: 'job' | 'workflow', enabled: boolean): void {
    this.emit('owners:changed', { ownerId, kind, change: 'updated', enabled });
  }

  /**
   * Delete a workflow and its run history (0.10.4 A5).
   *
   * The mirror of {@link deleteJob} (SVC-10). A running Sicherung is
   * cancelled first and its executor is given time to let go: deleting the
   * rows under a live run left it writing an archive for a workflow that no
   * longer existed. Then the workflow, its `runs` rows and (by cascade) their
   * `logs` go in ONE transaction (`WorkflowRepository.delete`). The backup
   * ledger stays: it describes archives that are still in the destination.
   *
   * `'still-running'` means the run did not stop within the deadline.
   * Nothing is deleted, the triggers are restored, the caller asks for a retry.
   */
  async deleteWorkflow(
    workflowId: string,
    deadlineMs = 10_000,
    { keepUndo = false }: { keepUndo?: boolean } = {},
  ): Promise<'deleted' | 'not-found' | 'still-running'> {
    this.removeWorkflowFromScheduler(workflowId);
    if (this.runningJobs.has(workflowId)) {
      try {
        this.cancelJob(workflowId);
      } catch {
        // Finished between the check and the cancel — fine.
      }
      const startedAt = Date.now();
      while (this.runningJobs.has(workflowId)) {
        if (Date.now() - startedAt > deadlineMs) {
          // Nothing is deleted, so nothing may stay unscheduled either.
          const workflow = this.repos.workflows.findById(workflowId);
          if (workflow) this.addWorkflowToScheduler(workflow);
          return 'still-running';
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (!this.repos.workflows.findById(workflowId)) return 'not-found';
    const runs = this.allRunsOf((opts) => this.repos.runs.findByWorkflowId(workflowId, opts));
    const undo = await this.deleteOwnerKeepingUndo(
      runs,
      keepUndo,
      () => this.repos.workflows.delete(workflowId),
      workflowId,
    );
    if (!undo) return 'not-found';
    this.emit('owners:changed', { ownerId: workflowId, kind: 'workflow', change: 'deleted' });
    return 'deleted';
  }

  /**
   * #46 follow-up: delete a job's or workflow's rows (`remove`, which takes
   * the runs and, by cascade, their undo rows) and then their undo-trash
   * files — never the files first: a delete that fails would leave rows
   * pointing at removed backups. With `keepUndo` (a builder save that
   * changes the entity's kind, APP-10) the undo rows are detached from their
   * runs first and the files stay: the previous versions remain restorable
   * on the Undo page. Resolves with what `remove` answered.
   */
  private async deleteOwnerKeepingUndo(
    runs: readonly Run[],
    keepUndo: boolean,
    remove: () => boolean,
    ownerId: string,
  ): Promise<boolean> {
    const runIds = runs.map((run) => run.id);
    if (keepUndo) {
      this.repos.undo.detachFromRuns(runIds);
      return remove();
    }
    // Read before the cascade removes the rows that name the files.
    const items = new Map(runIds.map((id) => [id, this.repos.undo.findByRunId(id)]));
    if (!remove()) return false;
    await this.removeUndoFilesOfRuns(runs, ownerId, items);
    return true;
  }

  /**
   * Review 2026-11-12 #46: the undo rows of a workflow run. A row is written
   * the moment a replaced file is in the trash (`undo-backup-moved`, ENG-6,
   * durably), and removed when a failed replace put the file back
   * (`undo-backup-restored`). A failed write never fails the run: the file
   * is in the trash, and the file log says where.
   */
  private recordWorkflowUndoRows(
    executor: WorkflowExecutor,
    workflowId: string,
    runId: string,
  ): { written: () => number } {
    const rows = new Map<string, string>();
    let written = 0;
    const undoAgeMs = parseUndoRetention((key) => this.repos.settings.get(key)).ageMs;
    executor.on(
      'undo-backup-moved',
      (event: {
        originalPath: string;
        backupPath: string;
        action: 'overwrite' | 'delete';
        size: number;
      }) => {
        try {
          const row = this.repos.undo.create({
            runId,
            originalPath: event.originalPath,
            backupPath: event.backupPath,
            action: event.action,
            size: event.size,
            expiresAt: Date.now() + undoAgeMs,
          });
          rows.set(event.backupPath, row.id);
          written++;
        } catch (err) {
          getFileLogger().warn('Could not persist an undo row of a workflow run', {
            workflowId,
            runId,
            backupPath: event.backupPath,
            originalPath: event.originalPath,
            err,
          });
        }
      },
    );
    executor.on('undo-backup-restored', (event: { backupPath: string }) => {
      const id = rows.get(event.backupPath);
      if (id === undefined) return;
      rows.delete(event.backupPath);
      try {
        this.repos.undo.delete(id);
      } catch (err) {
        if (this.stopped) return;
        getFileLogger().warn('Could not remove a void undo row', { workflowId, runId, err });
      }
    });
    return { written: () => written };
  }

  /** Every run a paged finder returns (`findBy…` pages, default 100). */
  private allRunsOf(page: (opts: { limit: number; offset: number }) => Run[]): Run[] {
    const runs: Run[] = [];
    for (let offset = 0; ; offset += 200) {
      const rows = page({ limit: 200, offset });
      runs.push(...rows);
      if (rows.length < 200) break;
    }
    return runs;
  }

  /**
   * Unlink the undo backups of `runs` (only files inside the configured
   * undo-trash) and prune their per-run directories. `jobId` is the owner
   * (a job or a workflow), for the log only.
   */
  private async removeUndoFilesOfRuns(
    runs: readonly Run[],
    jobId: string,
    /** The rows, read before the cascade deleted them. */
    items: ReadonlyMap<string, readonly UndoItem[]>,
  ): Promise<void> {
    if (!this.undoDir) return;
    const root = resolvePath(this.undoDir);
    for (const run of runs) {
      for (const item of items.get(run.id) ?? []) {
        // #151: the same containment as restore and the retention sweep.
        const located = await locateUndoBackup(this.undoDir, item.backupPath);
        if (located.kind !== 'ok') continue;
        try {
          await rm(located.path, { force: true });
        } catch (err) {
          getFileLogger().warn('Job delete: could not remove an undo backup', { jobId, err });
        }
      }
      // #151: a run id from a restored DB ('..', a path) must not turn the
      // recursive delete onto the trash itself or anything outside it. The
      // engine names run folders by UUID; a link there is never followed.
      const runDir = join(root, run.id);
      if (!RUN_ID_PATTERN.test(run.id) || !isStrictlyInside(runDir, root)) {
        getFileLogger().warn('Job delete: skipped an undo-trash folder with an unexpected name', {
          jobId,
        });
        continue;
      }
      const linked = await lstat(runDir).then(
        (st) => st.isSymbolicLink(),
        () => false,
      );
      if (linked) {
        getFileLogger().warn('Job delete: skipped an undo-trash run folder that is a link', {
          jobId,
        });
        continue;
      }
      await rm(runDir, { recursive: true, force: true }).catch((err: unknown) => {
        getFileLogger().warn('Job delete: could not remove an undo-trash run folder', {
          jobId,
          err,
        });
      });
    }
  }
}
