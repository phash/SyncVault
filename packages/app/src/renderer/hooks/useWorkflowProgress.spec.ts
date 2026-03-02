import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWorkflowProgress } from './useWorkflowProgress.js';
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
      } as ServiceEvent);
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
      } as ServiceEvent);
      result.current.handleEvent({
        type: 'step:completed',
        payload: { runId: 'run-1', stepId: 's1', status: 'success', durationMs: 500 },
      } as ServiceEvent);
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
      } as ServiceEvent);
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
      } as ServiceEvent);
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
      } as ServiceEvent);
      result.current.handleEvent({
        type: 'step:log',
        payload: {
          runId: 'run-1',
          stepId: 's1',
          timestamp: Date.now(),
          message: 'copying file.txt',
          level: 'info',
        },
      } as ServiceEvent);
    });

    expect(result.current.runs.get('run-1')!.steps.get('s1')?.logs).toHaveLength(1);
  });

  it('ignores non-step events', () => {
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'job:started',
        payload: { runId: 'run-1', jobId: 'j1' },
      } as ServiceEvent);
    });

    expect(result.current.runs.size).toBe(0);
  });
});
