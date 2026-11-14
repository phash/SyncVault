import { useCallback, useState } from 'react';
import { BYTE_MOVING_PHASES } from '@syncvault/core';
import type { RunSummaryEvent, StepProgressEvent, TransferPhaseLabel } from '@syncvault/core';
import type { ServiceEvent } from './useWebSocket.js';

/**
 * `cancelled` and `skipped` exist only after the run ended (Review 2026-11-12
 * #126): the step a Stop interrupted, and a step that never ran.
 */
export type StepStatus = 'pending' | 'running' | 'success' | 'error' | 'cancelled' | 'skipped';

export interface StepProgress {
  stepId: string;
  stepType: string;
  status: StepStatus;
  filesCopied: number;
  filesTotal: number;
  currentFile: string;
  logs: Array<{
    /**
     * Unique per line in this renderer (Review 2026-11-12 #24): the live
     * log's React key, so evicting the oldest line does not re-key every row.
     */
    id?: number;
    timestamp: number;
    message: string;
    level: 'info' | 'warn' | 'error';
    /** `SyncVaultError.code` of a step failure (see step-log-codes.ts). */
    code?: string;
  }>;
  durationMs: number;
  /**
   * Still running when the run ended (set by `settleSteps`): after a Stop
   * such a step was interrupted, not failed on its own (#126).
   */
  interrupted?: true;
  /** 0.10.4 B.3: whole-step percent (0-100) when the step measures one (7z backup). */
  percent?: number;
  /** Transfer speed: what the step is doing right now (see StepProgressEvent). */
  phase?: TransferPhaseLabel;
  /** Bytes done within the current phase attempt. */
  bytesDone?: number;
  /** The current phase's total, when the engine knows it. */
  bytesTotal?: number;
  /** The engine's current speed of this phase; absent where none is measured. */
  bytesPerSecond?: number;
  /** True while the bytes are an estimate (pack): no stall warning then. */
  approximate?: boolean;
  /** This step's contribution to the run average so far (monotonic). */
  runBytes?: number;
  /** Renderer clock when `bytesDone` last changed (or the phase/attempt began). */
  lastBytesAt?: number;
  /** Renderer clock when the current phase attempt began. */
  phaseStartedAt?: number;
  /** Byte-moving phases this step has finished, in order. */
  finishedPhases?: FinishedPhase[];
}

/** A phase the step is done with: its bytes and wall time (renderer clock). */
export interface FinishedPhase {
  phase: TransferPhaseLabel;
  bytes: number;
  durationMs: number;
}

export interface WorkflowRunProgress {
  runId: string;
  workflowId: string;
  steps: Map<string, StepProgress>;
  summary: RunSummaryEvent | null;
  isRunning: boolean;
  /** B.2: when this tracker first heard of the run (renderer clock). */
  startedAt: number;
  /** B.2: when the last step event arrived. */
  lastEventAt: number;
  /** B.2: the step started last - the one the card names. */
  currentStepId: string | null;
  /** 0-based position of `currentStepId` in the workflow. */
  currentStepIndex: number | null;
  /** Number of steps in the workflow. */
  totalSteps: number | null;
  /**
   * The run row's final status from `workflow:finished` (`success`,
   * `warning`, `error`, `cancelled`); null while it has not arrived.
   */
  finalStatus: string | null;
  /** The user stopped the run (Review 2026-11-12 #45). */
  cancelled: boolean;
}

export interface UseWorkflowProgressReturn {
  /** Map of runId → WorkflowRunProgress for all tracked runs. */
  runs: Map<string, WorkflowRunProgress>;
  /** Process an incoming WebSocket event. Call this from useWebSocket's handler. */
  handleEvent: (event: ServiceEvent) => void;
}

/** Info lines kept per step — the NEWEST ones (APP-18). */
const MAX_LOGS_PER_STEP = 200;
/**
 * Hard ceiling once only warn/error lines are left. Warnings and errors are
 * never evicted in favour of info lines — they are the lines a user scrolls
 * the log for — but a pathological run must not grow the array forever.
 */
const MAX_PROBLEM_LOGS_PER_STEP = 1_000;

/**
 * Finished (or settled-as-stale) runs kept per session. The map is keyed by
 * run id and every run of the session lands in it; a file-watcher Sicherung
 * running every few minutes grew it — and every step's log array — without
 * bound. Running runs are never evicted.
 */
export const MAX_FINISHED_RUNS = 50;

type StepLogEntry = StepProgress['logs'][number];

/** Source of `StepLogEntry.id` — only ever counts up. */
let nextLogId = 1;

/** The step's current phase as a finished one, when it moved bytes. */
function closePhase(step: StepProgress, now: number): FinishedPhase[] | undefined {
  const previous = step.finishedPhases;
  if (step.phase === undefined || !BYTE_MOVING_PHASES.has(step.phase)) return previous;
  const startedAt = step.phaseStartedAt ?? now;
  return [
    ...(previous ?? []),
    { phase: step.phase, bytes: step.bytesDone ?? 0, durationMs: Math.max(0, now - startedAt) },
  ];
}

/**
 * The transfer fields of a `step:progress` sample applied to `step`. A phase
 * change closes the previous phase; a drop of `bytesDone` within the same
 * phase is a retry, a fresh attempt — never a finished phase. Display only.
 */
function applyTransfer(step: StepProgress, e: StepProgressEvent, now: number): StepProgress {
  if (e.phase === undefined) return step;
  const phaseChanged = e.phase !== step.phase;
  const retried =
    !phaseChanged &&
    e.bytesDone !== undefined &&
    step.bytesDone !== undefined &&
    e.bytesDone < step.bytesDone;
  const freshAttempt = phaseChanged || retried;
  const bytesMoved = e.bytesDone !== undefined && e.bytesDone !== step.bytesDone;
  const finishedPhases =
    phaseChanged && step.phase !== undefined ? closePhase(step, now) : step.finishedPhases;
  return {
    ...step,
    phase: e.phase,
    bytesDone: e.bytesDone ?? (freshAttempt ? undefined : step.bytesDone),
    bytesTotal: e.bytesTotal,
    bytesPerSecond: e.bytesPerSecond,
    approximate: e.approximate === true,
    runBytes: e.runBytes ?? step.runBytes,
    lastBytesAt: freshAttempt || bytesMoved ? now : (step.lastBytesAt ?? now),
    phaseStartedAt: freshAttempt ? now : (step.phaseStartedAt ?? now),
    finishedPhases,
  };
}

function blankStep(stepId: string, stepType = ''): StepProgress {
  return {
    stepId,
    stepType,
    status: 'running',
    filesCopied: 0,
    filesTotal: 0,
    currentFile: '',
    logs: [],
    durationMs: 0,
  };
}

/**
 * Append `entry`, keeping the LAST lines rather than the first ones. When the
 * cap is hit the oldest INFO line is dropped; warn/error lines survive.
 */
function appendLog(logs: StepLogEntry[], entry: StepLogEntry): StepLogEntry[] {
  const next = [...logs, entry];
  if (next.length <= MAX_LOGS_PER_STEP) return next;
  const oldestInfo = next.findIndex((l) => l.level === 'info');
  if (oldestInfo !== -1) {
    next.splice(oldestInfo, 1);
    return next;
  }
  return next.length > MAX_PROBLEM_LOGS_PER_STEP ? next.slice(-MAX_PROBLEM_LOGS_PER_STEP) : next;
}

/**
 * The run for `runId`, created on the fly when this is the first event heard
 * for it (APP-18): the tracker can join a run mid-flight — renderer reload,
 * socket reconnect — and dropping every event after a missed `step:started`
 * left the card without a running state for the rest of the run.
 */
function ensureRun(
  runs: Map<string, WorkflowRunProgress>,
  runId: string,
  now: number,
  workflowId?: string,
): WorkflowRunProgress {
  const existing = runs.get(runId);
  if (existing) {
    return workflowId && !existing.workflowId ? { ...existing, workflowId } : { ...existing };
  }
  return {
    runId,
    workflowId: workflowId ?? '',
    steps: new Map(),
    summary: null,
    isRunning: true,
    // A tracker joining mid-run starts its clock here.
    startedAt: now,
    lastEventAt: now,
    currentStepId: null,
    currentStepIndex: null,
    totalSteps: null,
    finalStatus: null,
    cancelled: false,
  };
}

/**
 * Review 2026-11-12 #44: the step the card names, for a run whose
 * `step:started` this tracker never heard (renderer reload mid-step, or a
 * reconnect across a step boundary). A step that reports is the one running
 * when no running step holds the focus. A focus step that IS still running is
 * kept, so two parallel steps do not make it flip. The position in the
 * workflow is unknown without `step:started`, so index and total are cleared.
 * Mutates `run`, which the caller has already copied.
 */
function focusOn(run: WorkflowRunProgress, stepId: string): void {
  if (run.currentStepId === stepId) return;
  if (run.currentStepId !== null && run.steps.get(run.currentStepId)?.status === 'running') return;
  run.currentStepId = stepId;
  run.currentStepIndex = null;
  run.totalSteps = null;
}

/**
 * Review 2026-11-12 #45: the run is over, so no step of it is still running.
 * The summary's per-step results win; a step it does not name and that is
 * still marked running (cancelled mid-step, or an executor that threw) ended
 * without success. A step that never started stays pending.
 */
function settleSteps(
  steps: Map<string, StepProgress>,
  summary: RunSummaryEvent,
): Map<string, StepProgress> {
  const next = new Map(steps);
  for (const result of summary.stepResults) {
    const step = next.get(result.stepId) ?? blankStep(result.stepId, result.stepType);
    const interrupted = step.status === 'running' ? { interrupted: true as const } : {};
    next.set(result.stepId, {
      ...step,
      ...interrupted,
      status: result.status,
      durationMs: result.durationMs,
    });
  }
  for (const [id, step] of next) {
    if (step.status === 'running') next.set(id, { ...step, status: 'error', interrupted: true });
  }
  return next;
}

/**
 * The codes of a step the cancel stopped or kept from starting: the
 * executor's own, and those a step's operation reports when the Stop reaches
 * it mid-work (the backup's file loop, a sync).
 */
const ABORTED_CODES: ReadonlySet<string> = new Set([
  'WORKFLOW_ABORTED',
  'BACKUP_ABORTED',
  'SYNC_ABORTED',
]);

/**
 * Review 2026-11-12 #126: the run row is final. After a Stop, the step it
 * interrupted (the focus step, or one whose log carries the abort code) is
 * `cancelled`, not a failure of its own; a step that failed before the Stop
 * keeps `error`. A step that never ran is `skipped`, not "waiting". Display
 * only — the step still did not succeed.
 */
function finishSteps(
  steps: Map<string, StepProgress>,
  cancelled: boolean,
  currentStepId: string | null,
): Map<string, StepProgress> {
  const next = new Map(steps);
  for (const [id, step] of next) {
    const aborted = step.logs.some((l) => l.code !== undefined && ABORTED_CODES.has(l.code));
    if (
      cancelled &&
      (step.status === 'running' ||
        (step.status === 'error' &&
          (id === currentStepId || aborted || step.interrupted === true)) ||
        (step.status === 'pending' && aborted))
    ) {
      next.set(id, { ...step, status: 'cancelled' });
    } else if (step.status === 'pending') {
      next.set(id, { ...step, status: 'skipped' });
    }
  }
  return next;
}

/** Drop the oldest non-running runs beyond {@link MAX_FINISHED_RUNS}. */
function pruneFinished(runs: Map<string, WorkflowRunProgress>): Map<string, WorkflowRunProgress> {
  let finished = 0;
  for (const run of runs.values()) if (!run.isRunning) finished++;
  if (finished <= MAX_FINISHED_RUNS) return runs;
  let excess = finished - MAX_FINISHED_RUNS;
  // Insertion order is arrival order: the first non-running entries are the oldest.
  for (const [id, run] of runs) {
    if (excess === 0) break;
    if (run.isRunning) continue;
    runs.delete(id);
    excess--;
  }
  return runs;
}

/**
 * The connection dropped: whatever ended meanwhile never sends us its
 * `run:summary`, so no run may keep counting as running on the strength of
 * the last event we heard. A run that IS still running comes back with its
 * next step event, or with the `service:status` snapshot the service sends
 * on every connect. Returns `prev` when nothing was running.
 */
export function markRunsDisconnected(
  prev: Map<string, WorkflowRunProgress>,
): Map<string, WorkflowRunProgress> {
  if (![...prev.values()].some((r) => r.isRunning)) return prev;
  const next = new Map<string, WorkflowRunProgress>();
  for (const [id, run] of prev) next.set(id, run.isRunning ? { ...run, isRunning: false } : run);
  return pruneFinished(next);
}

/**
 * `service:status` carries the ids of everything executing (jobs AND
 * workflows), and the service sends it on every connect. A run without a
 * summary is running exactly when its workflow is active — and only the
 * newest such run of that workflow: an older one whose summary was lost is
 * over, a workflow never runs twice at once.
 */
function settleFromStatus(
  prev: Map<string, WorkflowRunProgress>,
  activeIds: readonly string[],
): Map<string, WorkflowRunProgress> {
  const active = new Set(activeIds);
  const newestOpen = new Map<string, string>();
  for (const run of prev.values()) {
    if (run.summary === null && run.workflowId !== '') newestOpen.set(run.workflowId, run.runId);
  }
  let changed = false;
  const next = new Map<string, WorkflowRunProgress>();
  for (const [id, run] of prev) {
    const running =
      run.summary === null && active.has(run.workflowId) && newestOpen.get(run.workflowId) === id;
    if (running !== run.isRunning) {
      changed = true;
      next.set(id, { ...run, isRunning: running });
    } else {
      next.set(id, run);
    }
  }
  return changed ? pruneFinished(next) : prev;
}

/**
 * F7: what the connection knows beyond the run map — kept by the caller
 * (useWebSocket) from the event stream.
 */
export interface WorkflowAttributionContext {
  /** Ids executing per the last `service:status`, minus what finished since. */
  activeIds: readonly string[];
  /** Ids seen in `job:*` events — plain sync jobs, never a workflow. */
  nonWorkflowIds: ReadonlySet<string>;
}

/**
 * F7: `step:progress` / `step:log` / `step:completed` carry no workflow id.
 * A tracker that joins a run mid-step (renderer reload during a long copy)
 * creates it with workflowId '' — the card showed no running state and no
 * Stop button until the next step started.
 *
 * Such an orphan started before this connection, so its workflow is in the
 * connect-time `service:status` snapshot. When exactly ONE orphan is open and
 * exactly ONE active id is neither a known plain job nor already claimed by
 * a running run, that id is its workflow. Anything less certain is left
 * alone — the next `step:started` or `run:summary` fills the id in anyway.
 */
function attributeOrphanRun(
  runs: Map<string, WorkflowRunProgress>,
  ctx: WorkflowAttributionContext,
): Map<string, WorkflowRunProgress> {
  const orphans: WorkflowRunProgress[] = [];
  const claimed = new Set<string>();
  for (const run of runs.values()) {
    if (run.summary !== null) continue;
    if (run.workflowId === '') orphans.push(run);
    else if (run.isRunning) claimed.add(run.workflowId);
  }
  if (orphans.length !== 1) return runs;
  const candidates = [...new Set(ctx.activeIds)].filter(
    (id) => !claimed.has(id) && !ctx.nonWorkflowIds.has(id),
  );
  if (candidates.length !== 1) return runs;
  const orphan = orphans[0]!;
  const next = new Map(runs);
  next.set(orphan.runId, { ...orphan, workflowId: candidates[0]! });
  return next;
}

/**
 * Pure reducer for workflow step events. Returns `prev` unchanged (same
 * reference) for events that are not about workflow steps, so a caller can
 * skip a state update. With `ctx`, a run joined mid-step is attributed to its
 * workflow when that is unambiguous (F7).
 */
export function reduceWorkflowEvent(
  prev: Map<string, WorkflowRunProgress>,
  event: ServiceEvent,
  ctx?: WorkflowAttributionContext,
  /** Arrival time of `event` (B.2 heartbeat); injectable for specs. */
  now = Date.now(),
): Map<string, WorkflowRunProgress> {
  if (ctx === undefined) return reduceEvent(prev, event, now);
  if (event.type === 'service:status') {
    // Attribute BEFORE settling: settling decides "running" by workflow id.
    const attributed = attributeOrphanRun(prev, ctx);
    return settleFromStatus(attributed, event.payload.activeJobs);
  }
  const next = reduceEvent(prev, event, now);
  return next === prev ? prev : attributeOrphanRun(next, ctx);
}

function reduceEvent(
  prev: Map<string, WorkflowRunProgress>,
  event: ServiceEvent,
  now: number,
): Map<string, WorkflowRunProgress> {
  switch (event.type) {
    // Review 2026-11-12 #12: running from its registration on — before the
    // drive probe and the first step, so the card, the dot and Stop show.
    case 'workflow:started': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId, now, e.workflowId);
      run.isRunning = true;
      run.lastEventAt = now;
      next.set(e.runId, run);
      return next;
    }

    case 'step:started': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId, now, e.workflowId);
      run.steps = new Map(run.steps);
      run.steps.set(e.stepId, blankStep(e.stepId, e.stepType));
      run.isRunning = true;
      run.currentStepId = e.stepId;
      run.currentStepIndex = e.stepIndex;
      run.totalSteps = e.totalSteps;
      run.lastEventAt = now;
      next.set(e.runId, run);
      return next;
    }

    // FUNC-S-51: per-step live progress. Steps and logs are cloned, never
    // mutated in place (A2), so the previous state's Map is never
    // retroactively changed.
    case 'step:progress': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId, now, e.workflowId);
      const step = run.steps.get(e.stepId) ?? blankStep(e.stepId);
      run.steps = new Map(run.steps);
      run.steps.set(
        e.stepId,
        applyTransfer(
          {
            ...step,
            filesCopied: e.filesCopied,
            filesTotal: e.filesTotal,
            currentFile: e.currentFile,
            // A sample without a percent keeps the last one; a retried step starts blank.
            ...(e.percent === undefined ? {} : { percent: e.percent }),
          },
          e,
          now,
        ),
      );
      // #44: progress is proof that this step runs — name it on the card.
      if (run.summary === null) focusOn(run, e.stepId);
      // Any step event is proof of life — revives a run settled as stale.
      run.isRunning = run.summary === null;
      run.lastEventAt = now;
      next.set(e.runId, run);
      return next;
    }

    case 'step:completed': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId, now, e.workflowId);
      const step = run.steps.get(e.stepId) ?? blankStep(e.stepId);
      run.steps = new Map(run.steps);
      run.steps.set(e.stepId, {
        ...step,
        status: e.status,
        durationMs: e.durationMs,
        // A step that ends well finished its last phase too.
        finishedPhases:
          e.status === 'success' && step.status === 'running'
            ? closePhase(step, now)
            : step.finishedPhases,
      });
      // Any step event is proof of life — revives a run settled as stale.
      run.isRunning = run.summary === null;
      run.lastEventAt = now;
      next.set(e.runId, run);
      return next;
    }

    case 'step:log': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId, now, e.workflowId);
      // #45: a log line alone does not mean the step runs — the executor
      // logs "Step not started: the run was cancelled" for a step that never
      // began. Progress and `step:started` mark a step running.
      const step = run.steps.get(e.stepId) ?? { ...blankStep(e.stepId), status: 'pending' };
      run.steps = new Map(run.steps);
      run.steps.set(e.stepId, {
        ...step,
        logs: appendLog(step.logs, {
          id: nextLogId++,
          timestamp: e.timestamp,
          message: e.message,
          level: e.level,
          // Carried through so `LiveLog` can add the translated explanation;
          // absent on every ordinary progress line.
          ...(e.code === undefined ? {} : { code: e.code }),
        }),
      });
      // #44: a run joined mid-step names the step that speaks first. A late
      // line of a finished step must not take the focus from a running one.
      if (run.summary === null && run.currentStepId === null) focusOn(run, e.stepId);
      // Any step event is proof of life — revives a run settled as stale.
      run.isRunning = run.summary === null;
      run.lastEventAt = now;
      next.set(e.runId, run);
      return next;
    }

    case 'run:summary': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId, now, e.workflowId);
      next.set(e.runId, {
        ...run,
        steps: settleSteps(run.steps, e),
        summary: e,
        isRunning: false,
        lastEventAt: now,
      });
      return pruneFinished(next);
    }

    // Review 2026-11-12 #45 / #46: the run row is final. This is the one end
    // event sent on EVERY path — an executor that threw sends no
    // `run:summary`, only this, with a summary the service built. A run this
    // tracker never heard of gets no entry (nothing to show for it).
    case 'workflow:finished': {
      const e = event.payload;
      const known = prev.get(e.runId);
      if (known === undefined) return prev;
      const next = new Map(prev);
      // The summary MUST be set: step events compute running as
      // `summary === null`, so a late one would revive the run otherwise.
      const summary = known.summary ?? e.summary;
      next.set(e.runId, {
        ...known,
        workflowId: known.workflowId || e.workflowId,
        steps: finishSteps(settleSteps(known.steps, summary), e.cancelled, known.currentStepId),
        summary,
        isRunning: false,
        finalStatus: e.status,
        cancelled: e.cancelled,
        lastEventAt: now,
      });
      return pruneFinished(next);
    }

    case 'service:status':
      return settleFromStatus(prev, event.payload.activeJobs);

    default:
      return prev;
  }
}

/**
 * The run to SHOW for `workflowId`: the one still running, else the most
 * recently tracked.
 *
 * The map is keyed by run id and accumulates every run of the session, so the
 * naive "first entry whose workflowId matches" returns the OLDEST one — which
 * from the second run onwards is a finished run with `isRunning: false`. The
 * card then shows no running state, no progress and no Stop button while the
 * backup is actually running. Insertion order is arrival order, so the last
 * match is the newest.
 */
export function currentRunForWorkflow(
  runs: Map<string, WorkflowRunProgress>,
  workflowId: string,
): WorkflowRunProgress | undefined {
  let latest: WorkflowRunProgress | undefined;
  let running: WorkflowRunProgress | undefined;
  for (const run of runs.values()) {
    if (run.workflowId !== workflowId) continue;
    latest = run;
    if (run.isRunning) running = run;
  }
  return running ?? latest;
}

/**
 * Local tracker (standalone use and tests). The app-wide tracker lives in the
 * WebSocket provider (`useWebSocket().workflowRuns`) so that navigating away
 * from a page does not throw away the progress of a running Sicherung.
 */
export function useWorkflowProgress(): UseWorkflowProgressReturn {
  const [runs, setRuns] = useState<Map<string, WorkflowRunProgress>>(new Map());

  const handleEvent = useCallback((event: ServiceEvent) => {
    setRuns((prev) => reduceWorkflowEvent(prev, event));
  }, []);

  return { runs, handleEvent };
}
