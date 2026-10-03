import { useCallback, useState } from 'react';
import type { RunSummaryEvent } from '@syncvault/core';
import type { ServiceEvent } from './useWebSocket.js';

export type StepStatus = 'pending' | 'running' | 'success' | 'error';

export interface StepProgress {
  stepId: string;
  stepType: string;
  status: StepStatus;
  filesCopied: number;
  filesTotal: number;
  currentFile: string;
  logs: Array<{
    timestamp: number;
    message: string;
    level: 'info' | 'warn' | 'error';
    /** `SyncVaultError.code` of a step failure (see step-log-codes.ts). */
    code?: string;
  }>;
  durationMs: number;
}

export interface WorkflowRunProgress {
  runId: string;
  workflowId: string;
  steps: Map<string, StepProgress>;
  summary: RunSummaryEvent | null;
  isRunning: boolean;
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

type StepLogEntry = StepProgress['logs'][number];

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
  workflowId?: string,
): WorkflowRunProgress {
  const existing = runs.get(runId);
  if (existing) {
    return workflowId && !existing.workflowId ? { ...existing, workflowId } : { ...existing };
  }
  return { runId, workflowId: workflowId ?? '', steps: new Map(), summary: null, isRunning: true };
}

/**
 * Pure reducer for workflow step events. Returns `prev` unchanged (same
 * reference) for events that are not about workflow steps, so a caller can
 * skip a state update.
 */
export function reduceWorkflowEvent(
  prev: Map<string, WorkflowRunProgress>,
  event: ServiceEvent,
): Map<string, WorkflowRunProgress> {
  switch (event.type) {
    case 'step:started': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId, e.workflowId);
      run.steps = new Map(run.steps);
      run.steps.set(e.stepId, blankStep(e.stepId, e.stepType));
      run.isRunning = true;
      next.set(e.runId, run);
      return next;
    }

    // FUNC-S-51: per-step live progress. Steps and logs are cloned, never
    // mutated in place (A2), so the previous state's Map is never
    // retroactively changed.
    case 'step:progress': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId);
      const step = run.steps.get(e.stepId) ?? blankStep(e.stepId);
      run.steps = new Map(run.steps);
      run.steps.set(e.stepId, {
        ...step,
        filesCopied: e.filesCopied,
        filesTotal: e.filesTotal,
        currentFile: e.currentFile,
      });
      next.set(e.runId, run);
      return next;
    }

    case 'step:completed': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId);
      const step = run.steps.get(e.stepId) ?? blankStep(e.stepId);
      run.steps = new Map(run.steps);
      run.steps.set(e.stepId, { ...step, status: e.status, durationMs: e.durationMs });
      next.set(e.runId, run);
      return next;
    }

    case 'step:log': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId);
      const step = run.steps.get(e.stepId) ?? blankStep(e.stepId);
      run.steps = new Map(run.steps);
      run.steps.set(e.stepId, {
        ...step,
        logs: appendLog(step.logs, {
          timestamp: e.timestamp,
          message: e.message,
          level: e.level,
          // Carried through so `LiveLog` can add the translated explanation;
          // absent on every ordinary progress line.
          ...(e.code === undefined ? {} : { code: e.code }),
        }),
      });
      next.set(e.runId, run);
      return next;
    }

    case 'run:summary': {
      const e = event.payload;
      const next = new Map(prev);
      const run = ensureRun(next, e.runId, e.workflowId);
      next.set(e.runId, { ...run, summary: e, isRunning: false });
      return next;
    }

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
