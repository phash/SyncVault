// ---------------------------------------------------------------------------
// SyncVault — Workflow Types
// ---------------------------------------------------------------------------
// DAG-based workflow model parallel to the Job model.
// Supports multiple sources, multiple destinations, conditional edges,
// and per-step retry configuration.
// ---------------------------------------------------------------------------

import type { Trigger } from '../models/types.js';
import type { TransferPhaseLabel } from '../models/transfer-speed.js';

/**
 * Step types available in a workflow DAG.
 *
 * B4 (audit v0.4.2) removed `compare`, `encrypt`, `version-backup`, `email`.
 * Those steps existed in the type system and the executor switch, but their
 * implementations were silent pass-throughs — an `encrypt` step in a pipeline
 * copied files unencrypted while appearing to "work". Removing them from the
 * type + schema rejects such pipelines at save time with a clear validation
 * error instead of silently doing the wrong thing. Re-introduce only when
 * accompanied by a real implementation + integration test.
 */
export type WorkflowStepType =
  | 'source'
  | 'copy'
  | 'move'
  | 'delete'
  | 'delete-condition'
  | 'pack'
  | 'filter'
  | 'wait'
  | 'destination'
  // Sicherung: `backup` writes exactly one dated artifact per run and records
  // it in the artifact ledger; `retention` deletes the surplus ledger entries.
  // They ship together with real executor branches — see the B4 note above for
  // why a type without an implementation is not allowed back into this union.
  | 'backup'
  | 'retention';

/** Condition under which a DAG edge is followed. */
export type EdgeCondition = 'always' | 'on-success' | 'on-failure';

/** Archive formats for the pack step. */
export type PackFormat = 'zip' | '7z' | 'tar.gz' | 'tar.bz2';

/** A single step in the workflow DAG. */
export interface WorkflowStep {
  id: string;
  type: WorkflowStepType;
  /** Step-specific configuration (paths, filters, etc.) */
  config: Record<string, unknown>;
  /** Number of retry attempts on failure. Default 0. */
  retryCount: number;
  /** Delay between retries in milliseconds. Default 5000. */
  retryDelayMs: number;
}

/** A directed edge connecting two workflow steps. */
export interface WorkflowEdge {
  id: string;
  /** ID of the originating step. */
  from: string;
  /** ID of the target step. */
  to: string;
  /** When this edge is followed. Default 'always'. */
  condition: EdgeCondition;
  /** Optional trigger on this edge (controls when processing starts). */
  trigger?: {
    type: string;
    cron?: string;
    debounceMs?: number;
  };
}

/** A complete workflow definition stored in the database. */
export interface Workflow {
  id: string;
  name: string;
  description: string;
  steps: WorkflowStep[];
  edges: WorkflowEdge[];
  triggers: Trigger[];
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Result for a single step execution. */
export interface StepResult {
  stepId: string;
  success: boolean;
  error?: string;
  /** Files produced/touched by this step (used as input for subsequent steps). */
  outputPaths?: string[];
  /**
   * CORE-19: the step succeeded but skipped something — a `source` with
   * unreadable folders, a `backup` with per-file read errors. A successful
   * run with a partial step is a WARNING run, not a clean one, and a
   * `retention` step behind it does not prune.
   */
  partial?: boolean;
}

/** Overall result of a workflow run. */
export interface WorkflowRunResult {
  workflowId: string;
  success: boolean;
  /**
   * CORE-19: true when any step result is `partial`. Callers mapping a run to
   * a status should show `success && partial` as a warning — a backup that is
   * missing files must not read as a clean green run.
   */
  partial?: boolean;
  stepResults: StepResult[];
  startedAt: number;
  finishedAt: number;
}

// ── Step-level event types ──────────────────────────────────────────────────

/** Emitted when a step begins execution. */
export interface StepStartedEvent {
  runId: string;
  workflowId: string;
  stepId: string;
  stepType: WorkflowStepType;
  stepIndex: number;
  totalSteps: number;
}

/** Emitted periodically during file-processing steps. */
export interface StepProgressEvent {
  runId: string;
  /**
   * The workflow this run belongs to (review 2026-11-12 #48). Optional and
   * additive: the service stamps it on every event it forwards, so a
   * listener that joins mid-run can attribute the run without having heard
   * its `step:started`. Absent on events straight from the executor and
   * from a service older than this field.
   */
  workflowId?: string;
  stepId: string;
  filesCopied: number;
  filesTotal: number;
  currentFile: string;
  /**
   * 0.10.4 §B.3: whole-step percent, 0-100, for a step that can measure it,
   * a packed 7z backup (7-Zip's own progress, weighted by bytes across source
   * groups). Absent where nothing measures it; the UI then shows files x/y or
   * an indeterminate bar. Never decreases within one step attempt.
   */
  percent?: number;
  /** Transfer speed: what the step is doing right now. */
  phase?: TransferPhaseLabel;
  /** Bytes done within the current phase attempt (a retry starts again at 0). */
  bytesDone?: number;
  /** The current phase's total, when known. */
  bytesTotal?: number;
  /**
   * Current speed of this phase ("Jetzt"). Absent for phases that move no
   * bytes (`hash`, `confirm`): a hash rate is not a transfer rate.
   */
  bytesPerSecond?: number;
  /**
   * True while `phase === 'pack'`: via 7-Zip the bytes come from its whole
   * percents; for zip / tar.gz they are counted as files are handed to the
   * writer and no live speed is sent. Either way: no stall warning.
   */
  approximate?: boolean;
  /**
   * This step's contribution to the run average so far: source bytes packed
   * or copied. Monotonic within the step; unchanged while the archive is
   * hashed, copied, verified or confirmed.
   */
  runBytes?: number;
}

/** Emitted when a step finishes (success or final failure). */
export interface StepCompletedEvent {
  runId: string;
  /**
   * The workflow this run belongs to (review 2026-11-12 #48). Optional and
   * additive: the service stamps it on every event it forwards, so a
   * listener that joins mid-run can attribute the run without having heard
   * its `step:started`. Absent on events straight from the executor and
   * from a service older than this field.
   */
  workflowId?: string;
  stepId: string;
  status: 'success' | 'error';
  durationMs: number;
  error?: string;
  /**
   * The stable code of the error that failed the step (a `SyncVaultError`'s
   * `code`), absent for any other error. Taken from the failure itself, so a
   * coded error of an EARLIER attempt cannot explain a different final one.
   */
  code?: string;
}

/** Per-step log line emitted during execution. */
export interface StepLogEvent {
  runId: string;
  /**
   * The workflow this run belongs to (review 2026-11-12 #48). Optional and
   * additive: the service stamps it on every event it forwards, so a
   * listener that joins mid-run can attribute the run without having heard
   * its `step:started`. Absent on events straight from the executor and
   * from a service older than this field.
   */
  workflowId?: string;
  stepId: string;
  timestamp: number;
  message: string;
  level: 'info' | 'warn' | 'error';
  /**
   * `SyncVaultError.code` for the small set of failures the UI can explain in
   * the user's own language.
   *
   * A step failure reaches a human through this event — live in `JobCard` —
   * and, since 0.10.4, through the run's own log rows (the Verlauf) and the
   * daily file log for warn/error. `message` stays English and diagnostic;
   * `code` is what lets the live log add a translated line next to it
   * without threading an error code through the DB and the API.
   * Optional and additive on purpose: every existing emitter keeps working and
   * an unknown code renders nothing extra.
   */
  code?: string;
}

/** Emitted once after all steps have finished. */
export interface RunSummaryEvent {
  runId: string;
  workflowId: string;
  success: boolean;
  /** CORE-19: see `WorkflowRunResult.partial`. */
  partial?: boolean;
  durationMs: number;
  filesScanned: number;
  /** Files written by copy/destination steps plus files packed by backup steps. */
  filesCopied: number;
  /** Summed size of the artifacts the run's backup steps wrote (0.10.4). */
  bytesTransferred: number;
  /** Source bytes read/copied by the run — the figure behind its average speed. */
  throughputBytes: number;
  errors: number;
  skipped: number;
  stepResults: Array<{
    stepId: string;
    stepType: string;
    status: 'success' | 'error';
    durationMs: number;
  }>;
}
