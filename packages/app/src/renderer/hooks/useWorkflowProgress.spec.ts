import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { currentRunForWorkflow, useWorkflowProgress } from './useWorkflowProgress.js';
import type { WorkflowRunProgress } from './useWorkflowProgress.js';
import type { ServiceEvent } from './useWebSocket.js';

describe('useWorkflowProgress', () => {
  it('tracks step:started events', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 3,
        },
      });
    });

    const run = result.current.runs.get('run-1');
    expect(run).toBeDefined();
    expect(run!.steps.get('s1')?.status).toBe('running');
  });

  it('tracks step:completed events', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 1,
        },
      });
      result.current.handleEvent({
        type: 'step:completed',
        payload: { runId: 'run-1', stepId: 's1', status: 'success', durationMs: 500 },
      });
    });

    expect(result.current.runs.get('run-1')!.steps.get('s1')?.status).toBe('success');
  });

  it('tracks run:summary and sets isRunning=false', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 1,
        },
      });
      result.current.handleEvent({
        type: 'run:summary',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          success: true,
          durationMs: 1000,
          filesScanned: 10,
          filesCopied: 5,
          bytesTransferred: 1024,
          errors: 0,
          skipped: 5,
          stepResults: [{ stepId: 's1', stepType: 'source', status: 'success', durationMs: 1000 }],
        },
      });
    });

    const run = result.current.runs.get('run-1')!;
    expect(run.isRunning).toBe(false);
    expect(run.summary?.success).toBe(true);
  });

  it('appends step:log entries up to MAX_LOGS', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'copy',
          stepIndex: 0,
          totalSteps: 1,
        },
      });
      result.current.handleEvent({
        type: 'step:log',
        payload: {
          runId: 'run-1',
          stepId: 's1',
          timestamp: Date.now(),
          message: 'copying file.txt',
          level: 'info',
        },
      });
    });

    expect(result.current.runs.get('run-1')!.steps.get('s1')?.logs).toHaveLength(1);
  });

  it('carries a step:log error code through to the log entry', () => {
    // Without this the code stops at the hook and `LiveLog` can never show the
    // translated explanation — the D18 wiring is only as good as its weakest
    // link, and this is the middle one.
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'backup',
          stepIndex: 0,
          totalSteps: 1,
        },
      });
      result.current.handleEvent({
        type: 'step:log',
        payload: {
          runId: 'run-1',
          stepId: 's1',
          timestamp: 1709300000000,
          message: 'Found 3 file(s) but none of them could be read',
          level: 'error',
          code: 'BACKUP_ALL_FILES_UNREADABLE',
        },
      });
    });

    const logs = result.current.runs.get('run-1')!.steps.get('s1')!.logs;
    expect(logs[0]?.code).toBe('BACKUP_ALL_FILES_UNREADABLE');
  });

  it('leaves the code absent on an ordinary log line', () => {
    const { result } = renderHook(() => useWorkflowProgress());
    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'copy',
          stepIndex: 0,
          totalSteps: 1,
        },
      });
      result.current.handleEvent({
        type: 'step:log',
        payload: {
          runId: 'run-1',
          stepId: 's1',
          timestamp: 1709300000000,
          message: 'copying file.txt',
          level: 'info',
        },
      });
    });
    expect(result.current.runs.get('run-1')!.steps.get('s1')!.logs[0]).not.toHaveProperty('code');
  });

  it('applies step:progress events to the step (FUNC-S-51)', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:started',
        payload: {
          runId: 'run-1',
          workflowId: 'wf-1',
          stepId: 's1',
          stepType: 'copy',
          stepIndex: 0,
          totalSteps: 1,
        },
      });
    });

    // Before the progress event, the counters are at their init values.
    const initial = result.current.runs.get('run-1')!.steps.get('s1')!;
    expect(initial.filesCopied).toBe(0);
    expect(initial.filesTotal).toBe(0);
    expect(initial.currentFile).toBe('');

    act(() => {
      result.current.handleEvent({
        type: 'step:progress',
        payload: {
          runId: 'run-1',
          stepId: 's1',
          filesCopied: 7,
          filesTotal: 20,
          currentFile: 'docs/report.pdf',
        },
      });
    });

    const step = result.current.runs.get('run-1')!.steps.get('s1')!;
    expect(step.filesCopied).toBe(7);
    expect(step.filesTotal).toBe(20);
    expect(step.currentFile).toBe('docs/report.pdf');
  });

  it('ignores a step:progress event for an unknown run', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:progress',
        payload: {
          runId: 'nope',
          stepId: 's1',
          filesCopied: 1,
          filesTotal: 1,
          currentFile: 'x',
        },
      });
    });

    expect(result.current.runs.size).toBe(0);
  });

  it('ignores non-step events', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'job:started',
        payload: { runId: 'run-1', jobId: 'j1' },
      });
    });

    expect(result.current.runs.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// W2-16 — the card must follow the CURRENT run, not the first one ever seen
// ---------------------------------------------------------------------------
// `runs` is keyed by run id and keeps every run of the session. `JobsPage`
// used to take the first entry whose `workflowId` matched, which from the
// second run onwards is a FINISHED run: the Sicherung card then showed no
// running state, no progress and no Stop button while the backup was
// actually running.
// ---------------------------------------------------------------------------

describe('currentRunForWorkflow', () => {
  function run(id: string, workflowId: string, isRunning: boolean): WorkflowRunProgress {
    return { runId: id, workflowId, steps: new Map(), summary: null, isRunning };
  }

  it('returns the running run, not the finished earlier one', () => {
    const runs = new Map([
      ['wf-run-1', run('wf-run-1', 'wf-1', false)],
      ['wf-run-2', run('wf-run-2', 'wf-1', true)],
    ]);
    expect(currentRunForWorkflow(runs, 'wf-1')?.runId).toBe('wf-run-2');
  });

  it('returns the newest run when none is running', () => {
    const runs = new Map([
      ['wf-run-1', run('wf-run-1', 'wf-1', false)],
      ['wf-run-2', run('wf-run-2', 'wf-1', false)],
    ]);
    expect(currentRunForWorkflow(runs, 'wf-1')?.runId).toBe('wf-run-2');
  });

  it('ignores runs of other workflows', () => {
    const runs = new Map([
      ['wf-run-1', run('wf-run-1', 'wf-other', true)],
      ['wf-run-2', run('wf-run-2', 'wf-1', false)],
    ]);
    expect(currentRunForWorkflow(runs, 'wf-1')?.runId).toBe('wf-run-2');
    expect(currentRunForWorkflow(runs, 'wf-missing')).toBeUndefined();
  });
});
