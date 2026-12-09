// ---------------------------------------------------------------------------
// SyncVault — Workflow Executor
// ---------------------------------------------------------------------------
// Executes a Workflow DAG: topological traversal, conditional edges,
// per-step retry logic, and progress events.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { Minimatch } from 'minimatch';
import { wholeDirectoryExclude } from '../sync-engine/scan-patterns.js';
import type {
  Workflow,
  WorkflowEdge,
  WorkflowStep,
  StepResult,
  WorkflowRunResult,
  StepStartedEvent,
  StepProgressEvent,
  StepCompletedEvent,
  StepLogEvent,
  RunSummaryEvent,
} from './workflow-types.js';
import {
  copyFiles,
  CopyFailedError,
  CopyDestInsideSourceError,
  CopyTargetCollisionError,
  relativeToDeepestRoot,
} from './operations/copy.js';
import type { CopyOptions } from './operations/copy.js';
import { moveFiles } from './operations/move.js';
import { deleteFilesConditionally, DeleteFailedError } from './operations/delete-condition.js';
import type { DeleteConditionError } from './operations/delete-condition.js';
import { packEntries } from './operations/pack.js';
import { planEntryNames } from './operations/entry-name.js';
import type { PackFormat } from './operations/pack.js';
import { createBackup, sweepOrphanTempArtifacts, BackupEmptyError } from './operations/backup.js';
import type { BackupArtifactResult } from './operations/backup.js';
import { assertValidNameTemplate, nameTemplatePrefix } from './operations/backup-name.js';
import { planRetention } from './operations/retention.js';
import {
  isOwnAppDataPath,
  isPathWithinRoot,
  PathNotAllowedError,
  PathTraversalError,
  createRunPathPolicy,
} from '../models/file-path-policy.js';
import type { PathPolicy } from '../models/file-path-policy.js';
import { assertPathUnchanged, mkdirAndReverify } from './operations/safe-fs.js';
import {
  SyncVaultError,
  WorkflowAbortedError,
  StepNoDestinationError,
  DeleteStepOutputError,
} from '../models/errors.js';
import { deleteFedByStepOutput } from '../models/workflow-schemas.js';
import { isAccessProbeName, isExecutorTempName } from '../sync-engine/temp-files.js';
import {
  copyFileNoFollow,
  moveFileAcrossVolumes,
  reserveFreePath,
  type MoveFileOps,
} from '../sync-engine/undo-move.js';
import {
  probeRoots as defaultProbeRoots,
  probeUnlessAborted,
  volumeRootOf,
  RootUnreachableError,
} from '../models/root-reachability.js';
import type { RootProber, RootProbeResult } from '../models/root-reachability.js';
import {
  BYTE_MOVING_PHASES,
  CoarseSpeedMeter,
  SpeedMeter,
  formatPhaseSummary,
} from '../models/transfer-speed.js';
import type { TransferPhaseLabel } from '../models/transfer-speed.js';
import type { BackupArtifactRepository } from '../db/repositories/backup-artifact-repository.js';

// ── Event types ────────────────────────────────────────────────────────────

export interface WorkflowProgressEvent {
  workflowId: string;
  stepId: string;
  stepType: string;
  status: 'started' | 'success' | 'failed' | 'retrying';
  attempt: number;
}

export interface WorkflowFinishedEvent {
  workflowId: string;
  success: boolean;
  stepResults: StepResult[];
}

export interface WorkflowExecutorEvents {
  progress: (event: WorkflowProgressEvent) => void;
  finished: (event: WorkflowFinishedEvent) => void;
  'step:started': (event: StepStartedEvent) => void;
  'step:progress': (event: StepProgressEvent) => void;
  'step:completed': (event: StepCompletedEvent) => void;
  'step:log': (event: StepLogEvent) => void;
  'run:summary': (event: RunSummaryEvent) => void;
  /**
   * A copy / move / destination step could not remove the staging file of a
   * failed copy (a lock). The service queues the workflow's folders for its
   * start-up temp sweep.
   */
  'temp:left-behind': (event: { stepId: string; path: string }) => void;
}

// ── Retry policy ──────────────────────────────────────────────────────────

/**
 * Error codes a retry cannot possibly fix.
 *
 * The executor's default is to retry: most step failures are I/O-shaped
 * (a locked file, a drive that just went to sleep, a network share that
 * dropped) and a second attempt genuinely helps. These are not. They
 * describe the *configuration* or the *machine*, and both are identical on
 * attempt 3. Retrying `SEVENZIP_NOT_FOUND` three times with the default
 * 5 s delay burns 15 seconds and ends with the same message the user already
 * had — while the run sits in "retrying" and looks like it might still work.
 *
 * Deliberately a short, explicit allowlist and not a policy engine: every
 * entry here is a decision that this specific failure is permanent, and
 * that decision should be visible in one place and easy to argue with.
 */
const NON_RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  // The 7-Zip binary is not installed. Installing it mid-run does not happen.
  'SEVENZIP_NOT_FOUND',
  // The 7-Zip child was killed — a cancel, or the six-hour ceiling. Retrying a
  // cancel contradicts the user; retrying a six-hour hang three times spends
  // eighteen hours arriving at the same place.
  'SEVENZIP_KILLED',
  // CORE-9: a step's file loop saw the cancel. Retrying contradicts the user.
  'WORKFLOW_ABORTED',
  // The step is missing destDir / nameTemplate — a saved-config problem.
  'BACKUP_CONFIG_INCOMPLETE',
  // Review 2026-11-12 #11 / #69: the saved graph is wrong; a retry is too.
  'STEP_NO_DESTINATION',
  'DELETE_STEP_OUTPUT',
  // A copy / move / destination target inside its own source. The layout is
  // the saved configuration; a retry would hit the same folders.
  'COPY_DEST_INSIDE_SOURCE',
  // The archive format is not one this build can write.
  'PACK_FORMAT_UNSUPPORTED',
  // ZIP numeric limits (4 GiB, 65 535 entries; TAR has none since #107)
  // against the selected files. The same files hit the same limit on the next
  // attempt; the remedy is another format (7z) or less data per Sicherung.
  'PACK_TOO_LARGE',
  'PACK_TOO_MANY_ENTRIES',
  // DELIBERATELY ABSENT: 'root-unreachable' (review 2026-11-12 #85). A drive
  // that did not answer is asked again before every attempt
  // (`refreshReachability`), so a NAS waking from hibernation after the
  // run's first probe is used once it answers — the retry delay gives it
  // the time.
  // The name template can never expand to a legal filename.
  'INVALID_NAME_TEMPLATE',
  // Review 2026-11-12 #7: the path policy refused a destination, or every
  // input of a step. Allow- and denylist do not change within a run.
  'PATH_NOT_ALLOWED',
  'PATH_TRAVERSAL',
  // All 999 name suffixes are taken. That is a property of the destination
  // folder's contents, and nothing about it changes within a run.
  'BACKUP_NAME_EXHAUSTED',
  // A step feeding the backup failed, so the file list is short by a whole
  // source tree. Retrying the backup re-reads the same short list.
  'BACKUP_INCOMPLETE_SOURCES',
  // The artifact was written but could not be recorded. A retry does not
  // repair the database — it writes ANOTHER complete archive under the next
  // free `_2`, `_3`, … name and fails to record that one too.
  'BACKUP_LEDGER_WRITE_FAILED',
  // 0.10.4 §C: the work folder cannot hold this backup. Free space does not
  // appear between two attempts of one run.
  'BACKUP_STAGING_NO_SPACE',
  // Field feedback 2026-12: the same for an unpacked backup's destination.
  'BACKUP_DEST_NO_SPACE',
  // The private work folder cannot be locked down to this account — a
  // permissions property of the machine, identical on attempt 3.
  'BACKUP_STAGING_NOT_PRIVATE',
  // 0.10.4 §C: the copy was already retried from the intact LOCAL archive
  // (transferVerified); a step retry would rebuild it from the sources.
  'BACKUP_VERIFY_MISMATCH',
  'BACKUP_TRANSFER_FAILED',
  // DELIBERATELY ABSENT: 'BACKUP_ALL_FILES_UNREADABLE'. Every file failing
  // its open probe is also what a dropped share, a drive going to sleep or
  // momentarily locked files look like after the listing succeeded — a retry
  // can succeed (same reasoning as `assertDirectoryListable`).
  // DELIBERATELY ABSENT: 'BACKUP_TARGET_EXISTS'. It looks configuration-shaped
  // — something already occupies the artifact's name — but it is the one
  // collision this feature has a mechanism for. `resolveArtifactName` consults
  // both disk and ledger and hands back the next free `_2`, `_3`, … name, so a
  // second attempt resolves it by design. Listing it here would convert a
  // recoverable collision into a hard failure and discard the counter we built
  // for exactly this case. Do not add it back.
]);

/**
 * Minimum gap between two `step:progress` events from one backup step.
 *
 * The hook behind it fires once per FILE. 100 ms is already beyond what the
 * UI can paint, and matches the service's own `PROGRESS_THROTTLE_MS` for the
 * legacy job stream. The final file always reports regardless, so a finished
 * step never leaves the bar short of its total.
 */
const BACKUP_PROGRESS_INTERVAL_MS = 100;

/** Bytes for an English run-log line, in the renderer's units (1024-based). */
function formatLogBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i] ?? 'B'}`;
}

/** `m:ss`, or `h:mm:ss` from one hour on. */
function formatLogDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

/**
 * Transfer speed for one backup step: keeps the phase, bytes and speed
 * fields of the step's single progress sample current, and writes one
 * summary line per finished byte-moving phase. Display-only — nothing here
 * can change what is written, verified or recorded.
 */
class BackupSpeedTracker {
  private phase: TransferPhaseLabel | null = null;
  private phaseStartedAt = 0;
  private phaseBytes = 0;
  /** One rolling meter per byte phase; 7-Zip's coarse percent gets its own. */
  private readonly meters = new Map<TransferPhaseLabel, SpeedMeter>();
  private readonly coarse = new CoarseSpeedMeter();
  /** Source bytes packed / copied so far — monotonic within the step. */
  private runBytes = 0;
  /**
   * Unpacked: the size of the file being copied right now. Counted only when
   * the next file is announced (or at step end), so `files` bytes and their
   * speed reflect completed copies, not announcements.
   */
  private pendingFileBytes = 0;
  /**
   * zip / tar.gz: source bytes announced to the archiver. Every file is
   * announced before the single archive call, so announcing is not packing:
   * these reach `runBytes` only when the pack phase ends (R10) — at the move
   * to hash / copy, or at step end without staging.
   */
  private pendingPackBytes = 0;

  constructor(
    private readonly sample: Omit<StepProgressEvent, 'runId' | 'stepId'>,
    private readonly sevenZipPack: boolean,
    private readonly log: (message: string) => void,
  ) {}

  /**
   * zip / tar.gz / unpacked: a file reached its writer. zip / tar.gz hold its
   * bytes until the pack ends (every file is announced before the one archive
   * call); unpacked counts the PREVIOUS file, which is done once the next one
   * starts.
   */
  file(phase: TransferPhaseLabel, sizeBytes: number | undefined, now: number): boolean {
    if (phase === 'files') {
      this.runBytes += this.pendingFileBytes;
      this.pendingFileBytes = sizeBytes ?? 0;
      return this.update(phase, this.runBytes, undefined, now);
    }
    this.pendingPackBytes += sizeBytes ?? 0;
    return this.update(phase, this.pendingPackBytes, undefined, now);
  }

  /**
   * Step end: an unpacked backup's last file is done, a zip / tar.gz pack that
   * ran without staging is done. True when a sample changed.
   */
  completeStep(now: number): boolean {
    if (this.phase === 'files') {
      this.runBytes += this.pendingFileBytes;
      this.pendingFileBytes = 0;
      this.update('files', this.runBytes, undefined, now);
      return true;
    }
    if (this.phase === 'pack' && this.pendingPackBytes > 0) {
      this.flushPackBytes();
      this.update('pack', this.phaseBytes, undefined, now);
      return true;
    }
    return false;
  }

  /** 7z: the byte-weighted percent, turned into approximate source bytes. */
  percent(percent: number, sourceBytesTotal: number | undefined, now: number): boolean {
    if (sourceBytesTotal !== undefined) {
      this.runBytes = Math.max(this.runBytes, Math.floor((percent / 100) * sourceBytesTotal));
    }
    return this.update('pack', this.runBytes, sourceBytesTotal ?? this.sample.bytesTotal, now);
  }

  /** 7z: files are announced before 7-Zip starts; the bytes come from the percent. */
  announce(now: number): boolean {
    return this.update('pack', this.runBytes, this.sample.bytesTotal, now);
  }

  /**
   * Returns true when this sample must pass the coalescing (a phase or an
   * attempt starts, or a phase reaches its total), so a bar never stops short.
   */
  update(
    phase: TransferPhaseLabel,
    bytesDone: number,
    bytesTotal: number | undefined,
    now: number,
  ): boolean {
    let force = false;
    if (phase !== this.phase) {
      if (this.phase === 'pack') this.flushPackBytes();
      this.summarise(now);
      this.phase = phase;
      this.startAttempt(phase, now);
      force = true;
    } else if (bytesDone === 0 && this.phaseBytes > 0) {
      // A new attempt of the same phase (a retried copy): its bytes and its
      // speed start again; the failed attempt's bytes do not count.
      this.startAttempt(phase, now);
      force = true;
    }
    this.phaseBytes = bytesDone;
    const s = this.sample;
    s.phase = phase;
    s.bytesDone = bytesDone;
    if (bytesTotal === undefined) delete s.bytesTotal;
    else s.bytesTotal = bytesTotal;
    if (!BYTE_MOVING_PHASES.has(phase)) {
      delete s.bytesPerSecond;
      delete s.approximate;
    } else if (phase === 'pack' && this.sevenZipPack) {
      this.coarse.sample(bytesDone, now);
      s.bytesPerSecond = this.coarse.bytesPerSecond();
      s.approximate = true;
    } else if (phase === 'pack') {
      // zip / tar.gz: every file is announced before the single archive call,
      // so the bytes jump to the total and then nothing moves while the real
      // packing runs. A live speed from that would spike, then read 0 B/s for
      // the whole build — a number that lies. No speed; approximate, so the
      // UI never calls it a stall.
      delete s.bytesPerSecond;
      s.approximate = true;
    } else {
      const meter = this.meterFor(phase);
      meter.sample(bytesDone, now);
      s.bytesPerSecond = meter.bytesPerSecond(now);
      delete s.approximate;
    }
    s.runBytes = this.runBytes;
    if (bytesTotal !== undefined && bytesDone >= bytesTotal) force = true;
    return force;
  }

  /** Step end: the last phase's summary line. */
  finish(now: number): void {
    this.summarise(now);
    this.phase = null;
  }

  /** zip / tar.gz: the pack ended, its announced source bytes now count. */
  private flushPackBytes(): void {
    this.runBytes += this.pendingPackBytes;
    this.pendingPackBytes = 0;
  }

  private startAttempt(phase: TransferPhaseLabel, now: number): void {
    this.phaseStartedAt = now;
    this.phaseBytes = 0;
    if (phase === 'pack' && this.sevenZipPack) this.coarse.reset();
    else this.meterFor(phase).reset();
  }

  private meterFor(phase: TransferPhaseLabel): SpeedMeter {
    let meter = this.meters.get(phase);
    if (meter === undefined) {
      meter = new SpeedMeter();
      this.meters.set(phase, meter);
    }
    return meter;
  }

  private summarise(now: number): void {
    if (this.phase === null || !BYTE_MOVING_PHASES.has(this.phase)) return;
    const summary = formatPhaseSummary(this.phaseBytes, now - this.phaseStartedAt);
    const average =
      summary.bytesPerSecond === null ? '– B' : formatLogBytes(summary.bytesPerSecond);
    this.log(
      `Phase ${this.phase}: ${formatLogBytes(summary.bytes)} in ${formatLogDuration(summary.durationMs)}, avg ${average}/s`,
    );
  }
}

/**
 * Progress of one copy / move / destination step. Bytes are counted when a
 * file has been written (`onFileCopied`), so they are what really landed.
 * Display-only: nothing here can change what is copied.
 */
class CopyStepProgress {
  private readonly meter = new SpeedMeter();
  private readonly sample: Omit<StepProgressEvent, 'runId' | 'stepId'>;
  private started = 0;
  private bytes = 0;
  private lastEmitAt = 0;

  constructor(
    filesTotal: number,
    private readonly send: (sample: Omit<StepProgressEvent, 'runId' | 'stepId'>) => void,
    private readonly onBytes?: (bytes: number) => void,
  ) {
    this.sample = {
      phase: 'files',
      filesCopied: 0,
      filesTotal,
      currentFile: '',
      bytesDone: 0,
      runBytes: 0,
    };
  }

  /** The hooks `copyFiles` / `moveFiles` call. */
  hooks(): Pick<CopyOptions, 'onFileStart' | 'onFileCopied' | 'onFileSkipped'> {
    return {
      onFileStart: (src) => {
        this.started++;
        this.sample.currentFile = src;
        this.sample.filesCopied = Math.max(this.sample.filesCopied, this.started - 1);
      },
      onFileCopied: (_src, sizeBytes) => {
        const now = Date.now();
        this.bytes += sizeBytes;
        this.sample.filesCopied = Math.max(this.sample.filesCopied, this.started);
        this.emit(now, this.sample.filesCopied >= this.sample.filesTotal);
      },
      // Review 2026-11-12 #36: a file the copy left alone (identical, or kept
      // by "skip") is done too. Without this an unchanged rerun showed 0 of N
      // for minutes, then jumped to done. No bytes: nothing was written.
      onFileSkipped: () => {
        const now = Date.now();
        this.sample.filesCopied = Math.max(this.sample.filesCopied, this.started);
        this.emit(now, this.sample.filesCopied >= this.sample.filesTotal);
      },
    };
  }

  /** Step end: the bar reaches its total even when files were skipped. */
  finish(filesDone: number): void {
    this.sample.filesCopied = Math.max(this.sample.filesCopied, filesDone);
    this.emit(Date.now(), true);
  }

  private emit(now: number, force: boolean): void {
    this.meter.sample(this.bytes, now);
    this.sample.bytesDone = this.bytes;
    this.sample.runBytes = this.bytes;
    this.onBytes?.(this.bytes);
    this.sample.bytesPerSecond = this.meter.bytesPerSecond(now);
    // Coalesced like the backup step: one event per interval, the whole
    // sample each time, forced for the last file.
    if (!force && now - this.lastEmitAt < BACKUP_PROGRESS_INTERVAL_MS) return;
    this.lastEmitAt = now;
    this.send({ ...this.sample });
  }
}

/** Archive formats a Sicherung artifact can be written as. */
const BACKUP_FORMATS = ['7z', 'zip', 'tar.gz'] as const;
type BackupFormat = (typeof BACKUP_FORMATS)[number];

function isBackupFormat(value: unknown): value is BackupFormat {
  return typeof value === 'string' && BACKUP_FORMATS.some((f) => f === value);
}

/**
 * Read `signal.aborted` fresh.
 *
 * A bare `signal?.aborted` is NARROWED by TypeScript from an earlier check in
 * the same function, which is exactly wrong for an abort flag: it flips during
 * the awaited work between the two reads. Going through a call defeats the
 * narrowing and keeps the second read honest.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * The input paths of `stepId`: every predecessor's output, de-duplicated, in
 * first-seen order.
 *
 * No argument spread (review 2026-11-12 #11): `push(...list)` passes every
 * path as a call argument, and a source with ~120 000 files exceeds V8's
 * argument limit ("Maximum call stack size exceeded"). Feeding a Set keeps the
 * order and the de-duplication without that limit.
 */
function collectInputPaths(
  edges: readonly WorkflowEdge[],
  stepId: string,
  outputs: ReadonlyMap<string, string[]>,
): string[] {
  const seen = new Set<string>();
  for (const edge of edges) {
    if (edge.to !== stepId) continue;
    for (const p of outputs.get(edge.from) ?? []) seen.add(p);
  }
  return Array.from(seen);
}

/** True when retrying `err` would only repeat the same failure. */
function isNonRetryableError(err: unknown): boolean {
  return err instanceof SyncVaultError && NON_RETRYABLE_ERROR_CODES.has(err.code);
}

// ── DAG join bookkeeping ──────────────────────────────────────────────────

/**
 * Per-run bookkeeping that makes a step with MORE THAN ONE incoming edge run
 * exactly ONCE, and only after every one of those edges has been resolved.
 *
 * Why this exists (the Sicherung post-mortem): a Sicherung over two source
 * folders compiles to `source-1 → backup`, `source-2 → backup`. The previous
 * implementation started a successor the moment ANY predecessor finished and
 * only de-duplicated against steps that had already FINISHED — so both source
 * steps started the backup step concurrently. Two backups raced for one
 * artifact name; the loser threw `BACKUP_TARGET_EXISTS` and the winner had
 * been handed only the files of whichever source happened to finish first.
 * The run reported SUCCESS with an archive that was missing half the user's
 * data. That is the silent-misbehaviour failure mode a backup tool must never
 * have, and it is why `17-backup-action.spec.ts` asserts on the ARCHIVE'S
 * ENTRY NAMES rather than on the run status.
 *
 * The counting join below is the fix: every step knows how many incoming
 * edges it is still waiting for, and runs when that count reaches zero with
 * at least one edge satisfied. A step whose count reaches zero with NO
 * satisfied edge is "skipped", and its own outgoing edges are resolved as
 * not-taken so the cascade settles the whole unreachable subgraph instead of
 * leaving it waiting forever.
 */
interface JoinState {
  /** Incoming edges not yet resolved, per step id. */
  remaining: Map<string, number>;
  /** Steps for which at least one incoming edge was satisfied. */
  activated: Set<string>;
  /** Steps already started (or settled as skipped) — never entered twice. */
  settled: Set<string>;
}

/** True when `edge` is followed, given the outcome of its source step. */
function edgeIsSatisfied(edge: WorkflowEdge, success: boolean): boolean {
  if (edge.condition === 'always') return true;
  if (edge.condition === 'on-success') return success;
  if (edge.condition === 'on-failure') return !success;
  return false;
}

/**
 * Count each step's incoming edges.
 *
 * Only edges whose `from` names a real step are counted: a dangling edge
 * would otherwise never be resolved and its target would wait forever.
 */
function buildJoinState(workflow: Workflow): JoinState {
  const stepIds = new Set(workflow.steps.map((s) => s.id));
  const remaining = new Map<string, number>();
  for (const edge of workflow.edges) {
    if (!stepIds.has(edge.from) || !stepIds.has(edge.to)) continue;
    remaining.set(edge.to, (remaining.get(edge.to) ?? 0) + 1);
  }
  return { remaining, activated: new Set(), settled: new Set() };
}

// ── Per-run findings ──────────────────────────────────────────────────────

/**
 * What one `execute` learned that a step's `string[]` output cannot carry.
 *
 * `scanErrors` (CORE-2): folders a `source` step could not list. The source
 * still hands over everything it COULD read, but the folders it missed are
 * per-file errors for every consumer downstream — a backup of that source is
 * partial, not complete.
 *
 * `partial` (CORE-19): steps that succeeded while skipping something. A
 * retention step downstream of one refuses to prune: counting a partial
 * artifact against `keepCount` deletes a COMPLETE backup to keep it, and
 * after `keepCount` such nights no complete backup is left at all.
 */
interface RunContext {
  scanErrors: Map<string, string[]>;
  partial: Set<string>;
  /**
   * 0.10.4 §A.3: what each `backup` step wrote — the files that reached the
   * artifact and its size on disk. The run summary reports them, and the
   * service records them on the run's row (files copied, bytes).
   */
  written: Map<string, { files: number; bytes: number; sourceBytes: number }>;
  /** Bytes each copy / move / destination step has copied so far (display only). */
  copied: Map<string, number>;
  /**
   * Review 2026-11-12 #4: every file a copy / move / destination step wrote in
   * this run, keyed by the canonical target (case-folded where the
   * filesystem folds), with the source that wrote it. Run-wide, so two steps
   * writing into one folder are covered as well as two inputs of one step.
   */
  claims: Map<string, string>;
  /** #46: undo-trash paths handed out in this run (case-folded keys). */
  undoReserved: Set<string>;
}

// ── Executor ──────────────────────────────────────────────────────────────

/**
 * How many paths `safeInputsYielding` validates before handing the event loop
 * back (L12).
 *
 * `resolveSafePath` is synchronous by design — it realpaths every path, and
 * that dereference IS the security boundary (SEC-M4). 500 realpath calls is a
 * few milliseconds even on a cold cache, which keeps the process responsive
 * without turning a 200 000-file validation into 200 000 macrotasks.
 */
const PATH_VALIDATION_BATCH = 500;

/**
 * Apply a SYNCHRONOUS path validator to a list, handing the event loop back
 * every `batch` entries (L12).
 *
 * Exported so the yielding behaviour can be tested for what it is — a
 * responsiveness property — without a six-figure fixture. The validation is
 * deliberately still synchronous and still `resolveSafePath`: dereferencing
 * symlinks IS the security boundary (SEC-M4), and swapping it for an async
 * lookalike would weaken the boundary to buy the responsiveness. Total CPU is
 * unchanged; only the scheduling is.
 */
export async function validatePathsYielding(
  paths: readonly string[],
  validate: (p: string) => string,
  batch: number = PATH_VALIDATION_BATCH,
): Promise<string[]> {
  const out: string[] = [];
  const yieldPoint = validationYieldPoint(batch);
  for (let i = 0; i < paths.length; i++) {
    await yieldPoint();
    // `noUncheckedIndexedAccess` — the loop bound guarantees this.
    out.push(validate(paths[i] as string));
  }
  return out;
}

/**
 * Review 2026-11-12 #18: how long one synchronous validation slice may run.
 * 500 paths are a moment on a local disk but seconds of blocking realpaths
 * on a share, so a slice also ends after this many milliseconds.
 */
const PATH_VALIDATION_SLICE_MS = 16;

/** Awaited before each path: hands the event loop back every `batch` paths or slice. */
function validationYieldPoint(batch: number): () => Promise<void> {
  const width = Math.max(1, batch);
  let sinceYield = 0;
  let sliceStart = performance.now();
  return async () => {
    if (sinceYield >= width || performance.now() - sliceStart >= PATH_VALIDATION_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sinceYield = 0;
      sliceStart = performance.now();
    }
    sinceYield++;
  };
}

/** One input the path policy refused, with the refusal's code. */
export interface RefusedPath {
  path: string;
  code: string;
  message: string;
}

/**
 * Like {@link validatePathsYielding}, but a path the POLICY refuses
 * (`PathNotAllowedError`, `PathTraversalError`) is set aside instead of
 * failing the whole list (review 2026-11-12 #7). Any other error still
 * throws. The policy itself is untouched: a refused path is never used.
 */
/** #2: the deepest of `roots` that strictly contains `p` (lexically), if any. */
function deepestContainingRoot(p: string, roots: readonly string[]): string | undefined {
  const resolved = path.resolve(p);
  let best: string | undefined;
  for (const root of roots) {
    const rel = path.relative(path.resolve(root), resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (best === undefined || root.length > best.length) best = root;
  }
  return best;
}

/** True for a read-side refusal of `resolveSafeReadPath` (#2): a link. */
function isLinkRefusal(message: string): boolean {
  return message.includes('through a symbolic link') || message.includes('leaves the folder');
}

export async function partitionPathsYielding(
  paths: readonly string[],
  validate: (p: string) => string,
  batch: number = PATH_VALIDATION_BATCH,
): Promise<{ ok: string[]; refused: RefusedPath[] }> {
  const ok: string[] = [];
  const refused: RefusedPath[] = [];
  const yieldPoint = validationYieldPoint(batch);
  for (let i = 0; i < paths.length; i++) {
    await yieldPoint();
    const p = paths[i] as string;
    try {
      ok.push(validate(p));
    } catch (err) {
      if (err instanceof PathNotAllowedError || err instanceof PathTraversalError) {
        refused.push({ path: p, code: err.code, message: err.message });
        continue;
      }
      throw err;
    }
  }
  return { ok, refused };
}

/**
 * Make one log message occupy exactly one line (L13).
 *
 * Every `emitStepLog` call interpolates a filesystem path, and warn/error
 * lines are persisted to `app-*.log`. POSIX filenames may contain control
 * characters — a newline in a filename let an attacker who can create a file
 * inside a backed-up folder write arbitrary lines into the log file,
 * fabricating entries with any level, timestamp and text they liked. Folding
 * the controls to visible escapes keeps the path readable while making the
 * record unforgeable.
 */
export function escapeForLog(message: string): string {
  // eslint-disable-next-line no-control-regex
  return message.replace(/[\u0000-\u001f\u007f]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code === 10) return '\\n';
    if (code === 13) return '\\r';
    if (code === 9) return '\\t';
    return `\\x${code.toString(16).padStart(2, '0')}`;
  });
}

/** Construction-time settings that are not per run. */
export interface WorkflowExecutorOptions {
  /**
   * 0.10.4 §C: the work folder packed Sicherung archives are built in (see
   * `BackupOptions.stagingRoot`). The service always passes the effective
   * folder; unset keeps the legacy build-in-destination path.
   */
  stagingRoot?: string;
  /**
   * Asks, off the main thread, whether the drives a run needs are answering
   * (review 2026-11-12 #0). Defaults to the real prober; a test passes its
   * own to stand in for a mapped drive that is asleep.
   */
  probeRoots?: RootProber;
  /**
   * Review 2026-11-12 #46: the undo trash (`<data dir>/undo-trash`). With it,
   * a copy / move / destination step that replaces an existing destination
   * file first moves the previous version to `<undoDir>/<run id>/…` and
   * emits `undo-backup-moved` — the sync engine's event, so the service
   * writes the same undo row and the Undo page can restore it. A failed
   * replace puts it back and emits `undo-backup-restored`. Without it the
   * replace keeps no copy and says so in a warning.
   */
  undoDir?: string;
}

/** Step config fields that name a folder (see `workflow-schemas.ts`). */
const STEP_PATH_FIELDS = ['path', 'localPath', 'destPath', 'destDir'] as const;

/** Every folder a workflow's steps name, for the reachability probe. */
function workflowFolderPaths(workflow: Workflow): string[] {
  const paths: string[] = [];
  for (const step of workflow.steps) {
    for (const field of STEP_PATH_FIELDS) {
      const value = step.config[field];
      if (typeof value === 'string' && value.trim() !== '') paths.push(value);
    }
  }
  return paths;
}

/** Destination files a copy / move / destination step kept or replaced. */
interface ConflictReport {
  kept: string[];
  replaced: string[];
  /** #46: replaced files went to the undo trash first. */
  undoTrash: boolean;
}

export class WorkflowExecutor extends EventEmitter {
  /** Internal tracking for step durations (stepId -> { start, end }) */
  private stepTimings: Map<string, { start: number; end: number }> = new Map();

  /**
   * L12: memoised `collectUpstreamSteps` results, keyed by workflow + step.
   *
   * That walk is O(V*E) and runs twice for every `backup` step and once for
   * every `filter`. Cleared at the start of each `execute` so an edited
   * workflow is never answered from a stale cone.
   */
  private upstreamCache: Map<string, WorkflowStep[]> = new Map();

  /**
   * Review 2026-11-12 #18: the path policy of the CURRENT run (see
   * `createRunPathPolicy`). The free `resolveSafe*` functions re-resolved
   * every allowed root on every call — 10–45 blocking realpaths per copied
   * file, over SMB for a NAS. Replaced at the start of every `execute`, so an
   * allowlist change between runs takes effect.
   */
  private policy: PathPolicy = createRunPathPolicy();

  /**
   * The allowlist of the CURRENT run: the configured one minus every root on
   * a drive that did not answer (review 2026-11-12 #0). The path policy
   * canonicalises allowlist entries one by one until one matches, so a root
   * on a sleeping network drive blocked runs that had nothing to do with it.
   * Dropping entries only ever narrows what is allowed.
   */
  private allowedRoots: string[] | undefined;

  /** What the drives answered when the current run started. */
  private rootProbe: RootProbeResult | undefined;

  /**
   * @param configuredAllowedRoots Optional allowlist of root directories passed through
   *   to `resolveSafePath()`.
   *   - undefined (default): structural checks only (no allowlist)
   *   - [] (empty): reject all paths
   *   - [...roots]: only allow paths inside one of the roots
   * @param backupArtifacts Ledger for Sicherung steps. WITHOUT it the
   *   `retention` step refuses every deletion and warns — deleting without
   *   bookkeeping is the one failure mode a backup tool must not have.
   * @param executorOptions See {@link WorkflowExecutorOptions}.
   */
  constructor(
    private readonly configuredAllowedRoots?: string[],
    private readonly backupArtifacts?: BackupArtifactRepository,
    private readonly executorOptions: WorkflowExecutorOptions = {},
  ) {
    super();
    this.allowedRoots = configuredAllowedRoots;
  }

  emitProgress(data: WorkflowProgressEvent): void {
    this.emit('progress', data);
  }

  emitFinished(data: WorkflowFinishedEvent): void {
    this.emit('finished', data);
  }

  onProgress(listener: (data: WorkflowProgressEvent) => void): this {
    return this.on('progress', listener as (...args: unknown[]) => void);
  }

  onFinished(listener: (data: WorkflowFinishedEvent) => void): this {
    return this.on('finished', listener as (...args: unknown[]) => void);
  }

  /**
   * @param signal Abort at STEP boundaries, and — inside a `backup` step — at
   *   file boundaries via `BackupIoContext.signal`. Same contract as
   *   `SyncExecutor` (STABILITY-H1): a cancelled run stops where it stands
   *   instead of running the rest of the plan to completion. Omitted in unit
   *   tests and in any caller that has nothing to cancel with.
   */
  async execute(
    workflow: Workflow,
    runId: string = '',
    signal?: AbortSignal,
  ): Promise<WorkflowRunResult> {
    const startedAt = Date.now();
    this.upstreamCache.clear();
    // Review 2026-11-12 #18: one path policy per run — each allowed root (and
    // each mapped drive's share) is resolved once, the checked path's parent
    // fresh on every call. Fails closed like the sync engine's (#28).
    this.policy = createRunPathPolicy();

    // Review 2026-11-12 #0: `resolveSafePath` is synchronous and must stay so.
    // Ask every drive this run needs on the thread pool BEFORE the first
    // policy call: a sleeping network drive is woken there, and one that does
    // not answer fails its steps (`safe`) instead of freezing the caller's
    // thread — in the desktop app, the whole window.
    const probe = this.executorOptions.probeRoots ?? defaultProbeRoots;
    // A cancel stops the wait (a silent drive takes up to the probe timeout).
    // Nothing is reachable then: no step starts after a cancel anyway, and
    // none may reach the synchronous policy call.
    // Review 2026-11-12 #87: the allowed folders are optional — one on a dead
    // NAS that no step uses gets a short wait instead of holding the run for
    // the full timeout. Not answering in time only narrows the allowlist.
    // Recorded destination folders of earlier runs that no step names (an
    // old USB drive replaced since) are optional too: retention only skips a
    // silent one, and as required folders they held every run for the full
    // deadline.
    const required = workflowFolderPaths(workflow);
    const recorded = this.recordedDestDirs(workflow).filter((d) => !required.includes(d));
    this.rootProbe = (await probeUnlessAborted(probe, required, signal, {
      optional: [...(this.configuredAllowedRoots ?? []), ...recorded],
    })) ?? { unreachable: [], isReachable: (): boolean => false };
    const reachable = this.rootProbe;
    this.allowedRoots = this.configuredAllowedRoots?.filter((root) => reachable.isReachable(root));
    const stepResults = new Map<string, StepResult>();
    // Map from step ID to list of output paths it produced
    const stepOutputs = new Map<string, string[]>();

    // Find root steps (no incoming edges)
    const join = buildJoinState(workflow);
    const rootSteps = workflow.steps.filter((s) => (join.remaining.get(s.id) ?? 0) === 0);
    for (const root of rootSteps) join.settled.add(root.id);

    const ctx: RunContext = {
      scanErrors: new Map(),
      partial: new Set(),
      written: new Map(),
      copied: new Map(),
      claims: new Map(),
      undoReserved: new Set(),
    };

    // Execute all roots and propagate through the DAG
    await this.executeSteps(
      rootSteps,
      workflow,
      stepResults,
      stepOutputs,
      runId,
      join,
      ctx,
      signal,
    );

    // CORE-10: a step the join never reached sits on (or behind) a cycle —
    // its incoming-edge counter can only reach zero after the step itself
    // has run. Before, such steps were simply absent from the results, so
    // `every(success)` held over the remainder and a fully cyclic workflow
    // (no root at all) was a green run that had done nothing. The workflow
    // routes refuse cycles at save time (`findWorkflowCycle`); this is the
    // backstop for rows stored before that check existed.
    for (const step of workflow.steps) {
      if (join.settled.has(step.id)) continue;
      const message =
        'Step never ran: it is part of a cycle in the workflow (a step that waits for itself). Remove the looping connection and save the workflow again.';
      stepResults.set(step.id, { stepId: step.id, success: false, error: message });
      this.emitStepLog(runId, step.id, message, 'error', 'WORKFLOW_CYCLE');
    }

    // Review 2026-11-12 #204: `[].every(...)` is true, so a workflow without
    // steps (a row stored before PATCH refused an empty list) was a green run
    // that had backed up nothing. The routes refuse it; this is the backstop.
    if (workflow.steps.length === 0) {
      this.emitStepLog(
        runId,
        '',
        'The workflow has no steps; nothing was backed up. Add steps and save it again.',
        'error',
        'WORKFLOW_EMPTY',
      );
    }

    const results = Array.from(stepResults.values());
    const success = results.length > 0 && results.every((r) => r.success);
    const partial = results.some((r) => r.partial === true);
    const finishedAt = Date.now();

    this.emitFinished({ workflowId: workflow.id, success, stepResults: results });

    // Emit run:summary
    if (runId) {
      // Gather aggregate stats from step outputs
      let filesScanned = 0;
      let filesCopied = 0;
      let bytesTransferred = 0;
      let throughputBytes = 0;
      let skipped = 0;
      const errorCount = results.filter((r) => !r.success).length;

      // Count outputs per step type for rough stats
      for (const step of workflow.steps) {
        const stepResult = stepResults.get(step.id);
        const outputCount = stepOutputs.get(step.id)?.length ?? 0;
        if (step.type === 'source') {
          filesScanned += outputCount;
        } else if (step.type === 'copy' || step.type === 'destination') {
          filesCopied += outputCount;
          throughputBytes += ctx.copied.get(step.id) ?? 0;
        } else if (step.type === 'backup') {
          // 0.10.4 §A.3: a backup step's single output is the artifact path —
          // counting outputs would report "1 file". What counts is how many
          // files went INTO the artifact, and how big it is.
          const written = ctx.written.get(step.id);
          if (written) {
            filesCopied += written.files;
            bytesTransferred += written.bytes;
            throughputBytes += written.sourceBytes;
          }
        } else if (step.type === 'move') {
          // Not counted in filesCopied (unchanged), but the bytes moved are
          // part of the run's throughput.
          throughputBytes += ctx.copied.get(step.id) ?? 0;
        } else if (step.type === 'filter') {
          // Files removed by filtering are "skipped"
          const inEdges = workflow.edges.filter((e) => e.to === step.id);
          let inputCount = 0;
          for (const edge of inEdges) {
            inputCount += stepOutputs.get(edge.from)?.length ?? 0;
          }
          skipped += Math.max(0, inputCount - outputCount);
        }
        // If step failed and had no result, skip timing
        if (!stepResult) continue;
      }

      const summaryStepResults: RunSummaryEvent['stepResults'] = [];
      for (const step of workflow.steps) {
        const sr = stepResults.get(step.id);
        if (!sr) continue;
        const timing = this.stepTimings.get(step.id);
        const durationMs = timing ? timing.end - timing.start : 0;
        summaryStepResults.push({
          stepId: step.id,
          stepType: step.type,
          status: sr.success ? 'success' : 'error',
          durationMs,
        });
      }

      this.emit('run:summary', {
        runId,
        workflowId: workflow.id,
        success,
        partial,
        durationMs: finishedAt - startedAt,
        filesScanned,
        filesCopied,
        bytesTransferred,
        throughputBytes,
        errors: errorCount,
        skipped,
        stepResults: summaryStepResults,
      } satisfies RunSummaryEvent);
    }

    return {
      workflowId: workflow.id,
      success,
      partial,
      stepResults: results,
      startedAt,
      finishedAt,
    };
  }

  /**
   * The destination folders the backup ledger recorded for this workflow —
   * the retention step dereferences each of them, and they need not match
   * any step config (a Sicherung moved to another drive keeps its old rows).
   * Only for a workflow with a retention step; a ledger that cannot be read
   * adds nothing (the step itself reports that).
   */
  /**
   * Review 2026-11-12 #85: before each attempt of `step`, ask again about the
   * drives of its folders that did not answer so far. A NAS that needs 40 s
   * to wake from hibernation misses the run's first 30 s probe; with the
   * verdict fixed for the whole run, every later step failed although the
   * drive had long answered.
   *
   * Asks on the thread pool, like the first probe, and stops waiting on a
   * cancel. Only drives this step needs are asked, so a dead drive of
   * another branch does not hold this step up. A drive that answers now is
   * reachable again, and the configured allowed folders on it are allowed
   * again — never more than the configured list.
   */
  private async refreshReachability(
    step: WorkflowStep,
    workflow: Workflow,
    runId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const current = this.rootProbe;
    if (current === undefined || current.unreachable.length === 0) return;
    const silent = this.stepFolderPaths(step, workflow).filter((p) => !current.isReachable(p));
    if (silent.length === 0) return;
    const volumes = new Set(silent.map((p) => volumeRootOf(p)));
    const allowedThere = (this.configuredAllowedRoots ?? []).filter((r) =>
      volumes.has(volumeRootOf(r)),
    );
    const probe = this.executorOptions.probeRoots ?? defaultProbeRoots;
    const fresh = await probeUnlessAborted(probe, [...silent, ...allowedThere], signal);
    if (fresh === undefined) return;
    const answers = (p: string): boolean => volumes.has(volumeRootOf(p)) && fresh.isReachable(p);
    const back = silent.filter(answers);
    if (back.length === 0) return;
    // Merged into the state as it is NOW: a parallel branch may have merged
    // another drive while this probe was waiting, and the snapshot taken
    // before it would mark that drive silent again.
    const latest = this.rootProbe ?? current;
    this.rootProbe = {
      unreachable: latest.unreachable.filter((v) => !answers(v)),
      isReachable: (p) => latest.isReachable(p) || answers(p),
    };
    const merged = this.rootProbe;
    this.allowedRoots = this.configuredAllowedRoots?.filter((root) => merged.isReachable(root));
    this.emitStepLog(
      runId,
      step.id,
      `The drive of ${[...new Set(back.map((p) => volumeRootOf(p)))].join(', ')} answers again`,
    );
  }

  /** Every folder `step` reads or writes: its own and its upstream steps' config paths. */
  private stepFolderPaths(step: WorkflowStep, workflow: Workflow): string[] {
    const cone = [step, ...this.collectUpstreamSteps(step.id, workflow)];
    const paths = workflowFolderPaths({ ...workflow, steps: cone });
    if (step.type === 'copy' || step.type === 'move') {
      const dest = this.resolveDestPath(step, workflow);
      if (dest) paths.push(dest);
    }
    if (step.type === 'retention') paths.push(...this.recordedDestDirs(workflow));
    return paths;
  }

  private recordedDestDirs(workflow: Workflow): string[] {
    if (!this.backupArtifacts || !workflow.steps.some((s) => s.type === 'retention')) return [];
    try {
      return [...new Set(this.backupArtifacts.listByWorkflow(workflow.id).map((r) => r.destDir))];
    } catch {
      return [];
    }
  }

  private async executeSteps(
    steps: WorkflowStep[],
    workflow: Workflow,
    results: Map<string, StepResult>,
    outputs: Map<string, string[]>,
    runId: string,
    join: JoinState,
    ctx: RunContext,
    signal?: AbortSignal,
  ): Promise<void> {
    // Execute steps in parallel within the same "level". allSettled, not
    // all: a branch that throws must not reject the run while a sibling
    // branch is still copying or packing — the service would close the run
    // and free the id under it (review 2026-11-12, follow-up to #11). The
    // first rejection is rethrown once every branch has settled.
    const settled = await Promise.allSettled(
      steps.map((step) =>
        this.executeStep(step, workflow, results, outputs, runId, join, ctx, signal),
      ),
    );
    const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async executeStep(
    step: WorkflowStep,
    workflow: Workflow,
    results: Map<string, StepResult>,
    outputs: Map<string, string[]>,
    runId: string,
    join: JoinState,
    ctx: RunContext,
    signal?: AbortSignal,
  ): Promise<void> {
    const stepStartTime = Date.now();
    this.stepTimings.set(step.id, { start: stepStartTime, end: stepStartTime });

    // A cancel (Stop button) or a shutdown landed while an earlier step was
    // running. Never START another step after that — a Sicherung whose cancel
    // still wrote its artifact is exactly the "reported one thing, did
    // another" behaviour this tool must not have. Recorded as a failure so
    // the DAG settles through `followEdges` instead of leaving successors
    // waiting, and so `on-success` edges (retention!) are not taken.
    if (isAborted(signal)) {
      const message = 'Step not started: the run was cancelled';
      results.set(step.id, { stepId: step.id, success: false, error: message });
      this.emitProgress({
        workflowId: workflow.id,
        stepId: step.id,
        stepType: step.type,
        status: 'failed',
        attempt: 0,
      });
      // Review 2026-11-12 #126: coded, so the run view shows the step as
      // cancelled, not as a step that failed on its own.
      this.emitStepLog(runId, step.id, message, 'warn', 'WORKFLOW_ABORTED');
      await this.followEdges(step.id, false, workflow, results, outputs, runId, join, ctx, signal);
      return;
    }

    // Emit step:started before the retry loop
    if (runId) {
      const stepIndex = workflow.steps.indexOf(step);
      this.emit('step:started', {
        runId,
        workflowId: workflow.id,
        stepId: step.id,
        stepType: step.type,
        stepIndex,
        totalSteps: workflow.steps.length,
      } satisfies StepStartedEvent);
    }

    // Collect input paths from predecessor steps.
    //
    // DE-DUPLICATED, order-preserving. Nested or duplicated sources — scanning
    // `/data` AND `/data/sub` — hand the successor the same absolute path
    // twice, and nothing downstream removed it: `groupFilesByRoot` dedupes
    // ROOTS but not FILES. The dated-folder writer then hit `EEXIST` from
    // `COPYFILE_EXCL` and failed the whole run, every attempt, while the ZIP
    // writer succeeded with the file stored twice. Deduping here rather than
    // inside the backup step because handing any step the same file twice is
    // wrong for the same reasons everywhere (a `copy` step copies it twice, a
    // `delete` step unlinks a path that is already gone).
    //
    // Collected inside the attempt's try (review 2026-11-12 #11): a throw here
    // settles THIS step through the normal failure path. Before, it escaped to
    // the predecessor's try, which re-marked an already finished source as
    // failed — or retried and rescanned it and reported a green run.

    let attempt = 0;
    const maxAttempts = step.retryCount + 1;
    // Set inside the try; the success path's edges are followed AFTER the
    // try/catch, so a throw from a downstream step can never land in this
    // step's catch and turn a finished step into a failed or repeated one.
    let succeeded = false;

    while (attempt < maxAttempts) {
      attempt++;
      // Findings of a failed earlier attempt must not leak into this one.
      ctx.partial.delete(step.id);
      ctx.scanErrors.delete(step.id);
      ctx.written.delete(step.id);
      ctx.copied.delete(step.id);
      this.emitProgress({
        workflowId: workflow.id,
        stepId: step.id,
        stepType: step.type,
        status: attempt === 1 ? 'started' : 'retrying',
        attempt,
      });

      try {
        // CORE-9: a cancel that landed during the retry delay must not start
        // another attempt. Thrown INTO the catch below so it settles exactly
        // like any other failed final attempt.
        if (isAborted(signal)) {
          throw new SyncVaultError('Step not retried: the run was cancelled', 'WORKFLOW_ABORTED');
        }
        await this.refreshReachability(step, workflow, runId, signal);
        if (isAborted(signal)) {
          throw new SyncVaultError('Step not started: the run was cancelled', 'WORKFLOW_ABORTED');
        }
        const inputPaths = collectInputPaths(workflow.edges, step.id, outputs);
        const outputPaths = await this.runStep(
          step,
          inputPaths,
          workflow,
          runId,
          results,
          ctx,
          signal,
        );
        outputs.set(step.id, outputPaths);
        results.set(step.id, {
          stepId: step.id,
          success: true,
          outputPaths,
          ...(ctx.partial.has(step.id) ? { partial: true } : {}),
        });
        this.stepTimings.set(step.id, { start: stepStartTime, end: Date.now() });

        this.emitProgress({
          workflowId: workflow.id,
          stepId: step.id,
          stepType: step.type,
          status: 'success',
          attempt,
        });

        // Emit step:completed with success
        if (runId) {
          this.emit('step:completed', {
            runId,
            stepId: step.id,
            status: 'success',
            durationMs: Date.now() - stepStartTime,
          } satisfies StepCompletedEvent);
        }

        succeeded = true;
        break;
      } catch (err) {
        // W2-8: ONE place where a failed step's error CODE reaches the live
        // log, for every step type and every attempt.
        //
        // `StepLogEvent.code` is what `step-log-codes.ts` turns into a
        // sentence in the user's own language — the message itself is
        // deliberately English and diagnostic, because it is also what lands
        // in `app-*.log`. Emitting per throw site meant only the four codes
        // whose throw sites remembered to call `emitStepLog(..., code)` could
        // ever be explained: a German user whose disk filled up got
        // `Could not write "…" into the backup: ENOSPC…` and nothing else,
        // for what is arguably the most important message in the feature.
        //
        // Here rather than in `runStep` so it also covers the throws that
        // happen before a step's own try block (a bad name template, a
        // destination outside the allowlist), and here rather than at the
        // throw sites so a code can never be added to the map and quietly
        // never fire.
        if (err instanceof SyncVaultError) {
          this.emitStepLog(runId, step.id, err.message, 'error', err.code);
        }
        // A failure whose cause is the configuration or the machine is
        // identical on the next attempt — see NON_RETRYABLE_ERROR_CODES.
        const nonRetryable = isNonRetryableError(err);
        // A cancelled run must not sit through `retryCount` x `retryDelayMs`
        // before it stops. Checked here rather than only before the sleep so
        // an abort raised BY the step (BackupAbortedError from the file loop)
        // ends the step on the spot too.
        const aborted = isAborted(signal);
        if (attempt >= maxAttempts || nonRetryable || aborted) {
          const error = err instanceof Error ? err.message : String(err);
          if (nonRetryable && !aborted && attempt < maxAttempts) {
            this.emitStepLog(
              runId,
              step.id,
              `Not retried — "${error}" cannot be fixed by trying again. Correct the step configuration (or the machine) and start the run once more.`,
              'error',
            );
          }
          results.set(step.id, { stepId: step.id, success: false, error });
          this.stepTimings.set(step.id, { start: stepStartTime, end: Date.now() });

          this.emitProgress({
            workflowId: workflow.id,
            stepId: step.id,
            stepType: step.type,
            status: 'failed',
            attempt,
          });

          // Emit step:completed with error
          if (runId) {
            this.emit('step:completed', {
              runId,
              stepId: step.id,
              status: 'error',
              durationMs: Date.now() - stepStartTime,
              error,
              ...(err instanceof SyncVaultError ? { code: err.code } : {}),
            } satisfies StepCompletedEvent);
          }

          // Follow outgoing edges on failure
          await this.followEdges(
            step.id,
            false,
            workflow,
            results,
            outputs,
            runId,
            join,
            ctx,
            signal,
          );
          return;
        }

        // Wait before retrying. CORE-9: abortable — a Stop pressed during a
        // ten-minute retry delay used to be noticed only after it, and the
        // attempt check at the top of the loop now settles the step.
        await sleep(step.retryDelayMs, signal);
      }
    }

    // Follow outgoing edges on success — outside the try, see `succeeded`.
    if (succeeded) {
      await this.followEdges(step.id, true, workflow, results, outputs, runId, join, ctx, signal);
    }
  }

  private async followEdges(
    fromStepId: string,
    success: boolean,
    workflow: Workflow,
    results: Map<string, StepResult>,
    outputs: Map<string, string[]>,
    runId: string,
    join: JoinState,
    ctx: RunContext,
    signal?: AbortSignal,
  ): Promise<void> {
    const nextSteps = this.resolveOutgoingEdges(workflow, join, fromStepId, success);
    if (nextSteps.length > 0) {
      await this.executeSteps(nextSteps, workflow, results, outputs, runId, join, ctx, signal);
    }
  }

  /**
   * Resolve every outgoing edge of `fromStepId` and return the steps that
   * became ready to run because of it.
   *
   * Fully synchronous on purpose. JavaScript runs it to completion without
   * interleaving, so the decrement-and-test below is atomic with respect to
   * the other predecessors' completions — which is precisely the property
   * that stops two predecessors from both starting the same successor.
   */
  private resolveOutgoingEdges(
    workflow: Workflow,
    join: JoinState,
    fromStepId: string,
    success: boolean,
  ): WorkflowStep[] {
    const ready: WorkflowStep[] = [];
    // Steps that settled with no satisfied incoming edge. Their own outgoing
    // edges still have to be resolved (as not-taken) or everything downstream
    // would wait for a predecessor that is never going to report.
    const skippedQueue: string[] = [];

    const resolveFrom = (from: string, fromSucceeded: boolean, fromSkipped: boolean): void => {
      for (const edge of workflow.edges) {
        if (edge.from !== from) continue;
        const target = workflow.steps.find((s) => s.id === edge.to);
        if (target === undefined) continue;

        const taken = !fromSkipped && edgeIsSatisfied(edge, fromSucceeded);
        const left = (join.remaining.get(target.id) ?? 0) - 1;
        join.remaining.set(target.id, left);
        if (taken) join.activated.add(target.id);

        // Still waiting for another predecessor — or already dealt with
        // (a duplicate edge, or a cycle that drove the counter negative).
        if (left > 0 || join.settled.has(target.id)) continue;

        join.settled.add(target.id);
        if (join.activated.has(target.id)) ready.push(target);
        else skippedQueue.push(target.id);
      }
    };

    resolveFrom(fromStepId, success, false);
    // Each step is queued at most once (guarded by `join.settled`), so this
    // terminates even for a malformed graph containing a cycle.
    for (;;) {
      const skipped = skippedQueue.shift();
      if (skipped === undefined) break;
      resolveFrom(skipped, false, true);
    }

    return ready;
  }

  // ── Path-policy helpers ───────────────────────────────────────────────────

  /** Validate a single path against the allowedRoots policy. */
  private safe(p: string): string {
    // A path on a drive that did not answer never reaches the synchronous
    // realpath (review 2026-11-12 #0). Thrown, so the step fails loudly with
    // its code — never a quiet "0 files".
    if (this.rootProbe !== undefined && !this.rootProbe.isReachable(p)) {
      throw new RootUnreachableError(volumeRootOf(p));
    }
    return this.policy.resolveSafePath(p, { allowedRoots: this.allowedRoots });
  }

  /**
   * Review 2026-11-12 #2 (workflow half): {@link safe} for a file a copy /
   * move / destination step READS. `resolveSafePath` follows links, so a
   * source folder swapped for a link after the scan used to hand the copy a
   * canonical path outside the job. A file inside one of `roots` (the step's
   * source roots, canonical like the walk's paths) goes through `resolveSafeReadPath`
   * instead: parent resolved, a link at the leaf refused, the result required
   * inside that root. Anything else (another step's product) as before.
   */
  private safeRead(p: string, roots: readonly string[]): string {
    const root = deepestContainingRoot(p, roots);
    if (root === undefined) return this.safe(p);
    if (this.rootProbe !== undefined && !this.rootProbe.isReachable(p)) {
      throw new RootUnreachableError(volumeRootOf(p));
    }
    return this.policy.resolveSafeReadPath(p, { allowedRoots: this.allowedRoots, root });
  }

  /**
   * Validate an array of paths against the allowedRoots policy, yielding to
   * the event loop every
   * {@link PATH_VALIDATION_BATCH} paths.
   *
   * L12. `resolveSafePath` is SYNCHRONOUS — it calls `fs.realpathSync.native`
   * on every path, because dereferencing symlinks is the security boundary
   * (SEC-M4) and there is no async variant that could be trusted to behave
   * identically. A six-figure `backup` step therefore froze the whole
   * process: the HTTP server, the WebSocket, the cron scheduler and every
   * other job waited for the entire list.
   *
   * The validation itself is DELIBERATELY unchanged — same function, same
   * checks, same order, so the boundary is exactly as strong as before. What
   * changes is only that the main thread is handed back between batches, so
   * a health check answers and a Stop is noticed while a 200 000-file source
   * is being validated. Total CPU is identical; the wall-clock cost is one
   * macrotask per batch.
   *
   * Review 2026-11-12 #7: for a step's INPUT files, a file the policy
   * refuses is left out instead of failing the step: a Sicherung of a whole
   * profile lists the app's own data folder (and `.ssh`), and the first such
   * file used to fail the step — retried, then no backup at all, every run.
   *
   * Never silent. The app's own data folders are left out by design (a live
   * database cannot be backed up consistently anyway): one info line names
   * them. Anything else is a Warning — the paths go to `scanErrors`, the step
   * is partial, one warn line names the first few. A step with NOTHING left
   * throws the first refusal, as before, instead of going green on nothing.
   */
  private async safeInputsYielding(
    paths: string[],
    runId: string,
    step: WorkflowStep,
    ctx: RunContext,
    readRoots?: readonly string[],
  ): Promise<string[]> {
    const { ok, refused } = await partitionPathsYielding(paths, (p) =>
      readRoots === undefined ? this.safe(p) : this.safeRead(p, readRoots),
    );
    if (refused.length === 0) return ok;
    const first = refused[0];
    if (ok.length === 0 && first !== undefined) {
      throw first.code === 'PATH_TRAVERSAL'
        ? new PathTraversalError(first.message)
        : new PathNotAllowedError(first.message);
    }
    const own = refused.filter((r) => isOwnAppDataPath(r.path));
    const other = refused.filter((r) => !isOwnAppDataPath(r.path));
    if (own.length > 0) {
      const folders = [...new Set(own.map((r) => path.dirname(r.path)))];
      const shown = folders.slice(0, 3).join('; ');
      const more = folders.length > 3 ? ` (and ${folders.length - 3} more)` : '';
      this.emitStepLog(
        runId,
        step.id,
        `${own.length} file(s) in SyncVault's own data folder were left out by design: ${shown}${more}`,
      );
    }
    if (other.length > 0) {
      const described = other.map(
        (r) =>
          `${r.path} (${r.code === 'PATH_TRAVERSAL' ? 'unsupported name' : isLinkRefusal(r.message) ? 'reached through a link' : 'protected location'} — not copied)`,
      );
      const shown = described.slice(0, 3).join('; ');
      const more = described.length > 3 ? ` (and ${described.length - 3} more)` : '';
      ctx.scanErrors.set(step.id, [...(ctx.scanErrors.get(step.id) ?? []), ...described]);
      ctx.partial.add(step.id);
      this.emitStepLog(
        runId,
        step.id,
        other.some((r) => isLinkRefusal(r.message))
          ? `${other.length} file(s) are in a protected location, have a name Windows cannot use or were reached through a link put in place after the scan, and were left out: ${shown}${more}`
          : `${other.length} file(s) are in a protected location or have a name Windows cannot use, and were left out: ${shown}${more}`,
        'warn',
      );
    }
    return ok;
  }

  /**
   * Validate paths that are about to be DELETED. `safe()` dereferences the
   * leaf, so a listed file swapped for a symlink between listing and
   * deleting made `unlink` remove the file the link points to — one the
   * workflow never listed. `resolveSafeWritePath` resolves the parent only
   * and refuses a link leaf; `unlink` itself never follows links, so a link
   * planted after this check removes only the link.
   */
  private async safeDeleteTargetsYielding(paths: string[]): Promise<string[]> {
    // Review N2: the roots' components are walked again before every delete
    // batch (the run policy walks them once otherwise).
    this.policy.refreshRootWalks();
    return validatePathsYielding(paths, (p) =>
      this.policy.resolveSafeWritePath(p, { allowedRoots: this.allowedRoots }),
    );
  }

  /**
   * Audit A-1, second half (M3): validate a destination, create it, and
   * validate it AGAIN.
   *
   * `resolveSafePath` canonicalises by realpath-ing the longest EXISTING
   * ancestor, so on a first run into a destination that does not exist yet
   * the final component is LEXICAL. An attacker who plants a directory
   * junction there between `this.safe()` and the recursive `mkdir` gets the
   * `mkdir` to succeed ON the junction and every byte of the step written
   * through it, outside the allowlist — as SYSTEM, in Windows Service mode.
   *
   * Creating the directory HERE also closes the same window inside
   * `copyFiles`, `packEntries` and `createBackup`: their own
   * `mkdir(..., { recursive: true })` is a no-op by the time they run, so
   * there is no second, unguarded creation.
   */
  private async safeDestDir(destPath: string): Promise<string> {
    return mkdirAndReverify(destPath, {
      resolve: (p) => this.safe(p),
      mkdir: async (p) => {
        await fs.mkdir(p, { recursive: true });
      },
    });
  }

  /**
   * Refuse a copy / move / destination step whose target lies inside (or is)
   * one of the `source` folders feeding it — see
   * {@link CopyDestInsideSourceError}. Runs BEFORE `safeDestDir`, so not even
   * the target folder is created.
   *
   * Compares CANONICAL paths: the save route runs the same check lexically,
   * and a source reached through a link or junction is only caught here. A
   * source that no longer passes the path policy is left out — its own step
   * fails on it anyway.
   */
  private assertDestOutsideSources(step: WorkflowStep, workflow: Workflow, destPath: string): void {
    const dest = this.safe(destPath);
    const sources: string[] = [];
    for (const root of this.resolveSourceRoots(step, workflow)) {
      try {
        sources.push(this.safe(root));
      } catch {
        // Not ours to judge — the source step reports the policy violation.
      }
    }
    // `isPathWithinRoot`, not the lexical `findNestedBackupPaths` on the
    // canonical paths: the policy keeps a mapped drive's letter, and two
    // letters on one share only meet in the dereferenced form.
    const conflict = sources.find((source) => isPathWithinRoot(dest, source));
    if (conflict !== undefined) {
      throw new CopyDestInsideSourceError(step.type, dest, conflict);
    }
  }

  /**
   * Resolve destination path for an action step by looking at the successor
   * destination node in the DAG.  Falls back to the step's own `destPath` config
   * for backward compatibility with older workflows.
   */
  private resolveDestPath(step: WorkflowStep, workflow: Workflow): string {
    // 1. Check step's own config (legacy / migration). A pack step's schema
    // field is `destDir` (review 2026-11-12 #11: it was accepted, never read).
    const own =
      cfgStr(step.config['destPath']) ||
      (step.type === 'pack' ? cfgStr(step.config['destDir']) : '');
    if (own) return own;

    // 2. Walk outgoing edges to find a successor destination step
    const outEdges = workflow.edges.filter((e) => e.from === step.id);
    for (const edge of outEdges) {
      const successor = workflow.steps.find((s) => s.id === edge.to);
      if (successor && successor.type === 'destination') {
        const destPath = cfgStr(successor.config['path']);
        if (destPath) return destPath;
      }
    }

    return '';
  }

  /**
   * Every step that can reach `stepId`, in breadth-first order, nearest first.
   *
   * Walks the whole upstream cone rather than the direct predecessors, and
   * does NOT stop at a particular step type. That generality is the point:
   * the previous direct-predecessors-only version broke the moment a step was
   * inserted between the sources and their consumer, and any list of
   * "pass-through" step types would have had to be extended by hand every
   * time a new step type appeared — the same hand-maintained-list failure
   * mode that has already produced three separate defects in this feature.
   *
   * Deterministic: `workflow.edges` order decides sibling order, and the
   * `seen` set makes a cycle or a diamond terminate after one visit each.
   */
  private collectUpstreamSteps(stepId: string, workflow: Workflow): WorkflowStep[] {
    // L12: O(V*E), and called twice per `backup` step (`resolveSourceRoots`
    // and the R38 upstream-failure check) plus once per `filter`. The cone
    // cannot change during one `execute`, so it is computed once per
    // (workflow, step) and reused. The cache is cleared at the start of every
    // `execute`, so an edited workflow is never answered from a stale cone.
    const cacheKey = `${workflow.id} ${stepId}`;
    const cached = this.upstreamCache.get(cacheKey);
    if (cached) return cached;

    const byId = new Map(workflow.steps.map((s) => [s.id, s]));
    const seen = new Set<string>([stepId]);
    const queue: string[] = [stepId];
    const upstream: WorkflowStep[] = [];
    for (;;) {
      const current = queue.shift();
      if (current === undefined) break;
      for (const edge of workflow.edges) {
        if (edge.to !== current) continue;
        if (seen.has(edge.from)) continue;
        seen.add(edge.from);
        const predecessor = byId.get(edge.from);
        if (predecessor === undefined) continue;
        upstream.push(predecessor);
        queue.push(predecessor.id);
      }
    }
    this.upstreamCache.set(cacheKey, upstream);
    return upstream;
  }

  /**
   * Paths of the `source` steps feeding this step. `createBackup` needs them
   * to reconstruct the per-source folder level, which the flat `inputPaths`
   * list alone cannot express.
   *
   * TRANSITIVE, and it has to be. A Sicherung with one include/exclude
   * pattern compiles to `source-N → filter-1 → backup-1`, so the backup's
   * only direct predecessor is the filter. Reading direct predecessors only
   * returned `[]`, `groupFilesByRoot` then parked every file in the
   * unassigned bucket under its bare basename, and a ZIP holding
   * `2024/Q1/report.pdf` and `2025/report.pdf` collapsed to a single
   * `report.pdf` on extraction — a green run that had silently lost a file.
   */
  private resolveSourceRoots(step: WorkflowStep, workflow: Workflow): string[] {
    const roots: string[] = [];
    for (const predecessor of this.collectUpstreamSteps(step.id, workflow)) {
      if (predecessor.type !== 'source') continue;
      const p = cfgStr(predecessor.config['path'] ?? predecessor.config['localPath']);
      if (p) roots.push(p);
    }
    return roots;
  }

  /**
   * Options every tree-preserving copy runs with (CORE-7): idempotent reruns,
   * cancel at file boundaries, and every computed target re-validated by the
   * WRITE-path policy pinned to the step's destination — before and after its
   * parent folders are created. Preserving the source tree makes the target a
   * function of folder names an attacker with write access to the source can
   * choose, and of whatever already sits inside the destination.
   */
  private copyOptions(
    step: WorkflowStep,
    signal: AbortSignal | undefined,
    ctx: RunContext,
    progress?: CopyStepProgress,
    report?: ConflictReport,
    undo?: { runId: string; destRoot: string },
  ): CopyOptions {
    // Review 2026-11-12 #69: the step's conflict setting. Absent (every
    // workflow saved before it existed) means `overwrite-if-newer`: a file
    // edited in the source since the last run is brought up to date instead
    // of failing every rerun with EEXIST, while a destination file NEWER than
    // the source — someone else's edit — still fails loudly.
    const conflict = step.config['conflictResolution'];
    const onFileKept =
      report && ((_src: string, dest: string): void => void report.kept.push(dest));
    const onFileReplaced =
      report && ((_src: string, dest: string): void => void report.replaced.push(dest));
    const policy: CopyOptions =
      conflict === 'overwrite'
        ? { overwrite: true, ...(onFileReplaced === undefined ? {} : { onFileReplaced }) }
        : conflict === 'skip'
          ? { skipExisting: true, ...(onFileKept === undefined ? {} : { onFileKept }) }
          : { overwriteIfNewer: true, ...(onFileReplaced === undefined ? {} : { onFileReplaced }) };
    const backupBeforeReplace =
      undo === undefined ? undefined : this.undoBackupHook(undo.runId, undo.destRoot, ctx);
    // Review 2026-11-12 #100: once per step, never per file, and never a
    // failure — the copies are right, only every later run reads them twice.
    let timesWarned = false;
    const onTimesNotPreserved = (dest: string, err: unknown): void => {
      if (timesWarned || undo === undefined) return;
      timesWarned = true;
      this.emitStepLog(
        undo.runId,
        step.id,
        `The destination does not accept file times (${errnoCode(err) ?? (err instanceof Error ? err.message : String(err))}, first: ${dest}); unchanged files are compared by content on every run, which is slower`,
        'warn',
      );
    };
    return {
      onTimesNotPreserved,
      ...(progress === undefined ? {} : progress.hooks()),
      ...policy,
      ...(backupBeforeReplace === undefined ? {} : { backupBeforeReplace }),
      skipIdentical: true,
      // Staging names carry the run id, so the service's live start-up sweep
      // recognises this run's temps as active (security follow-up).
      ...(undo === undefined ? {} : { tempId: undo.runId }),
      resolveTarget: (target, root) =>
        this.policy.resolveSafeWritePath(target, { allowedRoots: this.allowedRoots, root }),
      // #2: the read side gets the same rules, against the root it is read from.
      resolveSource: (src, root) =>
        this.policy.resolveSafeReadPath(src, { allowedRoots: this.allowedRoots, root }),
      onTempLeftBehind: (tmp) => {
        try {
          this.emit('temp:left-behind', { stepId: step.id, path: tmp });
        } catch {
          // Reporting only: a throwing listener never fails the copy.
        }
      },
      claimTarget: (src, target) => {
        const key = foldForFs(target);
        const first = ctx.claims.get(key);
        if (first !== undefined && foldForFs(first) !== foldForFs(src)) {
          throw new CopyTargetCollisionError(target, first, src);
        }
        ctx.claims.set(key, src);
      },
      ...(signal === undefined ? {} : { signal }),
    };
  }

  /** A step's conflict report; #46: whether replaced files reach the trash. */
  private conflictReport(runId: string): ConflictReport {
    return {
      kept: [],
      replaced: [],
      undoTrash: this.executorOptions.undoDir !== undefined && runId !== '',
    };
  }

  /**
   * Review 2026-11-12 #46: before a copy / move / destination step replaces
   * `dest`, move the previous version into `<undoDir>/<runId>/<path below the
   * step's destination>` — the canonical target `resolveSafeWritePath` gave
   * the copy, never raw input — and announce it the moment it is there
   * (`undo-backup-moved`, ENG-6: the service writes the undo row in that
   * listener). The cross-volume move never follows a link (the undo trash
   * is on C:, the destination often on a NAS). Returns how to put it back
   * when the replace then fails (`undo-backup-restored` voids the row).
   * A destination that is not a regular file is left to the replace, which
   * fails on it as before.
   */
  private undoBackupHook(
    runId: string,
    destRoot: string,
    ctx: RunContext,
  ): CopyOptions['backupBeforeReplace'] {
    const undoDir = this.executorOptions.undoDir;
    if (undoDir === undefined || runId === '') return undefined;
    const moveOps: MoveFileOps = {
      rename: (from, to) => fs.rename(from, to),
      copyNoFollow: (from, to) => copyFileNoFollow(from, to),
      unlink: (p) => fs.unlink(p),
    };
    return async (dest) => {
      const before = await fs.lstat(dest).catch(() => null);
      if (before === null || !before.isFile()) return undefined;
      const rel = path.relative(destRoot, dest);
      const below = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
      const backupPath = await reserveFreePath(
        path.join(undoDir, runId, below ? rel : path.basename(dest)),
        ctx.undoReserved,
        foldForFs,
      );
      await fs.mkdir(path.dirname(backupPath), { recursive: true });
      await moveFileAcrossVolumes(dest, backupPath, moveOps);
      // Review 2026-11-12 #95: the lstat above and the move are two steps; a
      // link swapped in between must not stay in the service's undo trash.
      const moved = await fs.lstat(backupPath);
      if (moved.isSymbolicLink() || !moved.isFile()) {
        try {
          await fs.rename(backupPath, dest);
        } catch {
          // rm without `recursive` removes a link itself, never its target.
          await fs.rm(backupPath, { force: true }).catch(() => undefined);
        }
        throw new SyncVaultError(
          `Refusing to keep "${dest}" in the undo trash: it is not a regular file`,
          'COPY_UNDO_NOT_A_FILE',
          { path: dest },
        );
      }
      this.emit('undo-backup-moved', {
        runId,
        originalPath: dest,
        backupPath,
        action: 'overwrite',
        size: before.size,
      });
      return async () => {
        await moveFileAcrossVolumes(backupPath, dest, moveOps);
        this.emit('undo-backup-restored', { backupPath });
      };
    };
  }

  /**
   * Review 2026-11-12 #6 (owner decision R3 #6): what a `delete-condition`
   * step does with a matched file when the undo trash is configured — move
   * it to `<undoDir>/<runId>/<path below its source root>` and announce it
   * as `undo-backup-moved` with `action: 'delete'`, the moment it is there,
   * so the service writes the undo row (ENG-6). `path` is the canonical
   * write-policy result, never raw input. A link or a non-file is refused,
   * which the step reports as a failed deletion.
   */
  private undoDeleteHook(
    runId: string,
    step: WorkflowStep,
    workflow: Workflow,
    ctx: RunContext,
  ): ((filePath: string) => Promise<void>) | undefined {
    const undoDir = this.executorOptions.undoDir;
    if (undoDir === undefined || runId === '') return undefined;
    const roots = this.resolveRelativeRoots(step, workflow);
    const moveOps: MoveFileOps = {
      rename: (from, to) => fs.rename(from, to),
      copyNoFollow: (from, to) => copyFileNoFollow(from, to),
      unlink: (p) => fs.unlink(p),
    };
    return async (filePath) => {
      const before = await fs.lstat(filePath);
      if (!before.isFile()) {
        throw new SyncVaultError(
          `Refusing to delete "${filePath}": it is not a regular file`,
          'COPY_UNDO_NOT_A_FILE',
          { path: filePath },
        );
      }
      const backupPath = await reserveFreePath(
        path.join(undoDir, runId, relativeToDeepestRoot(filePath, roots)),
        ctx.undoReserved,
        foldForFs,
      );
      await fs.mkdir(path.dirname(backupPath), { recursive: true });
      await moveFileAcrossVolumes(filePath, backupPath, moveOps);
      const moved = await fs.lstat(backupPath);
      if (moved.isSymbolicLink() || !moved.isFile()) {
        try {
          await fs.rename(backupPath, filePath);
        } catch {
          // rm without `recursive` removes a link itself, never its target.
          await fs.rm(backupPath, { force: true }).catch(() => undefined);
        }
        throw new SyncVaultError(
          `Refusing to keep "${filePath}" in the undo trash: it is not a regular file`,
          'COPY_UNDO_NOT_A_FILE',
          { path: filePath },
        );
      }
      this.emit('undo-backup-moved', {
        runId,
        originalPath: filePath,
        backupPath,
        action: 'delete',
        size: before.size,
      });
    };
  }

  /**
   * Review 2026-11-12 #69: refuse a delete / delete-condition step fed by the
   * output of a copy, move, pack, backup or destination step — it would
   * delete the copies or the archive just made. Before the first deletion.
   */
  private assertNotDeletingStepOutput(step: WorkflowStep, workflow: Workflow): void {
    const producer = deleteFedByStepOutput(step.id, workflow.steps, workflow.edges);
    if (producer !== undefined) throw new DeleteStepOutputError(step.id, producer);
  }

  /** The roots a filter step's patterns are relative to (see the filter case). */
  private filterMatchRoots(step: WorkflowStep, workflow: Workflow): string[] {
    return this.resolveSourceRoots(step, workflow).flatMap((r) => {
      const lexical = path.resolve(r);
      try {
        const canonical = this.safe(r);
        return canonical === lexical ? [canonical] : [canonical, lexical];
      } catch {
        return [lexical];
      }
    });
  }

  /**
   * Review 2026-11-12 #5: a test for the source walk — true for a folder that
   * EVERY step fed directly by `source` excludes as a whole, judged exactly
   * as the filter step judges a file below it (`PathPatternMatcher` matches
   * the folder or an ancestor, so every file below is dropped anyway).
   * `undefined` — walk everything — as soon as one branch is not a filter
   * with an exclude: that branch would otherwise silently lose files.
   */
  private excludedEverywhere(
    source: WorkflowStep,
    workflow: Workflow,
  ): ((folder: string) => boolean) | undefined {
    const out = workflow.edges.filter((e) => e.from === source.id);
    if (out.length === 0) return undefined;
    const tests: Array<(folder: string) => boolean> = [];
    for (const edge of out) {
      const next = workflow.steps.find((s) => s.id === edge.to);
      if (next?.type !== 'filter') return undefined;
      const patterns = cfgStr(next.config['exclude'])
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      if (patterns.length === 0) return undefined;
      const matcher = new PathPatternMatcher(patterns);
      // `<dir>/**` drops every file below a folder matching `<dir>`; minimatch
      // does not match the folder itself against it, so the folder part is
      // asked on its own — anchored as written (no basename matching, which
      // would reach same-named folders the filter keeps).
      const folderParts = patterns
        .map((p) => wholeDirectoryExclude(p))
        .filter((p): p is string => p !== undefined)
        .map((p) => new Minimatch(p, { dot: true, nocase: true }));
      const roots = this.filterMatchRoots(next, workflow);
      tests.push((folder) => {
        const rel = relativeToRoot(folder, roots);
        if (matcher.matches(rel)) return true;
        const segments = rel.split('/');
        for (let i = segments.length; i > 0; i--) {
          const candidate = segments.slice(0, i).join('/');
          if (folderParts.some((m) => m.match(candidate))) return true;
        }
        return false;
      });
    }
    return (folder) => tests.every((test) => test(folder));
  }

  /** Progress reporter for a copy / move / destination step. */
  private copyProgress(
    runId: string,
    stepId: string,
    filesTotal: number,
    ctx: RunContext,
  ): CopyStepProgress {
    return new CopyStepProgress(
      filesTotal,
      (sample) => {
        if (!runId) return;
        this.emitStepProgress({ runId, stepId, ...sample } satisfies StepProgressEvent);
      },
      (bytes) => ctx.copied.set(stepId, bytes),
    );
  }

  /**
   * The copy / destination steps' file loop: per-file failures do not hold
   * the other files hostage, but they fail the step once every file has been
   * tried — never a green step over files that are not there.
   */
  private async copyStepFiles(
    safeInputs: string[],
    safeDest: string,
    step: WorkflowStep,
    workflow: Workflow,
    signal: AbortSignal | undefined,
    progress: CopyStepProgress,
    runId: string,
    ctx: RunContext,
  ): Promise<string[]> {
    const failures: Array<{ path: string; message: string }> = [];
    const report = this.conflictReport(runId);
    try {
      const result = await copyFiles(
        safeInputs,
        safeDest,
        this.resolveRelativeRoots(step, workflow),
        {
          ...this.copyOptions(step, signal, ctx, progress, report, { runId, destRoot: safeDest }),
          onFileError: (file, err) => {
            failures.push({
              path: file,
              message: err instanceof Error ? err.message : String(err),
            });
          },
        },
      );
      if (failures.length > 0) throw new CopyFailedError(failures);
      progress.finish(result.length);
      return result;
    } finally {
      this.reportConflicts(runId, step.id, report);
    }
  }

  /**
   * One warning for the destination files a `skip` conflict setting left in
   * place (review 2026-11-12 #69) — O(1) lines however many there were, with
   * a short sample, so the run log says the destination may be older than
   * the source — and one line for the files an overwrite replaced.
   */
  private reportConflicts(runId: string, stepId: string, report: ConflictReport): void {
    const sample = (files: readonly string[]): string =>
      files.slice(0, 3).join('; ') + (files.length > 3 ? ` (and ${files.length - 3} more)` : '');
    if (report.kept.length > 0) {
      this.emitStepLog(
        runId,
        stepId,
        `Left ${report.kept.length} existing file(s) in the destination unchanged (setting: skip existing files): ${sample(report.kept)}`,
        'warn',
      );
    }
    // One line however many files. #46: with the undo trash, an older
    // destination file brought up to date is the normal case (info) and the
    // previous version is on the Undo page; without it nothing of the
    // previous version is left, and that is a warning.
    if (report.replaced.length > 0) {
      if (report.undoTrash) {
        this.emitStepLog(
          runId,
          stepId,
          `Replaced ${report.replaced.length} existing file(s) in the destination; the previous versions can be restored on the Undo page: ${sample(report.replaced)}`,
        );
      } else {
        this.emitStepLog(
          runId,
          stepId,
          `Replaced ${report.replaced.length} existing file(s) in the destination; no copy of the previous version was kept: ${sample(report.replaced)}`,
          'warn',
        );
      }
    }
  }

  /**
   * Folders the inputs of a copy / move / destination step are RELATIVE TO
   * (CORE-7): the upstream `source` folders plus the folders upstream
   * copy / move / destination steps wrote into.
   *
   * Without them `copyFiles` flattened every tree to basenames — `a/x.txt`
   * and `b/x.txt` collided with `EEXIST`, and a `destination` step fed by a
   * `copy` step lost the folder structure the copy had just reproduced. The
   * write-side folders are what let a file that a `copy` step put into
   * `D/a/x.txt` map back onto itself when a `destination: D` step follows,
   * instead of onto `D/x.txt`.
   *
   * Canonical, like the inputs they are compared with. A root that no longer
   * passes the path policy is left out — its files then fall back to their
   * basename, which can only make a collision LOUDER, never write elsewhere.
   */
  private resolveRelativeRoots(step: WorkflowStep, workflow: Workflow): string[] {
    const roots: string[] = [];
    for (const p of this.configuredRelativeRoots(step, workflow)) {
      try {
        roots.push(this.safe(p));
      } catch {
        // See above: dropping a root can only flatten, never redirect.
      }
    }
    return roots;
  }

  /**
   * The roots of {@link resolveRelativeRoots} as configured, not resolved.
   * NOT the form the source walk's paths start with — the walk lists the
   * canonical form (`this.safe(sourcePath)`), so #2's read check matches
   * against {@link resolveRelativeRoots}: a configured root through a link,
   * a subst drive or an 8.3 name would match nothing and fall back to the
   * link-following check.
   */
  private configuredRelativeRoots(step: WorkflowStep, workflow: Workflow): string[] {
    const roots: string[] = [];
    for (const predecessor of this.collectUpstreamSteps(step.id, workflow)) {
      let p = '';
      if (predecessor.type === 'source') {
        p = cfgStr(predecessor.config['path'] ?? predecessor.config['localPath']);
      } else if (predecessor.type === 'destination') {
        p = cfgStr(predecessor.config['path']);
      } else if (predecessor.type === 'copy' || predecessor.type === 'move') {
        p = this.resolveDestPath(predecessor, workflow);
      }
      if (p) roots.push(p);
    }
    return roots;
  }

  /**
   * Emit a step:log event.
   *
   * `code` is the `SyncVaultError.code` for failures the UI can explain in the
   * user's language (see `StepLogEvent.code`). Omit it for ordinary progress
   * lines — an event without a code renders exactly as it always did.
   *
   * L13: every caller interpolates a filesystem path, and `warn`/`error`
   * lines are persisted to `app-*.log`. A POSIX filename may contain a
   * newline, so a crafted name injected arbitrary lines into that file —
   * inventing whole log entries with any level, timestamp and message the
   * attacker chose. `escapeForLog` folds every control character to a visible
   * escape, so one event is always exactly one line.
   */
  /** Steps whose progress listener already failed once (warned once). */
  private readonly progressListenerFailed = new Set<string>();

  /**
   * `step:progress` is display-only, and it fires from inside the copy hooks
   * (`onFileCopied` runs after the rename): a throwing listener must never
   * mark a file that landed as failed, nor fail the step. Logged once per
   * step, never rethrown.
   */
  private emitStepProgress(event: StepProgressEvent): void {
    try {
      this.emit('step:progress', event);
    } catch (err) {
      const key = `${event.runId}\u0000${event.stepId}`;
      if (this.progressListenerFailed.has(key)) return;
      this.progressListenerFailed.add(key);
      const detail = err instanceof Error ? err.message : String(err);
      try {
        this.emitStepLog(
          event.runId,
          event.stepId,
          `A progress listener failed (display only, the step goes on): ${detail}`,
          'warn',
        );
      } catch {
        // A step:log listener that throws too has nowhere left to report to;
        // the copy itself must still go on.
      }
    }
  }

  private emitStepLog(
    runId: string,
    stepId: string,
    message: string,
    level: 'info' | 'warn' | 'error' = 'info',
    code?: string,
  ): void {
    if (!runId) return;
    this.emit('step:log', {
      runId,
      stepId,
      timestamp: Date.now(),
      message: escapeForLog(message),
      level,
      ...(code === undefined ? {} : { code }),
    } satisfies StepLogEvent);
  }

  private async runStep(
    step: WorkflowStep,
    inputPaths: string[],
    workflow: Workflow,
    runId: string,
    results: Map<string, StepResult>,
    ctx: RunContext,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const cfg = step.config;

    switch (step.type) {
      case 'source': {
        const sourcePath = cfgStr(cfg['path'] ?? cfg['localPath']);
        if (!sourcePath) return [];
        // SEC-C2: validate source path before any I/O
        const safeSourcePath = this.safe(sourcePath);
        this.emitStepLog(runId, step.id, `Scanning source directory: ${safeSourcePath}`);
        // `scanDirectory` swallows EVERYTHING and returns []. An unmounted
        // drive, a renamed folder and an EACCES on the folder itself all used
        // to read as "found 0 file(s)" at `info` level — and the backup step
        // then took its quiet "nothing to back up" branch, marking the step a
        // success. A nightly Sicherung stopped producing backups and said so
        // nowhere. Fixed HERE and not inside `scanDirectory`, which has other
        // callers whose contract genuinely is "best effort".
        // The failure is announced with its code by `executeStep`'s single
        // catch, so this only has to throw.
        await assertDirectoryListable(safeSourcePath);
        // CORE-2: a per-folder walk. The previous `readdir(recursive)` rejected
        // OUTRIGHT when any one subfolder was unreadable, the catch returned
        // [], and a Sicherung of a tree with a single locked folder backed up
        // nothing — then took the "empty source" branch and went green, and
        // the retention step behind it pruned the last good backups.
        // Review 2026-11-12 #5: a folder every branch out of this source
        // excludes is not walked — `System Volume Information`, another
        // user's `$RECYCLE.BIN\S-1-…` — so it cannot make the run a Warning
        // (and block retention) every night although the user excluded it.
        const { files, errors, unsupported, links, skippedFolders } = await walkDirectory(
          safeSourcePath,
          signal,
          this.excludedEverywhere(step, workflow),
        );
        if (skippedFolders > 0) {
          this.emitStepLog(
            runId,
            step.id,
            `${skippedFolders} folder(s) excluded by the filter were not walked`,
          );
        }
        if (links.length > 0) {
          // ENG-3: links are deliberately not followed — said, not hidden.
          const shown = links.slice(0, 3).join('; ');
          const more = links.length > 3 ? ` (and ${links.length - 3} more)` : '';
          this.emitStepLog(
            runId,
            step.id,
            `${links.length} link(s) / junction(s) in the source were not followed: ${shown}${more}`,
          );
        }
        if (unsupported.length > 0) {
          // ENG-3: something the user can see in Explorer that is not in the
          // backup — the run must not read as complete.
          const described = unsupported.map(
            (p) => `${p} (not a regular file, folder or link — not copied)`,
          );
          const shown = described.slice(0, 3).join('; ');
          const more = described.length > 3 ? ` (and ${described.length - 3} more)` : '';
          ctx.scanErrors.set(step.id, [...(ctx.scanErrors.get(step.id) ?? []), ...described]);
          ctx.partial.add(step.id);
          this.emitStepLog(
            runId,
            step.id,
            `${unsupported.length} entr(y/ies) in the source could not be backed up: ${shown}${more}`,
            'warn',
          );
        }
        if (errors.length > 0) {
          const described = errors.map((e) => `${e.path} (folder could not be listed: ${e.code})`);
          const shown = described.slice(0, 3).join('; ');
          const more = described.length > 3 ? ` (and ${described.length - 3} more)` : '';
          if (files.length === 0) {
            // Nothing readable at all is not an empty source — it is a source
            // the tool cannot see. Fail, so nothing downstream reads it as a
            // successful no-op.
            throw new SyncVaultError(
              `Source folder cannot be read: no file in "${safeSourcePath}" was readable — ${errors.length} folder(s) could not be listed: ${shown}${more}. Nothing was backed up.`,
              'SOURCE_UNREADABLE',
              { path: safeSourcePath, failedFolders: errors.length },
            );
          }
          ctx.scanErrors.set(step.id, [...(ctx.scanErrors.get(step.id) ?? []), ...described]);
          ctx.partial.add(step.id);
          this.emitStepLog(
            runId,
            step.id,
            `${errors.length} folder(s) in the source could not be read and were skipped: ${shown}${more}`,
            'warn',
          );
        }
        this.emitStepLog(runId, step.id, `Found ${files.length} file(s) in source`);
        return files;
      }

      case 'copy': {
        const destPath = this.resolveDestPath(step, workflow);
        if (inputPaths.length === 0) return inputPaths;
        // Review 2026-11-12 #11: no target is a failure, not a pass-through.
        if (!destPath) throw new StepNoDestinationError(step.id, step.type);
        this.assertDestOutsideSources(step, workflow, destPath);
        // SEC-C2: validate destination path and all input paths
        const safeDest = await this.safeDestDir(destPath);
        const safeInputs = await this.safeInputsYielding(
          inputPaths,
          runId,
          step,
          ctx,
          this.resolveRelativeRoots(step, workflow),
        );
        this.emitStepLog(runId, step.id, `Copying ${safeInputs.length} file(s) to ${safeDest}`);
        const progress = this.copyProgress(runId, step.id, safeInputs.length, ctx);
        const result = await this.copyStepFiles(
          safeInputs,
          safeDest,
          step,
          workflow,
          signal,
          progress,
          runId,
          ctx,
        );
        this.emitStepLog(runId, step.id, `Copied ${result.length} file(s)`);
        return result;
      }

      case 'move': {
        const destPath = this.resolveDestPath(step, workflow);
        if (inputPaths.length === 0) return inputPaths;
        if (!destPath) throw new StepNoDestinationError(step.id, step.type);
        this.assertDestOutsideSources(step, workflow, destPath);
        // SEC-C2: validate destination path and all input paths
        const safeDest = await this.safeDestDir(destPath);
        const safeInputs = await this.safeInputsYielding(
          inputPaths,
          runId,
          step,
          ctx,
          this.resolveRelativeRoots(step, workflow),
        );
        this.emitStepLog(runId, step.id, `Moving ${safeInputs.length} file(s) to ${safeDest}`);
        // No `onFileError` here: a move must fail BEFORE its unlink phase if
        // any copy did not happen, so it keeps `copyFiles`' throw-on-first.
        const progress = this.copyProgress(runId, step.id, safeInputs.length, ctx);
        const report = this.conflictReport(runId);
        let result: string[];
        try {
          result = await moveFiles(
            safeInputs,
            safeDest,
            this.resolveRelativeRoots(step, workflow),
            this.copyOptions(step, signal, ctx, progress, report, { runId, destRoot: safeDest }),
          );
        } finally {
          this.reportConflicts(runId, step.id, report);
        }
        progress.finish(result.length);
        this.emitStepLog(runId, step.id, `Moved ${result.length} file(s)`);
        return result;
      }

      case 'delete': {
        this.assertNotDeletingStepOutput(step, workflow);
        this.emitStepLog(runId, step.id, `Deleting ${inputPaths.length} file(s)`);
        // SEC-C2: validate EVERY path before the first deletion — a policy
        // violation half-way through must not leave half the list deleted.
        const safePaths = await this.safeDeleteTargetsYielding(inputPaths);
        // CORE-11: failures are collected and fail the step once every file
        // has been tried. The old `.catch(() => undefined)` logged "Deleted N"
        // over files that were all still there.
        const failures: DeleteConditionError[] = [];
        let deleted = 0;
        for (const [index, safe] of safePaths.entries()) {
          if (isAborted(signal)) throw new WorkflowAbortedError(index, safePaths.length);
          try {
            await fs.unlink(safe);
            deleted++;
          } catch (err) {
            // Already gone is what a delete wants.
            if (errnoCode(err) === 'ENOENT') continue;
            failures.push({
              path: safe,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        this.emitStepLog(runId, step.id, `Deleted ${deleted} file(s)`);
        if (failures.length > 0) throw new DeleteFailedError(failures);
        return [];
      }

      case 'delete-condition': {
        this.assertNotDeletingStepOutput(step, workflow);
        this.emitStepLog(
          runId,
          step.id,
          `Applying conditional delete on ${inputPaths.length} file(s)`,
        );
        // CORE-11: the same SEC-C2 gate the plain `delete` step has. This
        // branch passed the raw upstream paths straight to `unlink`.
        const safePaths = await this.safeDeleteTargetsYielding(inputPaths);
        const failures: DeleteConditionError[] = [];
        // Review 2026-11-12 #6 (owner decision R3 #6): a matched file goes to
        // the undo trash, not straight to `unlink`, so the Undo page can bring
        // it back. Conditions are ANDed and 0 means "not set" (see
        // `deleteFilesConditionally`); the name pattern ignores case on Windows.
        const remove = this.undoDeleteHook(runId, step, workflow, ctx);
        const deletedPaths = await deleteFilesConditionally(safePaths, {
          olderThanDays:
            typeof cfg['olderThanDays'] === 'number' ? cfg['olderThanDays'] : undefined,
          largerThanKb: typeof cfg['largerThanKb'] === 'number' ? cfg['largerThanKb'] : undefined,
          nameRegex: typeof cfg['nameRegex'] === 'string' ? cfg['nameRegex'] : undefined,
          ...(remove === undefined ? {} : { remove }),
          // Wired at last: without it a matched file whose `unlink` failed
          // was dropped silently and the step reported success.
          onError: (failure) => failures.push(failure),
          ...(signal === undefined ? {} : { signal }),
        });
        if (remove === undefined && deletedPaths.length > 0) {
          this.emitStepLog(
            runId,
            step.id,
            `Deleted ${deletedPaths.length} file(s); no copy was kept (no undo trash): ${deletedPaths.slice(0, 3).join('; ')}`,
            'warn',
          );
        }
        if (failures.length > 0) throw new DeleteFailedError(failures);
        const remaining: string[] = [];
        for (const p of safePaths) {
          const exists = await fs
            .access(p)
            .then(() => true)
            .catch(() => false);
          if (exists) remaining.push(p);
        }
        this.emitStepLog(
          runId,
          step.id,
          `${safePaths.length - remaining.length} file(s) deleted, ${remaining.length} remaining`,
        );
        return remaining;
      }

      case 'pack': {
        const destPath = this.resolveDestPath(step, workflow);
        // #11: `archiveName` is the schema's own field; `outputName` the editor's.
        const outputName = cfgStr(cfg['outputName']) || cfgStr(cfg['archiveName']) || 'archive';
        const format = (typeof cfg['format'] === 'string' ? cfg['format'] : 'zip') as PackFormat;
        if (inputPaths.length === 0) return inputPaths;
        if (!destPath) throw new StepNoDestinationError(step.id, step.type);
        // An archive inside its own source would be packed again next run.
        this.assertDestOutsideSources(step, workflow, destPath);
        // SEC-C2: validate destination path and all input paths
        const safeDest = await this.safeDestDir(destPath);
        // Review 2026-11-12 #7: read like copy and move (no read through a link
        // planted after the scan), and name every entry by its path below its
        // source root — the step used to store bare basenames, so two
        // `Angebot.docx` from different folders became two identical entries
        // and one was lost on extraction, in a green run.
        const roots = this.resolveRelativeRoots(step, workflow);
        const safeInputs = await this.safeInputsYielding(inputPaths, runId, step, ctx, roots);
        const planned = planEntryNames(safeInputs, (f) => relativeToDeepestRoot(f, roots));
        for (const entry of planned) {
          if (entry.reason === null) continue;
          this.emitStepLog(
            runId,
            step.id,
            `Stored as ${entry.entryName}: ${entry.reason === 'duplicate' ? 'another file has the same name' : 'the name has characters an archive cannot hold'} (${entry.file})`,
            'warn',
          );
        }
        this.emitStepLog(runId, step.id, `Packing ${safeInputs.length} file(s) as ${format}`);
        // CORE-6: the writer drops an input it cannot open (locked by
        // another process, permission denied) instead of failing the whole
        // archive. Without `onSkip` that drop was silent and the run green
        // with a file missing; now every drop is a warning and the step is
        // partial (CORE-19), so a downstream retention will not prune a
        // complete archive in its favour.
        const skipped: string[] = [];
        const archivePath = await packEntries(
          planned.map((p) => ({ absolutePath: p.file, entryName: p.entryName })),
          {
            format,
            outputName,
            destDir: safeDest,
            onSkip: (file, err) => {
              skipped.push(file);
              this.emitStepLog(
                runId,
                step.id,
                `Not in the archive: ${file} (${err instanceof Error ? err.message : String(err)})`,
                'warn',
              );
            },
            ...(signal === undefined ? {} : { signal }),
          },
        );
        if (skipped.length > 0) ctx.partial.add(step.id);
        this.emitStepLog(runId, step.id, `Created archive: ${archivePath}`);
        return [archivePath];
      }

      case 'backup': {
        // R38. A backup is only a backup if it contains everything it claims
        // to contain, so a failure anywhere in its upstream cone refuses the
        // whole artifact rather than writing a short one.
        //
        // Why here and not on the edges: the simple builder wires every
        // `source-N → …` edge `always` ON PURPOSE, so the run reaches the
        // backup step and the user gets one red run naming what broke instead
        // of a green run with a silently skipped subgraph. Changing those to
        // `on-success` would fix the two-source case and nothing else — the
        // advanced editor can still build `always`, and a `filter` in between
        // would mask a failed source behind its own success either way. The
        // check has to live where the artifact is written, and it has to be
        // TRANSITIVE for the same reason `resolveSourceRoots` is.
        //
        // Without this: two sources, one on an unplugged drive. source-2
        // fails, `backup` runs on source-1 alone, produces a real non-empty
        // artifact, SUCCEEDS, writes its ledger row — and the `on-success`
        // edge then runs retention, which deletes the oldest COMPLETE backup
        // to keep the partial one. After `keepCount` nights every retained
        // backup is missing a whole source tree.
        //
        // A step with no recorded result was skipped, not failed: it
        // contributed nothing by design (an `on-failure` branch that was never
        // taken), so it is not counted here.
        const failedUpstream = this.collectUpstreamSteps(step.id, workflow)
          .filter((s) => results.get(s.id)?.success === false)
          .map((s) => s.id);
        if (failedUpstream.length > 0) {
          const incomplete = new SyncVaultError(
            `Refusing to write a backup: ${failedUpstream.length} step(s) feeding it failed (${failedUpstream.join(', ')}). A backup that is missing a whole source is not a backup — fix the failing step and start the run again.`,
            'BACKUP_INCOMPLETE_SOURCES',
            { failedSteps: failedUpstream },
          );
          throw incomplete;
        }

        const destDir = cfgStr(cfg['destDir']);
        const nameTemplate = cfgStr(cfg['nameTemplate']);
        if (!destDir || !nameTemplate) {
          throw new SyncVaultError(
            'backup step needs destDir and nameTemplate',
            'BACKUP_CONFIG_INCOMPLETE',
          );
        }
        // Defence in depth. `WorkflowStepSchema` already rejects a template
        // that cannot expand to a legal filename, but the executor also runs
        // rows that were written to the DB by some other path; a bad template
        // must fail here rather than produce a surprising artifact name.
        assertValidNameTemplate(nameTemplate);
        const safeDest = await this.safeDestDir(destDir);
        const safeInputs = await this.safeInputsYielding(inputPaths, runId, step, ctx);
        const sourceRoots = this.resolveSourceRoots(step, workflow).map((r) => this.safe(r));
        const packed = cfg['packed'] !== false;
        // Narrowed, not cast. The Zod enum already rejects anything else on
        // the way in, but `pack` accepts `tar.bz2` and the two step types sit
        // next to each other in the UI — a config carrying that value must
        // fail here rather than have `createBackup` label a brotli archive
        // `.tar.gz`. Nothing about a mislabelled artifact is recoverable
        // later, so it is refused up front.
        const rawFormat = cfg['format'] === undefined ? '7z' : cfg['format'];
        if (!isBackupFormat(rawFormat)) {
          throw new SyncVaultError(
            `Unsupported backup format: ${JSON.stringify(rawFormat)}`,
            'PACK_FORMAT_UNSUPPORTED',
            { format: rawFormat },
          );
        }
        const format = rawFormat;

        // CORE-12: the sweep never throws — a staging folder it may not or
        // cannot remove is reported here instead of failing every backup.
        await sweepOrphanTempArtifacts(safeDest, nameTemplatePrefix(nameTemplate), {
          onWarning: (p, err) =>
            this.emitStepLog(
              runId,
              step.id,
              `Left an old staging folder in place: ${p} (${err instanceof Error ? err.message : String(err)})`,
              'warn',
            ),
        });

        this.emitStepLog(
          runId,
          step.id,
          `Creating ${packed ? format : 'unpacked'} backup of ${safeInputs.length} file(s)`,
        );

        // Every tolerated per-file failure, kept so the empty-artifact case
        // below can tell "there was nothing here" from "there was plenty here
        // and none of it could be read".
        //
        // CORE-2: seeded with the folders an upstream `source` step could not
        // list. Those files are missing from this artifact exactly as a file
        // that failed to read is, so they count the same: the backup is
        // partial (CORE-19), and the warning below names them.
        const fileErrors: string[] = this.collectUpstreamSteps(step.id, workflow).flatMap(
          (s) => ctx.scanErrors.get(s.id) ?? [],
        );
        /**
         * M2/L7: files whose name inside the artifact is not their name on
         * disk. Bounded the same way `fileErrors` is — one summary line, not
         * one line per file — because a source tree with a systematic naming
         * problem would otherwise write an unbounded number of lines into a
         * log that rotates by day and not by size.
         */
        const renamedEntries: string[] = [];
        /** Inputs skipped because they are our own output inside the destination. */
        let excludedOwnOutput = 0;
        /** Coalescing clock for the `step:progress` stream. */
        let lastProgressAt = 0;
        /**
         * B.3: the last progress sample, re-sent whole on every event, so a
         * percent update never resets the file counters and vice versa.
         * `percent` exists only where the archiver measures one (7-Zip): a
         * bar claiming 0 % for a zip nobody can measure would be a lie.
         */
        const progressSample: Omit<StepProgressEvent, 'runId' | 'stepId'> = {
          filesCopied: 0,
          filesTotal: safeInputs.length,
          currentFile: '',
          ...(packed && format === '7z' ? { percent: 0 } : {}),
        };
        const emitBackupProgress = (force: boolean): void => {
          if (!runId) return;
          const now = Date.now();
          // Coalesced: a 100 000-file backup must not put 100 000 messages on
          // the WebSocket. `force` for the last file and for 100 %, so the bar
          // always reaches its end.
          if (!force && now - lastProgressAt < BACKUP_PROGRESS_INTERVAL_MS) return;
          lastProgressAt = now;
          this.emitStepProgress({
            runId,
            stepId: step.id,
            ...progressSample,
          } satisfies StepProgressEvent);
        };

        /** Transfer speed: phase, bytes and speed on the same sample. */
        const speed = new BackupSpeedTracker(progressSample, packed && format === '7z', (line) =>
          this.emitStepLog(runId, step.id, line),
        );
        /** The phase a file-by-file writer reports under. */
        const filePhase: TransferPhaseLabel = packed ? 'pack' : 'files';
        /**
         * zip / tar.gz (review 2026-11-12 #63): a file is announced when the
         * writer STARTS it, so it counts as done only once the next one starts
         * — the counter never reads "N of N" while the last (perhaps large)
         * file is still being packed. It completes when the archive is built:
         * at the first transfer phase, or at step end.
         */
        const countOnStart = packed && format !== '7z';
        const archiveBuilt = (): boolean => {
          if (!countOnStart || progressSample.filesCopied === progressSample.filesTotal) {
            return false;
          }
          progressSample.filesCopied = progressSample.filesTotal;
          return true;
        };

        let result: BackupArtifactResult;
        try {
          result = await createBackup(
            safeInputs,
            {
              destDir: safeDest,
              nameTemplate,
              packed,
              format,
              sourceRoots,
              now: new Date(),
              // B.3: 7-Zip's percent, already byte-weighted by createBackup.
              onPercent: (percent, current, sourceBytesTotal) => {
                progressSample.percent = Math.max(progressSample.percent ?? 0, percent);
                if (current !== undefined) progressSample.currentFile = current;
                const force = speed.percent(progressSample.percent, sourceBytesTotal, Date.now());
                emitBackupProgress(percent >= 100 || force);
              },
              // §C: build packed archives locally, verify the copy by hash.
              ...(this.executorOptions.stagingRoot === undefined
                ? {}
                : { stagingRoot: this.executorOptions.stagingRoot }),
            },
            {
              onFileError: (file, err) => {
                // Per-file errors must not abort the whole job.
                fileErrors.push(`${file}: ${String(err)}`);
                // `info`, deliberately: this fires once per failing file, and
                // the service persists warn/error step logs to the daily log
                // file. A source with a permissions regression would otherwise
                // write one unbounded line per file into a log that rotates by
                // day and not by size. The detail stays in the live stream,
                // where a watching user sees every path; the ONE warn summary
                // emitted after the backup is what reaches disk.
                this.emitStepLog(runId, step.id, `Skipped ${file}: ${String(err)}`);
                return true;
              },
              existsInLedger: (p) => Boolean(this.backupArtifacts?.findByPath(p)),
              // CORE-20: counted, and said once after the run — a backup
              // that silently left files out is what this module forbids.
              onInputExcluded: () => {
                excludedOwnOutput++;
              },
              // M2/L7. A zip-slip-shaped filename (`..\..\evil.exe` is ONE
              // legal component on Linux) is folded into a single safe name,
              // and two files that would share one name inside the artifact
              // get a `_2` suffix instead of one silently overwriting the
              // other. The file IS in the backup either way — which is why
              // this is a rename notice and not a per-file error — but a user
              // restoring it has to be able to find it.
              onEntryRenamed: (file, entryName, reason) => {
                renamedEntries.push(`${file} -> ${entryName} (${reason})`);
              },
              // W2-11: the per-file progress hook. `step:progress` was
              // declared on this emitter, forwarded by the service and
              // handled by the renderer's `useWorkflowProgress` — and emitted
              // by nothing, so a Sicherung showed a running card with a frozen
              // 0/0 for however long the backup took. This is the only step
              // type that can report per-file progress at all.
              onFile: (file, index, total, sizeBytes) => {
                progressSample.filesCopied = countOnStart ? index : index + 1;
                progressSample.filesTotal = total;
                progressSample.currentFile = file;
                const now = Date.now();
                const force =
                  packed && format === '7z'
                    ? speed.announce(now)
                    : speed.file(filePhase, sizeBytes, now);
                // The LAST file always reports, so the bar reaches its total.
                emitBackupProgress(index + 1 >= total || force);
              },
              // §C: copy + read-back can take minutes over a network share —
              // said once per phase in the run log, kept alive on the card.
              onTransfer: (phase, bytesDone, bytesTotal) => {
                archiveBuilt();
                if (bytesDone === 0) {
                  this.emitStepLog(
                    runId,
                    step.id,
                    phase === 'copy'
                      ? `Copying the archive to the destination (${bytesTotal} bytes)`
                      : phase === 'verify'
                        ? 'Verifying the archive on the destination (reading it back)'
                        : 'Checking the archive under its final name on the destination',
                  );
                }
                progressSample.currentFile = safeDest;
                const force = speed.update(phase, bytesDone, bytesTotal, Date.now());
                emitBackupProgress(force);
              },
              // Final review I-6: a failed copy that is retried is never
              // swallowed. `warn` — so the service persists it to the run log
              // and the daily log file, and a recovered mismatch (below) can
              // be traced to the attempt that came back wrong.
              onTransferRetry: (attempt, maxAttempts, err) => {
                const detail = err instanceof Error ? err.message : String(err);
                const mismatch =
                  err instanceof SyncVaultError && err.code === 'BACKUP_VERIFY_MISMATCH';
                this.emitStepLog(
                  runId,
                  step.id,
                  mismatch
                    ? `The copy on the destination did not match the archive (attempt ${attempt} of ${maxAttempts}) — copying it again from the local archive: ${detail}`
                    : `Copying the archive to the destination failed (attempt ${attempt} of ${maxAttempts}) — copying it again from the local archive: ${detail}`,
                  'warn',
                );
              },
              // Nothing is deleted recursively any more (security review
              // B-2), so a staging folder holding something else stays —
              // said, not swallowed.
              onStagingLeftover: (p, err) =>
                this.emitStepLog(
                  runId,
                  step.id,
                  `Left a staging folder of this run in place: ${p} (${err instanceof Error ? err.message : String(err)})`,
                  'warn',
                ),
              // CRITICAL 3: without this every `throwIfAborted` in backup.ts
              // was dead code in production — `BackupAbortedError` could only
              // ever be raised by a unit test, and a cancelled Sicherung ran
              // its whole plan to completion.
              ...(signal === undefined ? {} : { signal }),
            },
          );
        } catch (err) {
          // "There was nothing to back up" is a finding about the SOURCE, not
          // a malfunction of the tool. Failing the step for it would put a red
          // run in front of a user whose only problem is an empty folder or a
          // filter that matched nothing — and a red run they learn to ignore
          // is worse than one they never see. It stays visible where it
          // belongs: a warning in the run log, and — because no ledger row is
          // written — no new entry in the list of backups the user can restore
          // from. The "last backup" date does not advance, so nothing here can
          // be mistaken for a backup that exists.
          //
          // Not GREEN either (review 2026-11-12 #65): the step is marked
          // partial, so the run ends as a Warning — with this line as its
          // reason in the run history and a mail in "problems only" mode —
          // the same rule the classic sync path applies to an empty source
          // (ENG-4). A nightly run that backed up nothing used to be listed
          // as successful while the newest real backup silently aged.
          if (err instanceof BackupEmptyError) {
            // `createBackup` raises one error for two very different
            // situations, because it only knows that nothing reached the
            // artifact. Splitting them here is the difference between correct
            // advice and dangerously wrong advice: a source folder that lost
            // its permissions would otherwise go GREEN every night, telling
            // its owner to "check the filters" while no backup existed.
            if (fileErrors.length > 0) {
              const shown = fileErrors.slice(0, 3).join('; ');
              const more = fileErrors.length > 3 ? ` (and ${fileErrors.length - 3} more)` : '';
              const unreadable = new SyncVaultError(
                `Found ${fileErrors.length} file(s) but none of them could be read — nothing was backed up. ${shown}${more}`,
                'BACKUP_ALL_FILES_UNREADABLE',
                { destDir: safeDest, failed: fileErrors.length },
              );
              // D18: the code carries the translated explanation to the live
              // log. Emitted by `executeStep`'s single catch, along with every
              // other coded failure.
              throw unreadable;
            }
            this.emitStepLog(
              runId,
              step.id,
              'Found no files to back up — nothing was written and no backup was recorded. Check the source folder and the filters.',
              'warn',
            );
            ctx.partial.add(step.id);
            return [];
          }
          throw err;
        }
        // Step end: an unpacked backup's last file / a zip pack is done, then the last
        // phase's summary line (finished phases only).
        const counted = archiveBuilt();
        if (speed.completeStep(Date.now()) || counted) emitBackupProgress(true);
        speed.finish(Date.now());

        // O(1) evidence that files were skipped, for an unattended run whose
        // live log nobody was watching. Sampled rather than complete: the full
        // list is in the `info` lines above, and this one has to stay a single
        // bounded line whether three files failed or thirty thousand.
        if (fileErrors.length > 0) {
          const sample = fileErrors.slice(0, 3).join('; ');
          const more = fileErrors.length > 3 ? ` (and ${fileErrors.length - 3} more)` : '';
          this.emitStepLog(
            runId,
            step.id,
            `${fileErrors.length} file(s) or folder(s) were skipped because they could not be read: ${sample}${more}`,
            'warn',
          );
          // CORE-19: the artifact is real but not complete. Marked so that a
          // retention step downstream does not prune a complete backup to make
          // room for it.
          ctx.partial.add(step.id);
        }

        if (excludedOwnOutput > 0) {
          this.emitStepLog(
            runId,
            step.id,
            `${excludedOwnOutput} file(s) inside the backup destination were not packed into the backup ` +
              '(earlier backups and this run’s own output).',
          );
        }

        // Final review I-6: the archive is complete and verified, but a copy
        // came back from the destination with other bytes first. Copy and
        // mirror jobs to the same destination have no read-back, so this is
        // the only place the user can learn the path corrupts data. Partial,
        // so the run ends as Warning — and retention keeps the older backups
        // instead of pruning in favour of a run on suspect storage.
        if (result.recoveredMismatches !== undefined && result.recoveredMismatches > 0) {
          this.emitStepLog(
            runId,
            step.id,
            `The backup is complete and verified, but ${result.recoveredMismatches} copy attempt(s) came back from the destination with different bytes. ` +
              'The drive, share or network to the destination is corrupting data — check it; copies made without a read-back may be damaged.',
            'warn',
          );
          ctx.partial.add(step.id);
        }

        if (renamedEntries.length > 0) {
          const sample = renamedEntries.slice(0, 3).join('; ');
          const more = renamedEntries.length > 3 ? ` (and ${renamedEntries.length - 3} more)` : '';
          this.emitStepLog(
            runId,
            step.id,
            `${renamedEntries.length} file(s) were stored under a different name inside the backup: ${sample}${more}`,
            'warn',
          );
        }

        if (this.backupArtifacts) {
          try {
            this.backupArtifacts.insert({
              // Review 2026-11-12 #196: a UUID like every other table; a
              // millisecond plus six random characters could collide.
              id: `ba-${randomUUID()}`,
              workflowId: workflow.id,
              runId,
              path: result.path,
              kind: result.kind,
              namePrefix: result.namePrefix,
              destDir: safeDest,
              size: result.size,
              // §C: the hash of the file AS IT IS ON THE DESTINATION.
              ...(result.sha256 === undefined ? {} : { sha256: result.sha256 }),
              createdAt: Date.now(),
            });
          } catch (err) {
            // `insert` is a bare better-sqlite3 `.run()`: a locked database, a
            // full disk or a corrupt file throws a plain Error. Unhandled, it
            // left the step's retry loop to write up to FOUR complete archives
            // — each attempt saw the previous one on disk and took the next
            // free `_2`, `_3`, … name — none of them recorded, so invisible to
            // retention and to the history list forever, while the user was
            // told the backup had failed.
            //
            // Fails LOUDLY and exactly once instead. The artifact on disk is
            // real and valid, but SyncVault's bookkeeping for it is not: it
            // will never be counted, pruned or listed. That is a broken tool,
            // and a broken backup tool has to say so.
            const ledgerFailed = new SyncVaultError(
              `The backup was written to ${result.path} but could not be recorded in the backup list (${String(err)}). It will not appear in the history and retention can neither count nor remove it.`,
              'BACKUP_LEDGER_WRITE_FAILED',
              { path: result.path },
            );
            throw ledgerFailed;
          }
        } else {
          // The mirror of the retention branch's warning. Without a ledger the
          // artifact is real but invisible to the tool: retention will never
          // count it and never remove it, so it accumulates forever.
          this.emitStepLog(
            runId,
            step.id,
            `No backup ledger available — the backup was created but is not recorded, so retention can neither count nor remove it: ${result.path}`,
            'warn',
          );
        }

        ctx.written.set(step.id, {
          files: result.files,
          bytes: result.size,
          sourceBytes: result.sourceBytes,
        });
        this.emitStepLog(runId, step.id, `Created backup: ${result.path}`);
        return [result.path];
      }

      case 'retention': {
        // L3: `typeof NaN === 'number'`, so the narrowing alone is not a
        // bound. `planRetention` guards this too — both, deliberately, since
        // this is the delete path and each is the other's backstop.
        const rawKeepCount = cfg['keepCount'];
        const keepCount =
          typeof rawKeepCount === 'number' && Number.isFinite(rawKeepCount) ? rawKeepCount : 0;
        if (keepCount <= 0) {
          this.emitStepLog(runId, step.id, 'Retention disabled (keep all)');
          return inputPaths;
        }
        if (!this.backupArtifacts) {
          this.emitStepLog(
            runId,
            step.id,
            'Retention skipped: no backup ledger available — refusing to delete without bookkeeping',
            'warn',
          );
          return inputPaths;
        }
        // CORE-19: a backup that skipped files succeeded — so the `on-success`
        // edge brought us here — but it is not a complete backup. Pruning now
        // would delete the oldest COMPLETE artifact to keep a partial one; a
        // source with one persistently locked folder would, after `keepCount`
        // nights, leave nothing but partial backups. Skipping is the simplest
        // rule that can never lose a complete backup; the next complete run
        // prunes as usual. A warning, never a failure (retention must never
        // fail its step).
        const partialUpstream = this.collectUpstreamSteps(step.id, workflow)
          .filter((s) => ctx.partial.has(s.id))
          .map((s) => s.id);
        if (partialUpstream.length > 0) {
          this.emitStepLog(
            runId,
            step.id,
            `Retention skipped: this run did not produce a complete backup (${partialUpstream.join(', ')}: a partial backup — skipped files or a copy that had to be repeated after a mismatch — or nothing to back up), so no older backup is removed.`,
            'warn',
          );
          return inputPaths;
        }

        // Scope. `keepCount` is a budget for ONE destination, so a retention
        // step that names a destDir considers only the rows recorded against
        // it. Without this, a workflow with two backup steps writing to two
        // folders shares one budget: destination B producing a newer artifact
        // would delete one out of destination A. The pipeline editor lets a
        // user build exactly that shape.
        //
        // This narrows which rows are CONSIDERED. It never widens what may be
        // deleted — every per-artifact guard below still anchors on the row's
        // own recorded destDir, so editing this field can never authorise
        // deleting an artifact that lives somewhere else. With no destDir
        // configured the scope stays workflow-wide, as before.
        const configuredDestDir = cfgStr(cfg['destDir']);
        // Canonical, and compared the way `isInsideDestDir` compares: two
        // spellings of one folder (a trailing separator, a case difference on
        // Windows) must not split one destination into two budgets.
        let scopeDir: string | null = null;
        if (configuredDestDir !== '') {
          try {
            scopeDir = this.safe(configuredDestDir);
          } catch (err) {
            // `resolveSafePath` THROWS, and production always passes a real
            // allowlist. Letting it escape would fail the retention step —
            // and with it a run whose backup succeeded — over a stale or
            // mistyped folder. Behave like every other guard in this branch:
            // say what was refused, and do nothing.
            this.emitStepLog(
              runId,
              step.id,
              `Retention skipped: destination "${configuredDestDir}" is not an allowed path (${String(err)})`,
              'warn',
            );
            return inputPaths;
          }
        }
        const allRows = this.backupArtifacts.listByWorkflow(workflow.id);
        const rows =
          scopeDir === null
            ? allRows
            : allRows.filter((row) => {
                try {
                  return path.relative(scopeDir, this.safe(row.destDir)) === '';
                } catch {
                  // A row whose recorded destDir no longer passes the path
                  // policy is left out of scope — i.e. never deleted.
                  return false;
                }
              });
        if (scopeDir !== null && rows.length !== allRows.length) {
          this.emitStepLog(
            runId,
            step.id,
            `Retention scope ${scopeDir}: ${rows.length} of ${allRows.length} recorded backup(s)`,
          );
        }
        // Audit A-1: capture the CANONICAL path at the point it is validated
        // and use that value for every downstream fs op. Re-deriving the path
        // from the raw ledger string at deletion time would leave a window in
        // which a symlink planted between the guard and the `rm` redirects the
        // deletion somewhere else.
        const canonicalPaths = new Map<string, string>();
        const decisions = planRetention(
          rows,
          keepCount,
          {
            isInsideDestDir: (artifactPath, destDir) => {
              try {
                const canonicalDir = this.safe(destDir);
                // ENG-9: the artifact itself is about to be DELETED, so its
                // leaf must not be dereferenced. `safe()` followed a link
                // planted at the recorded name and handed `rm` its target —
                // any file inside destDir, whatever its name, since the prefix
                // guard looked at the raw ledger path. The write-path variant
                // resolves the parent only and refuses a link leaf outright.
                const canonicalPath = this.policy.resolveSafeWritePath(artifactPath, {
                  allowedRoots: this.allowedRoots,
                });
                const rel = path.relative(canonicalDir, canonicalPath);
                const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
                if (inside) canonicalPaths.set(artifactPath, canonicalPath);
                return inside;
              } catch {
                return false;
              }
            },
            probeOnDisk: (artifactPath, kind) => {
              const canonical = canonicalPaths.get(artifactPath);
              // Unreachable in practice — `planRetention` only reaches this
              // guard after `isInsideDestDir` returned true — but a missing
              // canonical value must never fall back to the raw path, and
              // must not be read as "the artifact is gone" either.
              if (canonical === undefined) return 'unverifiable';
              try {
                // lstat: a link at the recorded name is not the artifact.
                const stat = lstatSync(canonical);
                // Something of the wrong kind at the recorded path means the
                // artifact itself is gone: the check RAN and answered.
                return (kind === 'directory' ? stat.isDirectory() : stat.isFile())
                  ? 'present'
                  : 'missing';
              } catch (err) {
                // Only a definite answer drops the ledger row. Everything else
                // — EACCES, EBUSY, EPERM, an SMB share re-authenticating, an
                // AV scanner holding the handle for a moment — is the check
                // failing, not the backup being gone, and a dropped row is
                // permanent: the artifact would never again be listed,
                // counted or pruned.
                const code = errnoCode(err);
                if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
                this.emitStepLog(
                  runId,
                  step.id,
                  `Could not check ${artifactPath} (${code}) — keeping both the backup and its entry, and counting it as present.`,
                  'warn',
                );
                return 'unverifiable';
              }
            },
          },
          // IMPORTANT 7: the artifact this run just wrote is exempt from this
          // run's own prune, whatever the clock says.
          { currentRunId: runId },
        );

        for (const decision of decisions) {
          if (decision.action === 'keep') continue;
          if (decision.action === 'skip-guard') {
            this.emitStepLog(
              runId,
              step.id,
              `Retention refused ${decision.artifact.path}: ${decision.reason ?? 'guard'}`,
              'warn',
            );
            continue;
          }
          if (decision.action === 'skip-missing') {
            this.backupArtifacts.deleteById(decision.artifact.id);
            this.emitStepLog(
              runId,
              step.id,
              `Backup already gone, dropped its ledger entry: ${decision.artifact.path}`,
              'warn',
            );
            continue;
          }
          const canonicalPath = canonicalPaths.get(decision.artifact.path);
          if (canonicalPath === undefined) {
            // Cannot happen for a `delete` decision, which is exactly why it
            // must refuse rather than reach for the unvalidated path.
            this.emitStepLog(
              runId,
              step.id,
              `Retention refused ${decision.artifact.path}: no validated path was captured for it`,
              'warn',
            );
            continue;
          }
          // ENG-9: the prefix guard ran on the raw ledger path; it must also
          // hold for the path `rm` will actually receive.
          if (!path.basename(canonicalPath).startsWith(decision.artifact.namePrefix)) {
            this.emitStepLog(
              runId,
              step.id,
              `Retention refused ${decision.artifact.path}: its resolved name does not start with the recorded prefix`,
              'warn',
            );
            continue;
          }
          try {
            // L1. `probeOnDisk` stat-ed this path while the plan was being
            // built; the whole plan is then walked before the first removal,
            // so a PARENT component swapped for a junction in between would
            // redirect the `rm`. Re-prove the canonical path resolves to
            // itself immediately before acting on it. This narrows the window
            // to two adjacent calls — no API can close it, since nothing
            // removes a path atomically with respect to its own ancestors.
            assertPathUnchanged(canonicalPath, (p) =>
              this.policy.resolveSafeWritePath(p, { allowedRoots: this.allowedRoots }),
            );
            await fs.rm(canonicalPath, {
              recursive: decision.artifact.kind === 'directory',
              force: false,
            });
            // Ledger row falls only after the deletion actually succeeded.
            this.backupArtifacts.deleteById(decision.artifact.id);
            this.emitStepLog(runId, step.id, `Removed old backup: ${decision.artifact.path}`);
          } catch (err) {
            // Never fail the step: the backup itself succeeded, and reporting
            // a good backup as a failed run would be worse than a warning.
            // The row survives, so the next run tries the deletion again.
            this.emitStepLog(
              runId,
              step.id,
              `Could not remove ${decision.artifact.path}: ${String(err)}`,
              'error',
            );
          }
        }
        return inputPaths;
      }

      case 'filter': {
        this.emitStepLog(runId, step.id, `Filtering ${inputPaths.length} file(s)`);
        let filtered = [...inputPaths];

        // R40 / W2-7: patterns match the path RELATIVE TO THE SOURCE ROOT, not
        // the bare basename. `exclude: node_modules` used to exclude a FILE
        // called `node_modules` and nothing else — the folder's contents sailed
        // straight through, which is worse than not filtering at all because it
        // looks like it worked. The legacy job editor's own placeholder text is
        // "z. B. node_modules, .git", so that is exactly what users type.
        //
        // Roots come from the same transitive walk `backup` uses, so a filter
        // anywhere downstream of its sources still knows what the paths are
        // relative to. A file under none of them falls back to its basename —
        // the old behaviour, for the case where there is nothing better.
        //
        // Review 2026-11-12 #66: the source step hands out CANONICAL paths
        // (`resolveSafePath` follows a junction, symlink or `subst` drive), so
        // the root they are relative to must be the canonical one too — the
        // policy's own answer, as in the backup case. The lexical form stays
        // as a second candidate for a root the policy refuses here.
        const matchRoots = this.filterMatchRoots(step, workflow);
        const relativeForMatch = new Map<string, string>();
        for (const p of filtered) relativeForMatch.set(p, relativeToRoot(p, matchRoots));
        const relOf = (p: string): string => relativeForMatch.get(p) ?? path.basename(p);

        // Review 2026-11-12 #1: each pattern list is compiled ONCE per step and
        // the list is walked in batches that hand the event loop back and see
        // a cancel. One `minimatch()` call per file × pattern × ancestor folder
        // inside a synchronous `Array.filter` froze the process (in embedded
        // mode the whole window) for seconds on a large source.

        // Include patterns (comma-separated globs)
        const includeRaw = cfgStr(cfg['include']);
        if (includeRaw) {
          const patterns = includeRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (patterns.length > 0) {
            const matcher = new PathPatternMatcher(patterns);
            filtered = await filterPathsYielding(
              filtered,
              (p) => matcher.matches(relOf(p)),
              signal,
            );
          }
        }

        // Exclude patterns
        const excludeRaw = cfgStr(cfg['exclude']);
        if (excludeRaw) {
          const patterns = excludeRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (patterns.length > 0) {
            const matcher = new PathPatternMatcher(patterns);
            filtered = await filterPathsYielding(
              filtered,
              (p) => !matcher.matches(relOf(p)),
              signal,
            );
          }
        }

        // Size filters
        const minSize = typeof cfg['minSize'] === 'number' ? cfg['minSize'] : undefined;
        const maxSize = typeof cfg['maxSize'] === 'number' ? cfg['maxSize'] : undefined;
        if (minSize !== undefined || maxSize !== undefined) {
          const sizeFiltered: string[] = [];
          // Per-file lines at info, ONE bounded warn after the loop: every
          // warn also goes to the daily file log, and a share whose stat fails
          // for every file must not write one warn line per file there.
          const gone: string[] = [];
          const unmeasured: string[] = [];
          // Review 2026-11-12 #30: the stats run a few at a time (a share
          // answers each one a round trip later) and a cancel stops the loop.
          // Their answers are judged below in input order, so the output and
          // the log lines keep the order of the list.
          const measured = await mapBounded(
            filtered,
            FS_PROBE_CONCURRENCY,
            (p) =>
              fs.stat(p).then(
                (st): { size: number } | { err: unknown } => ({ size: st.size }),
                (err: unknown) => ({ err }),
              ),
            signal,
          );
          for (const [i, p] of filtered.entries()) {
            const outcome = measured[i];
            if (outcome === undefined) continue;
            if ('size' in outcome) {
              if (minSize !== undefined && outcome.size < minSize) continue;
              if (maxSize !== undefined && outcome.size > maxSize) continue;
              sizeFiltered.push(p);
            } else {
              // Review 2026-11-12 #66: never drop a file silently. One that is
              // gone since the scan has nothing left to back up; any other
              // failure (access denied, I/O error) keeps the file, so the step
              // that reads it reports it per file instead of it quietly
              // missing from a green backup.
              const code = errnoCode(outcome.err);
              if (code === 'ENOENT') {
                this.emitStepLog(runId, step.id, `Size filter: ${p} no longer exists — left out`);
                gone.push(p);
                continue;
              }
              this.emitStepLog(
                runId,
                step.id,
                `Size filter: could not read the size of ${p} (${code}) — kept, so the next step reports it if it cannot read it either`,
              );
              unmeasured.push(p);
              sizeFiltered.push(p);
            }
          }
          if (gone.length + unmeasured.length > 0) {
            const first = [...gone, ...unmeasured].slice(0, 3).join(', ');
            this.emitStepLog(
              runId,
              step.id,
              `Size filter: ${gone.length + unmeasured.length} file(s) could not be measured — ` +
                `${gone.length} gone since the scan (left out), ${unmeasured.length} kept; first: ${first}`,
              'warn',
            );
          }
          filtered = sizeFiltered;
        }

        // Hidden files filter
        const includeHidden = Boolean(cfg['includeHidden']);
        if (!includeHidden) {
          // Review 2026-11-12 (3) #10: "files AND folders whose name starts
          // with a dot", like the job scanner — every part of the path below
          // the source root counts, so `.ssh/id_rsa` and `.git/config` are
          // left out too, not only `.env`.
          filtered = filtered.filter(
            (p) =>
              !relOf(p)
                .split(/[\\/]/)
                .some((part) => part.startsWith('.')),
          );
        }

        this.emitStepLog(
          runId,
          step.id,
          `Filter result: ${filtered.length} of ${inputPaths.length} file(s) passed`,
        );
        return filtered;
      }

      case 'wait': {
        const waitMinutes = typeof cfg['waitMinutes'] === 'number' ? cfg['waitMinutes'] : 5;
        this.emitStepLog(runId, step.id, `Waiting ${waitMinutes} minute(s)`);
        // CORE-9: a 24-hour wait used to hold a cancelled run open for the
        // full 24 hours.
        await sleep(waitMinutes * 60_000, signal);
        if (isAborted(signal)) {
          throw new SyncVaultError('Wait cancelled: the run was cancelled', 'WORKFLOW_ABORTED');
        }
        return inputPaths;
      }

      // B4 (audit v0.4.2): `compare`, `encrypt`, `version-backup`, `email`
      // cases removed. Their previous pass-through implementations silently
      // did nothing, which was particularly dangerous for `encrypt` (user
      // expected AES-256-GCM at rest, got unencrypted copies). The workflow
      // Zod schema now rejects these types at validation time so a pipeline
      // containing them cannot be saved. If the executor ever sees one of
      // these types at runtime (e.g. legacy DB row from an old install),
      // the default branch below throws — loud failure beats silent one.

      case 'destination': {
        const destPath = cfgStr(cfg['path']);
        if (!destPath || inputPaths.length === 0) return inputPaths;
        this.assertDestOutsideSources(step, workflow, destPath);
        // SEC-C2: validate destination path and all input paths — matches the
        // copy/move/pack branches so a standalone `destination` step cannot be
        // used to bypass the allowlist.
        const safeDest = await this.safeDestDir(destPath);
        const safeInputs = await this.safeInputsYielding(
          inputPaths,
          runId,
          step,
          ctx,
          this.resolveRelativeRoots(step, workflow),
        );
        this.emitStepLog(
          runId,
          step.id,
          `Copying ${safeInputs.length} file(s) to destination: ${safeDest}`,
        );
        const progress = this.copyProgress(runId, step.id, safeInputs.length, ctx);
        const result = await this.copyStepFiles(
          safeInputs,
          safeDest,
          step,
          workflow,
          signal,
          progress,
          runId,
          ctx,
        );
        this.emitStepLog(runId, step.id, `Copied ${result.length} file(s) to destination`);
        return result;
      }

      default:
        // B4 (audit v0.4.2): fail loud instead of silent pass-through.
        // Any step type reaching here bypassed the Zod schema — either a
        // legacy DB row with a removed type (`compare` / `encrypt` /
        // `version-backup` / `email`) or a genuine bug. Both cases deserve
        // a visible error in the run log rather than a "completed successfully"
        // that actually did nothing.
        this.emitStepLog(
          runId,
          step.id,
          `Unknown step type "${step.type as string}" — step skipped. Re-save the pipeline to remove.`,
          'error',
        );
        return inputPaths;
    }
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * A path as the filesystem compares it: case-folded on Windows and macOS
 * (NTFS / default APFS), as is on Linux. Used for the run's write-target
 * record (review 2026-11-12 #4), never for a policy decision.
 */
function foldForFs(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

/** Safely extract a string from an unknown config value. */
function cfgStr(val: unknown): string {
  return typeof val === 'string' ? val : typeof val === 'number' ? String(val) : '';
}

/**
 * Fail loudly when a source folder is not there, is not a folder, or cannot be
 * listed — as distinct from a folder that is genuinely empty.
 *
 * The distinction is the whole point: "empty" is a finding about the user's
 * data and the backup step treats it as a successful no-op; "gone" and
 * "unreadable" are findings about the MACHINE and must fail the run. Without
 * this, an unplugged external drive produced a green nightly backup job that
 * had not backed anything up since the day it was unplugged.
 *
 * Deliberately retryable (absent from NON_RETRYABLE_ERROR_CODES): a share that
 * dropped or a drive that went to sleep is exactly the transient case the
 * retry loop exists for.
 */
async function assertDirectoryListable(dir: string): Promise<void> {
  let stats;
  try {
    stats = await fs.stat(dir);
  } catch (err) {
    const code = errnoCode(err);
    throw new SyncVaultError(
      `Source folder is not available: "${dir}" (${code}). Check that the drive ` +
        'is connected and the folder still exists — nothing was backed up.',
      code === 'ENOENT' ? 'SOURCE_NOT_FOUND' : 'SOURCE_UNREADABLE',
      { path: dir, cause: code },
    );
  }
  if (!stats.isDirectory()) {
    throw new SyncVaultError(
      `Source is not a folder: "${dir}". Pick a folder as the source — nothing was backed up.`,
      'SOURCE_NOT_A_DIRECTORY',
      { path: dir },
    );
  }
  try {
    // Top level only. The recursive walk below is still best-effort per
    // subfolder; what must never pass silently is the ROOT being unlistable,
    // because that is the case that yields zero files for the whole job.
    await fs.readdir(dir);
  } catch (err) {
    const code = errnoCode(err);
    throw new SyncVaultError(
      `Source folder cannot be read: "${dir}" (${code}). Check the folder's ` +
        'access permissions — nothing was backed up.',
      'SOURCE_UNREADABLE',
      { path: dir, cause: code },
    );
  }
}

/**
 * `file`'s path relative to the deepest source root that contains it, in
 * forward-slash form. Falls back to the basename when no root contains it.
 *
 * Deepest wins for the same reason `groupFilesByRoot` picks the longest
 * matching root: with `/data` and `/data/sub` both configured, a file under
 * `sub` belongs to `sub`.
 */
function relativeToRoot(file: string, roots: string[]): string {
  const resolved = path.resolve(file);
  let best: string | null = null;
  for (const root of roots) {
    const rel = path.relative(root, resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (best === null || root.length > best.length) best = root;
  }
  if (best === null) return path.basename(resolved);
  return path.relative(best, resolved).split(path.sep).join('/');
}

/**
 * True when any pattern matches `relPath` OR one of its ancestor directories.
 *
 * The ancestor rule is what makes a pattern that names a FOLDER cover
 * everything inside it: `node_modules` matches `node_modules` and therefore
 * `node_modules/lib/x.js`, `build/*` matches `build/out/app.js`. Without it a
 * user typing the folder name — which is what the editor's placeholder tells
 * them to type — filters nothing at all.
 *
 * `matchBase` keeps bare `*.tmp` working against a nested path; `dot` lets a
 * pattern address hidden files (the separate `includeHidden` toggle still has
 * the last word); `nocase` matches the primary target platform.
 *
 * Review 2026-11-12 #1: the patterns are compiled once, and the verdict for an
 * ancestor folder is remembered — files of one folder share their ancestors.
 * `new Minimatch` answers exactly as `minimatch()` did (a `#` comment pattern
 * matches nothing, an invalid one throws), it only stops compiling the same
 * pattern again for every file.
 */
class PathPatternMatcher {
  private readonly matchers: Minimatch[];
  private readonly folderVerdicts = new Map<string, boolean>();

  constructor(patterns: readonly string[]) {
    this.matchers = patterns.map(
      (pattern) => new Minimatch(pattern, { dot: true, matchBase: true, nocase: true }),
    );
  }

  matches(relPath: string): boolean {
    if (this.matchesOne(relPath)) return true;
    const segments = relPath.split('/');
    for (let i = segments.length - 1; i > 0; i--) {
      const folder = segments.slice(0, i).join('/');
      let verdict = this.folderVerdicts.get(folder);
      if (verdict === undefined) {
        verdict = this.matchesOne(folder);
        this.folderVerdicts.set(folder, verdict);
      }
      if (verdict) return true;
    }
    return false;
  }

  private matchesOne(candidate: string): boolean {
    return this.matchers.some((m) => m.match(candidate));
  }
}

/**
 * `paths.filter(keep)`, handing the event loop back every `batch` entries and
 * stopping with {@link WorkflowAbortedError} at a batch boundary once the run
 * is cancelled (review 2026-11-12 #1). Order is kept.
 */
async function filterPathsYielding(
  paths: readonly string[],
  keep: (p: string) => boolean,
  signal: AbortSignal | undefined,
  batch: number = PATH_VALIDATION_BATCH,
): Promise<string[]> {
  const out: string[] = [];
  const width = Math.max(1, batch);
  for (let i = 0; i < paths.length; i++) {
    if (i > 0 && i % width === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (isAborted(signal)) throw new WorkflowAbortedError(i, paths.length);
    }
    const p = paths[i] as string;
    if (keep(p)) out.push(p);
  }
  return out;
}

/** The errno string of a Node fs rejection, or `unknown` for anything else. */
function errnoCode(err: unknown): string {
  return err instanceof Error && 'code' in err && typeof err.code === 'string'
    ? err.code
    : 'unknown';
}

/**
 * How many `readdir` / `stat` calls the source walk and the size filter keep in
 * flight (review 2026-11-12 #30). On a network share every call costs a round
 * trip; one at a time made a 20 000-folder listing take minutes. The legacy
 * scanner's `FileScanner` keeps up to 32 in flight; half of that leaves room
 * for a second run.
 */
const FS_PROBE_CONCURRENCY = 16;

/**
 * `items.map(task)` with at most `limit` tasks in flight, results in input
 * order. A cancel stops the dispatch: the tasks already running settle, then
 * {@link WorkflowAbortedError} names the first item that never started. A
 * rejected task rejects the whole map once the running ones have settled.
 */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
  signal: AbortSignal | undefined,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  // The first reason to stop (a cancel or a failed task); set from workers.
  const stops: { error: unknown }[] = [];
  const worker = async (): Promise<void> => {
    while (stops.length === 0 && next < items.length) {
      if (isAborted(signal)) {
        stops.push({ error: new WorkflowAbortedError(next, items.length) });
        return;
      }
      const index = next++;
      try {
        results[index] = await task(items[index] as T);
      } catch (err) {
        stops.push({ error: err });
      }
    }
  };
  const width = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: width }, () => worker()));
  const stop = stops[0];
  if (stop !== undefined) throw stop.error;
  return results;
}

/** A folder the source walk could not list. */
interface WalkError {
  path: string;
  code: string;
}

/**
 * Every regular file under `dir`, plus every folder that could not be listed
 * (CORE-2).
 *
 * One `readdir` per folder instead of `readdir(recursive)`: the recursive form
 * rejects as a WHOLE when any subfolder is unreadable, which turned one locked
 * `System Volume Information`-style folder into "this source has no files".
 * Here an unreadable folder costs exactly its own subtree, and is reported.
 *
 * Symlinks and junctions are not followed (a `Dirent` does not dereference),
 * so a link loop cannot make the walk run forever — the same set of files the
 * recursive form returned. Checks the abort signal per folder so a cancel is
 * not held up by a deep tree.
 *
 * Review 2026-11-12 #30: up to {@link FS_PROBE_CONCURRENCY} folders are listed
 * at once, and every list comes back sorted, so the order (archive entries,
 * log lines) does not depend on which folder answered first. A cancel never
 * returns a partial list: it throws.
 */
async function walkDirectory(
  dir: string,
  signal?: AbortSignal,
  /** Review 2026-11-12 #5: a folder this answers true for is not walked. */
  skipDir?: (folder: string) => boolean,
): Promise<{
  files: string[];
  errors: WalkError[];
  unsupported: string[];
  links: string[];
  skippedFolders: number;
}> {
  let skippedFolders = 0;
  const descend = (folder: string): void => {
    if (skipDir?.(folder) === true) skippedFolders++;
    else pending.push(folder);
  };
  const files: string[] = [];
  const errors: WalkError[] = [];
  const unsupported: string[] = [];
  const links: string[] = [];
  const pending: string[] = [dir];
  let busy = 0;
  // The first reason to stop (a cancel or an unexpected throw); set from workers.
  const stops: { error: unknown }[] = [];
  // Workers that ran out of folders wait here for one that is still listing.
  let wake: (() => void)[] = [];
  const wakeAll = (): void => {
    const waiting = wake;
    wake = [];
    for (const w of waiting) w();
  };

  const visit = async (current: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch (err) {
      errors.push({ path: current, code: errnoCode(err) });
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) descend(full);
      // The engine's own staging files (`<name>.svtmp-<uuid>`), as the
      // scanner skips them: a crash during a workflow copy leaves one in
      // the destination, and a Sicherung over that folder must not archive
      // the torn file as a real one.
      else if (isExecutorTempName(entry.name)) continue;
      // Nor a folder-check probe file that could not be removed (#115).
      else if (isAccessProbeName(entry.name)) continue;
      else if (entry.isFile()) files.push(full);
      else {
        // ENG-3: never dropped silently. Windows types EVERY reparse point as
        // a link in readdir — OneDrive placeholders and dedup files included,
        // which lstat reports as the plain files they are. Real links stay
        // unfollowed (see above) but are named; FIFOs, sockets and devices
        // cannot be backed up and make the run partial.
        let st;
        try {
          st = await fs.lstat(full);
        } catch (err) {
          errors.push({ path: full, code: errnoCode(err) });
          continue;
        }
        if (st.isFile()) files.push(full);
        else if (st.isDirectory()) descend(full);
        else if (st.isSymbolicLink()) links.push(full);
        else unsupported.push(full);
      }
    }
  };

  const worker = async (): Promise<void> => {
    for (;;) {
      if (stops.length > 0) return;
      const current = pending.pop();
      if (current === undefined) {
        if (busy === 0) {
          wakeAll();
          return;
        }
        await new Promise<void>((resolve) => wake.push(resolve));
        continue;
      }
      if (isAborted(signal)) {
        stops.push({ error: new WorkflowAbortedError(files.length, files.length) });
        wakeAll();
        return;
      }
      busy++;
      try {
        await visit(current);
      } catch (err) {
        stops.push({ error: err });
      } finally {
        busy--;
        wakeAll();
      }
    }
  };

  await Promise.all(Array.from({ length: FS_PROBE_CONCURRENCY }, () => worker()));
  const stop = stops[0];
  if (stop !== undefined) throw stop.error;
  const byPath = (a: WalkError, b: WalkError): number =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  return {
    files: files.sort(),
    errors: errors.sort(byPath),
    unsupported: unsupported.sort(),
    links: links.sort(),
    skippedFolders,
  };
}

/** Sleep `ms`, returning early when `signal` aborts (CORE-9). */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (isAborted(signal)) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
