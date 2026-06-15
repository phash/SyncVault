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
          step.filesCopied = e.filesCopied;
          step.filesTotal = e.filesTotal;
          step.currentFile = e.currentFile;
          run.steps = new Map(run.steps);
          next.set(e.runId, { ...run });
          break;
        }

        case 'step:completed': {
          const { payload: e } = event;
          const run = next.get(e.runId);
          if (!run) break;
          const step = run.steps.get(e.stepId);
          if (!step) break;
          step.status = e.status;
          step.durationMs = e.durationMs;
          run.steps = new Map(run.steps);
          next.set(e.runId, { ...run });
          break;
        }

        case 'step:log': {
          const { payload: e } = event;
          const run = next.get(e.runId);
          if (!run) break;
          const step = run.steps.get(e.stepId);
          if (!step) break;
          if (step.logs.length < MAX_LOGS_PER_STEP) {
            step.logs = [
              ...step.logs,
              { timestamp: e.timestamp, message: e.message, level: e.level },
            ];
          }
          run.steps = new Map(run.steps);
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
