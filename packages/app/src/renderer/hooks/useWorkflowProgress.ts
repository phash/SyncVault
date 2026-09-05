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
  logs: Array<{ timestamp: number; message: string; level: 'info' | 'warn' | 'error' }>;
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

const MAX_LOGS_PER_STEP = 200;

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

export function useWorkflowProgress(): UseWorkflowProgressReturn {
  const [runs, setRuns] = useState<Map<string, WorkflowRunProgress>>(new Map());

  const handleEvent = useCallback((event: ServiceEvent) => {
    if (
      event.type !== 'step:started' &&
      event.type !== 'step:progress' &&
      event.type !== 'step:completed' &&
      event.type !== 'step:log' &&
      event.type !== 'run:summary'
    ) {
      return;
    }

    setRuns((prev) => {
      const next = new Map(prev);

      switch (event.type) {
        case 'step:started': {
          const { payload: e } = event;
          const run = next.get(e.runId) ?? {
            runId: e.runId,
            workflowId: e.workflowId,
            steps: new Map<string, StepProgress>(),
            summary: null,
            isRunning: true,
          };
          run.steps.set(e.stepId, {
            stepId: e.stepId,
            stepType: e.stepType,
            status: 'running',
            filesCopied: 0,
            filesTotal: 0,
            currentFile: '',
            logs: [],
            durationMs: 0,
          });
          next.set(e.runId, { ...run, steps: new Map(run.steps) });
          break;
        }

        // FUNC-S-51: per-step live progress. The early-return guard above
        // already lets `step:progress` through, but there was no case here,
        // so filesCopied/filesTotal/currentFile stayed frozen at their init
        // 0/0/'' values. Write them through the same immutable pattern as
        // step:completed so the pipeline UI updates during a run.
        case 'step:progress': {
          const { payload: e } = event;
          const run = next.get(e.runId);
          if (!run) break;
          const step = run.steps.get(e.stepId);
          if (!step) break;
          // A2: clone the step instead of mutating it in place, so the previous
          // state's Map (which shares step references after `new Map(...)`) is
          // never retroactively mutated — keeps the update safe for any future
          // per-step memoization.
          run.steps = new Map(run.steps);
          run.steps.set(e.stepId, {
            ...step,
            filesCopied: e.filesCopied,
            filesTotal: e.filesTotal,
            currentFile: e.currentFile,
          });
          next.set(e.runId, { ...run });
          break;
        }

        case 'step:completed': {
          const { payload: e } = event;
          const run = next.get(e.runId);
          if (!run) break;
          const step = run.steps.get(e.stepId);
          if (!step) break;
          run.steps = new Map(run.steps);
          run.steps.set(e.stepId, { ...step, status: e.status, durationMs: e.durationMs });
          next.set(e.runId, { ...run });
          break;
        }

        case 'step:log': {
          const { payload: e } = event;
          const run = next.get(e.runId);
          if (!run) break;
          const step = run.steps.get(e.stepId);
          if (!step) break;
          run.steps = new Map(run.steps);
          if (step.logs.length < MAX_LOGS_PER_STEP) {
            // A2: clone the step (and its logs array) rather than mutating.
            run.steps.set(e.stepId, {
              ...step,
              logs: [
                ...step.logs,
                {
                  timestamp: e.timestamp,
                  message: e.message,
                  level: e.level,
                  // Carried through so `LiveLog` can add the translated
                  // explanation; absent on every ordinary progress line.
                  ...(e.code === undefined ? {} : { code: e.code }),
                },
              ],
            });
          }
          next.set(e.runId, { ...run });
          break;
        }

        case 'run:summary': {
          const { payload: e } = event;
          const run = next.get(e.runId);
          if (!run) break;
          next.set(e.runId, { ...run, summary: e, isRunning: false });
          break;
        }
      }

      return next;
    });
  }, []);

  return { runs, handleEvent };
}
