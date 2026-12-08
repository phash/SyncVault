// ---------------------------------------------------------------------------
// SyncVault — Data Model Types & Enums
// ---------------------------------------------------------------------------

// ── Enums ──────────────────────────────────────────────────────────────────

export enum JobType {
  Backup = 'backup',
  SyncOne = 'sync-one',
  SyncTwo = 'sync-two',
}

export enum TriggerType {
  Schedule = 'schedule',
  FileWatcher = 'file-watcher',
  FileAdded = 'file-added',
  FileDeleted = 'file-deleted',
  SystemStart = 'system-start',
  /**
   * v0.2.3: fire the job once before the app/service shuts down. Handled
   * by the Electron main process `before-quit` handler (NOT by the
   * JobScheduler) — the scheduler only handles triggers that fire during
   * normal operation, while SystemShutdown is bounded by a deadline and
   * runs as part of the graceful exit flow.
   */
  SystemShutdown = 'system-shutdown',
  Manual = 'manual',
}

export enum RunStatus {
  Running = 'running',
  Success = 'success',
  Warning = 'warning',
  Error = 'error',
  Cancelled = 'cancelled',
  Skipped = 'skipped',
  Paused = 'paused',
}

export enum LogLevel {
  Debug = 'debug',
  Info = 'info',
  Warn = 'warn',
  Error = 'error',
}

export enum ConflictStrategy {
  NewerWins = 'newer-wins',
  SourceWins = 'source-wins',
  Manual = 'manual',
}

// ── Location (discriminated union on `type`) ───────────────────────────────

export interface LocalLocation {
  type: 'local';
  path: string;
}

/**
 * A source or destination of a removed location type. The FTP and SFTP
 * adapters went on 2026-10-03, their schemas with the field feedback of
 * 2026-12; a job saved before can still hold one. `JobRepository` reads every
 * stored location that is not `local` as this shape: the stored type and
 * nothing else — host, user, password and key stay in the database row,
 * which is never rewritten. The job API refuses such a location
 * (`adapter-not-wired`), and a run of the job ends as an error with
 * `LOCATION_TYPE_UNSUPPORTED_CODE`.
 */
export interface UnsupportedLocation {
  type: 'unsupported';
  /** The stored `type` (`'ftp'`, `'sftp'`), `'unknown'` when there was none. */
  adapter: string;
}

/** Code of a run refused because a job location is an `UnsupportedLocation`. */
export const LOCATION_TYPE_UNSUPPORTED_CODE = 'LOCATION_TYPE_UNSUPPORTED';

export type Location = LocalLocation | UnsupportedLocation;

// ── Trigger (discriminated union on `type`) ────────────────────────────────

export interface ManualTrigger {
  type: TriggerType.Manual;
}

export interface ScheduleTrigger {
  type: TriggerType.Schedule;
  cron: string;
}

export interface FileWatcherTrigger {
  type: TriggerType.FileWatcher;
  debounceMs?: number;
}

export interface FileAddedTrigger {
  type: TriggerType.FileAdded;
  debounceMs?: number;
}

export interface FileDeletedTrigger {
  type: TriggerType.FileDeleted;
  debounceMs?: number;
}

export interface SystemStartTrigger {
  type: TriggerType.SystemStart;
}

/**
 * v0.2.3: run this job once before the app/service shuts down.
 * The handler is bounded by a hard deadline (default 15 s, matches the
 * Windows OS shutdown grace period) — if the job takes longer, the
 * executor's AbortSignal path (STABILITY-H1) cancels it at the next
 * file boundary so Electron can actually exit.
 */
export interface SystemShutdownTrigger {
  type: TriggerType.SystemShutdown;
}

export type Trigger =
  | ManualTrigger
  | ScheduleTrigger
  | FileWatcherTrigger
  | FileAddedTrigger
  | FileDeletedTrigger
  | SystemStartTrigger
  | SystemShutdownTrigger;

// ── File Filter ────────────────────────────────────────────────────────────

export interface FileFilter {
  include?: string[];
  exclude?: string[];
  minSize?: number;
  maxSize?: number;
  includeHidden?: boolean;
}

// ── Job Options ────────────────────────────────────────────────────────────

export interface JobOptions {
  conflictStrategy: ConflictStrategy;
  deleteOrphans: boolean;
  /**
   * FIND-2: when true, the scanner hashes every file so the diff uses content
   * hashes as authoritative (FUNC-H-01) instead of the size+mtime heuristic.
   * Catches same-size/same-mtime in-place edits and is recommended on
   * coarse-mtime filesystems (FAT32). Optional for back-compat with stored
   * job rows written before this field existed; defaults to `false`.
   */
  verifyIntegrity?: boolean;
}

// ── Job ────────────────────────────────────────────────────────────────────

export interface Job {
  id: string;
  name: string;
  description: string;
  type: JobType;
  source: Location;
  destination: Location;
  triggers: Trigger[];
  filters: FileFilter;
  options: JobOptions;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

// ── Run ────────────────────────────────────────────────────────────────────

/** Who a run belongs to (0.10.4 §A.2). */
export type RunKind = 'job' | 'workflow';

/** The owner a run is created for — exactly one of the two. */
export type RunOwner = { jobId: string } | { workflowId: string };

export interface Run {
  id: string;
  /**
   * The OWNER's id: a job's, or — when `kind === 'workflow'` — a workflow's
   * (a Sicherung). One field for both on purpose: the renderer matches
   * `run.jobId` against jobs AND workflows (Dashboard, Verlauf, Job-Karte).
   */
  jobId: string;
  kind: RunKind;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  filesScanned: number;
  filesCopied: number;
  filesDeleted: number;
  filesSkipped: number;
  bytesTotal: number;
  errorMessage: string | null;
  remainingPlan: string | null;
  /**
   * Bytes behind the run average speed (display only); null for a run
   * recorded before V12 or one that never reported it.
   */
  throughputBytes: number | null;
  /**
   * Review 2026-11-12 #53: the stable code of the run's reason
   * (`RUN_CANCELLED`, `RUN_ALREADY_RUNNING`, a step's `SEVENZIP_NOT_FOUND` …)
   * beside the English `errorMessage`. Null when there is none or the run
   * predates V13; optional for clients of an older service.
   */
  errorCode?: string | null;
  /**
   * Review 2026-11-12 #15: when the run was paused (epoch ms); null for a run
   * never paused. The pause lifts {@link PAUSE_AUTO_LIFT_MS} later.
   * Optional for clients of an older service.
   */
  pausedAt?: number | null;
}

// ── Log Entry ──────────────────────────────────────────────────────────────

export interface LogEntry {
  id: number;
  runId: string;
  level: LogLevel;
  message: string;
  filePath: string | null;
  timestamp: number;
  /**
   * Review 2026-11-12 #53: the stable code of a workflow step's line
   * (`StepLogEvent.code`), null when it has none. Optional on input.
   */
  code?: string | null;
  /**
   * Review 2026-11-12 #58: the values the coded line is told with in the
   * user's language (step position, step type, counts). Null when none.
   */
  params?: LogParams | null;
}

/** #58: flat values only — what a translation interpolates. */
export type LogParams = Readonly<Record<string, string | number | boolean>>;

// ── Undo Item ──────────────────────────────────────────────────────────────

export interface UndoItem {
  id: string;
  runId: string;
  originalPath: string;
  backupPath: string;
  action: 'overwrite' | 'delete';
  size: number;
  expiresAt: number;
}

/**
 * One row of the Undo page (review 2026-11-12 #57, #55): an undo entry plus
 * when it was written, the job or workflow whose run wrote it, and whether
 * that job's next run takes a restore back.
 */
export interface UndoListItem extends UndoItem {
  /** When the file was moved to the undo trash; null for very old rows. */
  changedAt: number | null;
  /** Name of the owning job or workflow; null once it was deleted. */
  ownerName: string | null;
  /**
   * The restore lands in the destination of a one-way job that undoes it
   * again: a deleted file is deleted again by a job that removes orphans,
   * an overwritten one is replaced again by the newer source version.
   */
  reversedByNextRun: boolean;
}

/**
 * Filter of the Undo page: a part of the original path, any case, and the
 * job or workflow whose runs wrote the entries (`jobId` takes either id).
 */
export interface UndoFilter {
  q?: string;
  jobId?: string;
}

/** A job or workflow that has entries on the Undo page (#57). */
export interface UndoOwner {
  id: string;
  name: string;
  count: number;
}

// ── File Info & Tree ───────────────────────────────────────────────────────

export interface FileInfo {
  relativePath: string;
  size: number;
  mtime: number;
  hash?: string;
}

export type FileTree = Map<string, FileInfo>;

// ── Sync Action ────────────────────────────────────────────────────────────

/**
 * A single discrete action the sync engine plans to execute on a file.
 *
 * v0.2.2 (ENGINE-B3 / B4): the `'skip'` variant was added so skipped files
 * are no longer mislabelled as `'copy'`. The `direction` field is now
 * declared ONLY on the `'copy'` variant — delete, skip and conflict
 * actions never have a direction (there is no "reverse delete" mode
 * today; if one is added it must re-declare the field explicitly and add
 * matching executor branches, see the ENGINE-B1 post-mortem for why
 * convention-only protection is not enough).
 *
 * Executors that do not honour `direction` on copy actions silently treat
 * reverse actions as forward and lose data — that was the ENGINE-B1 bug
 * fixed in v0.2.1.
 */
export type SyncAction = SyncCopyAction | SyncDeleteAction | SyncSkipAction | SyncConflictAction;

/** Copy a file from one root to the other. */
export interface SyncCopyAction {
  type: 'copy';
  sourcePath?: string;
  destPath?: string;
  fileInfo: FileInfo;
  /**
   * Direction of the copy relative to the job's declared source /
   * destination directories.
   *
   * - `'forward'` (default): read from the source root, write to the
   *   destination root — the standard backup / sync-one flow.
   * - `'reverse'`: read from the destination root, write to the source
   *   root. Used by sync-two's bidirectional merge for dest-only files,
   *   and by newer-wins conflict resolution when the destination side
   *   has the higher mtime.
   */
  direction?: 'forward' | 'reverse';
  /**
   * ENG-5: what the plan saw at the WRITE target — `null` for "nothing
   * there", otherwise its size and mtime. Set for two-way sync, where both
   * sides are live user data: the executor re-checks the target right before
   * replacing it and refuses when it changed since the scan (a user saving
   * the file mid-run), instead of moving the fresh edit into the undo trash.
   * Absent = no check (one-way modes: the destination is a mirror).
   */
  expectedTarget?: { size: number; mtime: number } | null;
}

/** Delete a file from the destination root. Always forward-only. */
export interface SyncDeleteAction {
  type: 'delete';
  destPath?: string;
  fileInfo: FileInfo;
}

/** File is in sync and needs no action. Counted but never executed. */
export interface SyncSkipAction {
  type: 'skip';
  sourcePath?: string;
  destPath?: string;
  fileInfo: FileInfo;
}

/** Conflict detected between source and destination; handled by strategy. */
export interface SyncConflictAction {
  type: 'conflict';
  sourcePath?: string;
  destPath?: string;
  fileInfo: FileInfo;
  conflictInfo: {
    sourceInfo: FileInfo;
    destInfo: FileInfo;
  };
}

// ── Sync Plan ──────────────────────────────────────────────────────────────

/**
 * A plan computed by DiffCalculator from two FileTrees.
 *
 * v0.2.2 (ENGINE-B3 / B4): each bucket now carries a narrowed action type
 * so the TypeScript compiler catches misuse at build time. Before v0.2.2
 * the buckets all held the same union type, which let `plan.toSkip` items
 * be executed as copies by mistake.
 */
export interface SyncPlan {
  toCopy: SyncCopyAction[];
  toDelete: SyncDeleteAction[];
  toSkip: SyncSkipAction[];
  conflicts: SyncConflictAction[];
}

// ── Sync Result ────────────────────────────────────────────────────────────

export interface SyncResult {
  runId: string;
  filesScanned: number;
  filesCopied: number;
  filesDeleted: number;
  filesSkipped: number;
  /**
   * `code` (review 2026-11-12 #40): the cause — Node's errno code (`EACCES`,
   * `EBUSY`, ...), a SyncVaultError's code, or `FILE_CASE_TWIN` — so the UI
   * can explain the English message in the user's language.
   */
  errors: Array<{ path: string; error: string; code?: string }>;
  bytesTotal: number;
  startedAt: number;
  finishedAt: number;
  /** True when the run hit a PauseController and exited mid-plan. */
  paused?: boolean;
  /**
   * STABILITY-H1 (v0.2.3): true when the run hit an `AbortSignal.aborted`
   * check mid-plan and exited before completing. Distinct from `paused`:
   * cancelled runs cannot be resumed and are marked `Cancelled` in the
   * runs table, paused runs can be resumed.
   */
  cancelled?: boolean;
  /** Set when `paused` OR `cancelled` is true — carries the unfinished work. */
  remainingPlan?: SyncPlan;
}

// ── Sync Progress ──────────────────────────────────────────────────────────

/**
 * Live progress event emitted by the sync executor after each file
 * operation. Consumed by the WebSocket server and fanned out to the
 * renderer for the Dashboard / Jobs live-progress cards.
 *
 * Semantic note: `bytesTotal` here is **the planned total for the
 * whole run** (sum of every `toCopy` action's size, computed once
 * at `execute()` entry and held constant for every progress emission).
 * This is NOT the same as `Run.bytesTotal` / `SyncResult.bytesTotal`,
 * which is the historical "bytes actually transferred" counter written
 * to the `runs` DB row once the run finishes. Before v0.3.0 the
 * executor mis-emitted `bytesTotal: bytesCopied` here, which made the
 * UI display `X / X MB` (same number both sides) for every running
 * job. Fix in v0.3.0; see `sync-executor.spec.ts` progress tests.
 */
export interface SyncProgress {
  runId: string;
  currentFile: string;
  filesTotal: number;
  filesCopied: number;
  /**
   * Files deleted so far (review 2026-11-12 #105). `filesTotal` counts copies
   * AND deletes, so without this a run that only deletes stood at "0 of N"
   * until it ended. Optional: absent on samples of an older service.
   */
  filesDeleted?: number;
  /** Planned total bytes to copy for the whole run — fixed per run. */
  bytesTotal: number;
  /** Bytes already copied so far — increases monotonically. */
  bytesCopied: number;
  /**
   * Rolling average copy throughput in bytes/second, computed over the
   * last ~3 seconds of progress samples. Zero when no sample window is
   * available yet (very start of the run) or when no bytes were copied
   * in the window (e.g. the executor spent the window listing files or
   * waiting on I/O).
   */
  bytesPerSecond: number;
  /** Start of the run (the run row's start, scan included; ms epoch); identical on every sample. */
  runStartedAt?: number;
  /**
   * Size of the file being copied right now. Set only on the sample emitted
   * BEFORE a large file's copy; later samples omit it, which tells the UI the
   * large file is done.
   */
  currentFileBytes?: number;
}

// ── Sicherung name templates ────────────────────────────────────────────────
// Imported from `backup-name-pure.js`, NOT the sibling `backup-name.js` —
// that file imports `node:path` at module scope (for `resolveArtifactName`,
// which this module never uses). `backup-name-pure.js` has zero `node:*`
// imports by construction, so this re-export is browser-safe without
// depending on a bundler's tree-shaking to keep `node:path` out of the
// renderer bundle. Used by the renderer's live Sicherung path preview
// (simple-job-mapping.ts) so it expands/validates names exactly the way the
// executor does.
export {
  assertValidNameTemplate,
  expandNameTemplate,
} from '../workflow/operations/backup-name-pure.js';

// ── Transfer speed ──────────────────────────────────────────────────────────
// Re-exported here because the renderer bundle aliases `@syncvault/core` to
// this file (vite.config.ts): the job card and dashboard compute "Jetzt", "Ø"
// and the stall from the same maths. `transfer-speed.ts` has no `node:*`
// imports by construction.
export {
  SPEED_WINDOW_MS,
  averageBytesPerSecond,
  formatPhaseSummary,
  BYTE_MOVING_PHASES,
} from './transfer-speed.js';
export type { TransferPhaseLabel } from './transfer-speed.js';

// The renderer's Undo page reads and writes these two settings keys. The
// module has no imports, so it is safe for the browser-only alias target.
// Review 2026-11-12 #122: the job builder's mirror question names how long
// deleted files stay restorable — the same reading the service applies.
export {
  UNDO_AGE_LIMIT_KEY,
  UNDO_SIZE_LIMIT_KEY,
  DEFAULT_UNDO_AGE_DAYS,
  parseUndoRetention,
} from './undo-retention.js';

// #37: Settings › Verlauf reads and writes the history retention. No imports.
export {
  HISTORY_RETENTION_DAYS_KEY,
  DEFAULT_HISTORY_RETENTION_DAYS,
  MIN_HISTORY_RETENTION_DAYS,
  MAX_HISTORY_RETENTION_DAYS,
} from './history-retention.js';

// #15: the job card says until when a pause holds. No imports either.
export { PAUSE_AUTO_LIFT_MS, pauseEndsAt } from './pause.js';

// ── Workflow copy / move / destination conflict setting ─────────────────────
/**
 * What a copy / move / destination workflow step does with a file that
 * already exists in the destination (review 2026-11-12 #69). Absent means
 * `overwrite-if-newer`: a file edited in the source since the last run is
 * brought up to date, a destination file newer than the source fails loudly.
 * `overwrite` replaces it regardless; `skip` leaves it alone (and the step
 * says how many it left). Here, not in `workflow-schemas.ts`, because the
 * renderer bundle aliases `@syncvault/core` to this file (pipeline compiler).
 */
export const CONFLICT_RESOLUTIONS = ['overwrite', 'overwrite-if-newer', 'skip'] as const;
export type ConflictResolution = (typeof CONFLICT_RESOLUTIONS)[number];

// ---------------------------------------------------------------------------
// Defaults of a NEW job (field feedback 2026-12, WP5)
// ---------------------------------------------------------------------------
// The app's simple job builder and the CLI's `syncvault job add` create jobs.
// What a job gets when the user says nothing is decided HERE, once. Here and
// not in a module of its own because the renderer bundle aliases
// `@syncvault/core` to this file.

/** Which file-system events start a job that runs "automatically". */
export interface WatchEvents {
  changed: boolean;
  added: boolean;
  deleted: boolean;
}

export const NEW_JOB_DEFAULTS: {
  readonly type: JobType;
  readonly conflictStrategy: ConflictStrategy;
  readonly watchEvents: Readonly<WatchEvents>;
  readonly cron: string;
} = {
  /** Copy: never deletes anything in the destination. */
  type: JobType.Backup,
  conflictStrategy: ConflictStrategy.NewerWins,
  /** "automatisch": when a file changes or is added — a delete starts nothing. */
  watchEvents: { changed: true, added: true, deleted: false },
  /** The schedule offered when the user picks one (02:00 every night). */
  cron: '0 2 * * *',
};

/** Only a one-way sync (the builder's "mirror") removes what is gone from the source. */
export function newJobDeleteOrphans(type: JobType): boolean {
  return type === JobType.SyncOne;
}

/**
 * Review 2026-11-12 #50: a copy includes names starting with a dot (.git,
 * .ssh, .env). A mirror skips them on both sides, so it never deletes a NAS's
 * .@__thumb or .snapshot as orphans; two-way skips them so such trees never
 * land in the user's folder.
 */
export function newJobFilters(type: JobType): FileFilter {
  return type === JobType.Backup ? { includeHidden: true } : {};
}

/** One trigger per selected event, changed → added → deleted; none selected = by hand. */
export function triggersForWatchEvents(events: Readonly<WatchEvents>): Trigger[] {
  const triggers: Trigger[] = [];
  if (events.changed) triggers.push({ type: TriggerType.FileWatcher });
  if (events.added) triggers.push({ type: TriggerType.FileAdded });
  if (events.deleted) triggers.push({ type: TriggerType.FileDeleted });
  return triggers.length > 0 ? triggers : [{ type: TriggerType.Manual }];
}
