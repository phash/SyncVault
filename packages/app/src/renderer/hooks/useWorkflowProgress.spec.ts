import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  currentRunForWorkflow,
  markRunsDisconnected,
  reduceWorkflowEvent,
  useWorkflowProgress,
  MAX_FINISHED_RUNS,
} from './useWorkflowProgress.js';
import type { WorkflowRunProgress } from './useWorkflowProgress.js';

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
          throughputBytes: 0,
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

  it('creates the run entry on a step:progress event for an unknown run (APP-18)', () => {
    // The tracker may first hear of a run mid-flight (renderer reload, the
    // step:started event arrived before the socket reconnected). Dropping
    // every later event left the card with no running state for the rest of
    // the run.
    const { result } = renderHook(() => useWorkflowProgress());

    act(() => {
      result.current.handleEvent({
        type: 'step:progress',
        payload: {
          runId: 'late',
          stepId: 's1',
          filesCopied: 1,
          filesTotal: 4,
          currentFile: 'x',
        },
      });
    });

    const run = result.current.runs.get('late');
    expect(run?.isRunning).toBe(true);
    expect(run?.steps.get('s1')?.filesTotal).toBe(4);
  });

  it('creates the run on a step:log for an unknown run and learns the workflowId from run:summary', () => {
    const { result } = renderHook(() => useWorkflowProgress());
    act(() => {
      result.current.handleEvent({
        type: 'step:log',
        payload: { runId: 'late', stepId: 's1', timestamp: 1, message: 'm', level: 'warn' },
      });
    });
    expect(result.current.runs.get('late')?.steps.get('s1')?.logs).toHaveLength(1);

    act(() => {
      result.current.handleEvent({
        type: 'run:summary',
        payload: {
          runId: 'late',
          workflowId: 'wf-9',
          success: true,
          durationMs: 1,
          filesScanned: 0,
          filesCopied: 0,
          bytesTransferred: 0,
          errors: 0,
          skipped: 0,
          stepResults: [],
          throughputBytes: 0,
        },
      });
    });
    const run = result.current.runs.get('late')!;
    expect(run.workflowId).toBe('wf-9');
    expect(run.isRunning).toBe(false);
  });

  it('keeps the LAST 200 log lines, not the first 200 (APP-18)', () => {
    const { result } = renderHook(() => useWorkflowProgress());
    act(() => {
      for (let i = 0; i < 250; i++) {
        result.current.handleEvent({
          type: 'step:log',
          payload: { runId: 'r', stepId: 's1', timestamp: i, message: `line ${i}`, level: 'info' },
        });
      }
    });
    const logs = result.current.runs.get('r')!.steps.get('s1')!.logs;
    expect(logs).toHaveLength(200);
    expect(logs[0]?.message).toBe('line 50');
    expect(logs[199]?.message).toBe('line 249');
  });

  it('never evicts warn/error lines to make room for info lines (APP-18)', () => {
    const { result } = renderHook(() => useWorkflowProgress());
    act(() => {
      result.current.handleEvent({
        type: 'step:log',
        payload: { runId: 'r', stepId: 's1', timestamp: 0, message: 'disk full', level: 'error' },
      });
      result.current.handleEvent({
        type: 'step:log',
        payload: { runId: 'r', stepId: 's1', timestamp: 1, message: 'slow', level: 'warn' },
      });
      for (let i = 0; i < 400; i++) {
        result.current.handleEvent({
          type: 'step:log',
          payload: { runId: 'r', stepId: 's1', timestamp: i + 2, message: `i${i}`, level: 'info' },
        });
      }
    });
    const logs = result.current.runs.get('r')!.steps.get('s1')!.logs;
    expect(logs).toHaveLength(200);
    expect(logs.map((l) => l.message)).toContain('disk full');
    expect(logs.map((l) => l.message)).toContain('slow');
    expect(logs[199]?.message).toBe('i399');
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
    return {
      runId: id,
      workflowId,
      steps: new Map(),
      summary: null,
      isRunning,
      startedAt: 0,
      lastEventAt: 0,
      currentStepId: null,
      currentStepIndex: null,
      totalSteps: null,
      finalStatus: null,
      cancelled: false,
    };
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

// ---------------------------------------------------------------------------
// A run whose run:summary was lost (socket dropped while it ended) must not
// stay "running" forever — card with a Stop button, Settings thinking a job
// is active — and the per-session map must not grow without bound.
// ---------------------------------------------------------------------------

describe('stale and unbounded workflow runs', () => {
  function started(runId: string, workflowId: string): Parameters<typeof reduceWorkflowEvent>[1] {
    return {
      type: 'step:started',
      payload: { runId, workflowId, stepId: 's1', stepType: 'source', stepIndex: 0, totalSteps: 1 },
    };
  }
  function status(activeJobs: string[]): Parameters<typeof reduceWorkflowEvent>[1] {
    return { type: 'service:status', payload: { running: true, activeJobs } };
  }
  function summary(runId: string, workflowId: string): Parameters<typeof reduceWorkflowEvent>[1] {
    return {
      type: 'run:summary',
      payload: {
        runId,
        workflowId,
        success: true,
        durationMs: 1,
        filesScanned: 0,
        filesCopied: 0,
        bytesTransferred: 0,
        errors: 0,
        skipped: 0,
        stepResults: [],
        throughputBytes: 0,
      },
    };
  }

  it('markRunsDisconnected stops every running run from counting as running', () => {
    let runs = reduceWorkflowEvent(new Map(), started('r1', 'wf-1'));
    runs = markRunsDisconnected(runs);
    expect(runs.get('r1')?.isRunning).toBe(false);
    // Nothing running → same reference, no needless re-render.
    expect(markRunsDisconnected(runs)).toBe(runs);
  });

  it('a step event after the reconnect brings a really-running run back', () => {
    let runs = markRunsDisconnected(reduceWorkflowEvent(new Map(), started('r1', 'wf-1')));
    runs = reduceWorkflowEvent(runs, {
      type: 'step:progress',
      payload: { runId: 'r1', stepId: 's1', filesCopied: 1, filesTotal: 2, currentFile: 'a' },
    });
    expect(runs.get('r1')?.isRunning).toBe(true);
  });

  it('service:status (sent on every connect) settles runs the service no longer runs', () => {
    let runs = reduceWorkflowEvent(new Map(), started('r1', 'wf-1'));
    runs = reduceWorkflowEvent(runs, started('r2', 'wf-2'));
    runs = reduceWorkflowEvent(runs, status(['wf-2']));
    expect(runs.get('r1')?.isRunning).toBe(false);
    expect(runs.get('r2')?.isRunning).toBe(true);
    expect(currentRunForWorkflow(runs, 'wf-1')?.isRunning).toBe(false);
  });

  it('service:status revives only the NEWEST summary-less run of an active workflow', () => {
    let runs = reduceWorkflowEvent(new Map(), started('old', 'wf-1'));
    runs = reduceWorkflowEvent(runs, started('new', 'wf-1'));
    runs = markRunsDisconnected(runs);
    runs = reduceWorkflowEvent(runs, status(['wf-1']));
    expect(runs.get('old')?.isRunning).toBe(false);
    expect(runs.get('new')?.isRunning).toBe(true);
  });

  it('service:status never revives a run that has its summary', () => {
    let runs = reduceWorkflowEvent(new Map(), started('r1', 'wf-1'));
    runs = reduceWorkflowEvent(runs, summary('r1', 'wf-1'));
    runs = reduceWorkflowEvent(runs, status(['wf-1']));
    expect(runs.get('r1')?.isRunning).toBe(false);
  });

  it(`keeps only the newest ${MAX_FINISHED_RUNS} finished runs, and every running one`, () => {
    let runs = reduceWorkflowEvent(new Map(), started('live', 'wf-live'));
    for (let i = 0; i < MAX_FINISHED_RUNS + 10; i++) {
      runs = reduceWorkflowEvent(runs, started(`r${i}`, 'wf-1'));
      runs = reduceWorkflowEvent(runs, summary(`r${i}`, 'wf-1'));
    }
    expect(runs.size).toBe(MAX_FINISHED_RUNS + 1);
    expect(runs.get('live')?.isRunning).toBe(true);
    expect(runs.has('r0')).toBe(false);
    expect(runs.has(`r${MAX_FINISHED_RUNS + 9}`)).toBe(true);
  });
});

// F7: only `step:started` and `run:summary` carry the workflow id. A tracker
// that joins a run mid-step (renderer reload during a long copy) created the
// run with workflowId '' — no running card, no Stop button until the next
// step started. The connect-time `service:status` snapshot names what runs;
// when exactly one unclaimed workflow can own exactly one such orphan run, it
// does.
describe('reduceWorkflowEvent — attributing a run joined mid-step (F7)', () => {
  const progress = (runId: string) =>
    ({
      type: 'step:progress',
      payload: { runId, stepId: 'copy', filesCopied: 3, filesTotal: 10, currentFile: 'a.txt' },
    }) as const;
  const ctx = (activeIds: string[], nonWorkflowIds: string[] = []) => ({
    activeIds,
    nonWorkflowIds: new Set(nonWorkflowIds),
  });

  it('gives the orphan run the one active workflow from the connect snapshot', () => {
    const runs = reduceWorkflowEvent(new Map(), progress('r1'), ctx(['wf-1']));
    expect(runs.get('r1')?.workflowId).toBe('wf-1');
    expect(currentRunForWorkflow(runs, 'wf-1')?.isRunning).toBe(true);
  });

  it('attributes on the status snapshot too, when the orphan came first', () => {
    let runs = reduceWorkflowEvent(new Map(), progress('r1'), ctx([]));
    expect(runs.get('r1')?.workflowId).toBe('');
    runs = reduceWorkflowEvent(
      runs,
      { type: 'service:status', payload: { running: true, activeJobs: ['wf-1'] } },
      ctx(['wf-1']),
    );
    expect(runs.get('r1')?.workflowId).toBe('wf-1');
    expect(runs.get('r1')?.isRunning).toBe(true);
  });

  it('ignores ids known to be plain sync jobs', () => {
    const runs = reduceWorkflowEvent(new Map(), progress('r1'), ctx(['job-1', 'wf-1'], ['job-1']));
    expect(runs.get('r1')?.workflowId).toBe('wf-1');
  });

  it('never guesses between two candidates', () => {
    const runs = reduceWorkflowEvent(new Map(), progress('r1'), ctx(['job-x', 'wf-1']));
    expect(runs.get('r1')?.workflowId).toBe('');
  });

  it('never guesses with two orphan runs', () => {
    let runs = reduceWorkflowEvent(new Map(), progress('r1'), ctx([]));
    runs = reduceWorkflowEvent(runs, progress('r2'), ctx(['wf-1']));
    expect(runs.get('r1')?.workflowId).toBe('');
    expect(runs.get('r2')?.workflowId).toBe('');
  });

  it('skips a workflow already claimed by a running run it knows', () => {
    let runs = reduceWorkflowEvent(
      new Map(),
      {
        type: 'step:started',
        payload: {
          runId: 'r0',
          workflowId: 'wf-0',
          stepId: 's',
          stepType: 'source',
          stepIndex: 0,
          totalSteps: 2,
        },
      },
      ctx(['wf-0', 'wf-1']),
    );
    runs = reduceWorkflowEvent(runs, progress('r1'), ctx(['wf-0', 'wf-1']));
    expect(runs.get('r1')?.workflowId).toBe('wf-1');
  });

  it('a later step:started still fills in the id (no context needed)', () => {
    let runs = reduceWorkflowEvent(new Map(), progress('r1'));
    runs = reduceWorkflowEvent(runs, {
      type: 'step:started',
      payload: {
        runId: 'r1',
        workflowId: 'wf-9',
        stepId: 'next',
        stepType: 'backup',
        stepIndex: 1,
        totalSteps: 2,
      },
    });
    expect(runs.get('r1')?.workflowId).toBe('wf-9');
  });
});

// ---------------------------------------------------------------------------
// 0.10.4 B.2: what the live card needs - when the run started, when the
// last event arrived, which step runs, and the step's real percent.
// ---------------------------------------------------------------------------

describe('live card data (B.2)', () => {
  type Event = Parameters<typeof reduceWorkflowEvent>[1];
  const startedEv = (stepId: string, stepIndex: number, stepType: 'source' | 'backup'): Event => ({
    type: 'step:started',
    payload: { runId: 'r1', workflowId: 'wf-1', stepId, stepType, stepIndex, totalSteps: 4 },
  });
  const progressEv = (over: { percent?: number; filesCopied?: number } = {}): Event => ({
    type: 'step:progress',
    payload: {
      runId: 'r1',
      stepId: 'backup-1',
      filesCopied: over.filesCopied ?? 1,
      filesTotal: 4,
      currentFile: 'a/x.bin',
      ...(over.percent === undefined ? {} : { percent: over.percent }),
    },
  });

  it('remembers when the run was first heard of, and never moves it', () => {
    let runs = reduceWorkflowEvent(new Map(), startedEv('source-1', 0, 'source'), undefined, 1_000);
    runs = reduceWorkflowEvent(runs, startedEv('backup-1', 2, 'backup'), undefined, 5_000);
    runs = reduceWorkflowEvent(runs, progressEv(), undefined, 9_000);
    expect(runs.get('r1')?.startedAt).toBe(1_000);
  });

  it('stamps lastEventAt on every step event', () => {
    let runs = reduceWorkflowEvent(new Map(), startedEv('backup-1', 2, 'backup'), undefined, 1_000);
    expect(runs.get('r1')?.lastEventAt).toBe(1_000);
    runs = reduceWorkflowEvent(runs, progressEv(), undefined, 2_000);
    expect(runs.get('r1')?.lastEventAt).toBe(2_000);
    runs = reduceWorkflowEvent(
      runs,
      {
        type: 'step:log',
        payload: { runId: 'r1', stepId: 'backup-1', timestamp: 0, message: 'x', level: 'info' },
      },
      undefined,
      3_000,
    );
    expect(runs.get('r1')?.lastEventAt).toBe(3_000);
    runs = reduceWorkflowEvent(
      runs,
      {
        type: 'step:completed',
        payload: { runId: 'r1', stepId: 'backup-1', status: 'success', durationMs: 5 },
      },
      undefined,
      4_000,
    );
    expect(runs.get('r1')?.lastEventAt).toBe(4_000);
  });

  it('tracks the current step with its position', () => {
    let runs = reduceWorkflowEvent(new Map(), startedEv('source-1', 0, 'source'), undefined, 1);
    runs = reduceWorkflowEvent(runs, startedEv('backup-1', 2, 'backup'), undefined, 2);
    const run = runs.get('r1');
    expect(run?.currentStepId).toBe('backup-1');
    expect(run?.currentStepIndex).toBe(2);
    expect(run?.totalSteps).toBe(4);
  });

  it('stores the percent and keeps it when a later sample carries none', () => {
    let runs = reduceWorkflowEvent(new Map(), startedEv('backup-1', 2, 'backup'), undefined, 1);
    runs = reduceWorkflowEvent(runs, progressEv({ percent: 52 }), undefined, 2);
    expect(runs.get('r1')?.steps.get('backup-1')?.percent).toBe(52);
    runs = reduceWorkflowEvent(runs, progressEv({ filesCopied: 2 }), undefined, 3);
    expect(runs.get('r1')?.steps.get('backup-1')?.percent).toBe(52);
    expect(runs.get('r1')?.steps.get('backup-1')?.filesCopied).toBe(2);
  });

  it('a retried step starts without the old percent', () => {
    let runs = reduceWorkflowEvent(new Map(), startedEv('backup-1', 2, 'backup'), undefined, 1);
    runs = reduceWorkflowEvent(runs, progressEv({ percent: 80 }), undefined, 2);
    runs = reduceWorkflowEvent(runs, startedEv('backup-1', 2, 'backup'), undefined, 3);
    expect(runs.get('r1')?.steps.get('backup-1')?.percent).toBeUndefined();
  });

  it('uses Date.now() when no clock is passed', () => {
    vi.useFakeTimers();
    vi.setSystemTime(42_000);
    try {
      const runs = reduceWorkflowEvent(new Map(), startedEv('backup-1', 2, 'backup'));
      expect(runs.get('r1')?.lastEventAt).toBe(42_000);
      expect(runs.get('r1')?.startedAt).toBe(42_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('transfer speed fields on a step (task 6)', () => {
  const T = 1_760_000_000_000;
  type Payload = Partial<{
    phase: 'pack' | 'hash' | 'copy' | 'verify' | 'confirm' | 'files';
    bytesDone: number;
    bytesTotal: number;
    bytesPerSecond: number;
    approximate: boolean;
    runBytes: number;
  }>;

  function progress(
    prev: Map<string, WorkflowRunProgress>,
    p: Payload,
    now: number,
  ): Map<string, WorkflowRunProgress> {
    return reduceWorkflowEvent(
      prev,
      {
        type: 'step:progress',
        payload: { runId: 'r', stepId: 's', filesCopied: 0, filesTotal: 0, currentFile: '', ...p },
      },
      undefined,
      now,
    );
  }

  function start(): Map<string, WorkflowRunProgress> {
    return reduceWorkflowEvent(
      new Map(),
      {
        type: 'step:started',
        payload: {
          runId: 'r',
          workflowId: 'w',
          stepId: 's',
          stepType: 'backup',
          stepIndex: 0,
          totalSteps: 1,
        },
      },
      undefined,
      T,
    );
  }

  const stepOf = (m: Map<string, WorkflowRunProgress>) => m.get('r')!.steps.get('s')!;

  it('stores phase, bytes, speed, approximate and runBytes, and when bytes last moved', () => {
    let m = start();
    m = progress(
      m,
      {
        phase: 'pack',
        bytesDone: 10,
        bytesTotal: 100,
        bytesPerSecond: 5,
        approximate: true,
        runBytes: 10,
      },
      T + 1000,
    );
    const s = stepOf(m);
    expect(s).toMatchObject({
      phase: 'pack',
      bytesDone: 10,
      bytesTotal: 100,
      bytesPerSecond: 5,
      approximate: true,
      runBytes: 10,
      lastBytesAt: T + 1000,
    });
    // Same bytes again: lastBytesAt does not move.
    m = progress(m, { phase: 'pack', bytesDone: 10, runBytes: 10 }, T + 4000);
    expect(stepOf(m).lastBytesAt).toBe(T + 1000);
    expect(stepOf(m).bytesTotal).toBeUndefined();
    m = progress(m, { phase: 'pack', bytesDone: 20, runBytes: 20 }, T + 5000);
    expect(stepOf(m).lastBytesAt).toBe(T + 5000);
  });

  it('records a finished phase when the phase changes', () => {
    let m = start();
    m = progress(m, { phase: 'pack', bytesDone: 0 }, T);
    m = progress(m, { phase: 'pack', bytesDone: 6_000 }, T + 6000);
    m = progress(m, { phase: 'copy', bytesDone: 0 }, T + 8000);
    const s = stepOf(m);
    expect(s.finishedPhases).toEqual([{ phase: 'pack', bytes: 6_000, durationMs: 8000 }]);
    expect(s.lastBytesAt).toBe(T + 8000);
  });

  it('treats a drop in bytesDone within a phase as a new attempt, not a finished phase', () => {
    let m = start();
    m = progress(m, { phase: 'copy', bytesDone: 0 }, T);
    m = progress(m, { phase: 'copy', bytesDone: 500 }, T + 1000);
    m = progress(m, { phase: 'copy', bytesDone: 0 }, T + 9000);
    const s = stepOf(m);
    expect(s.finishedPhases ?? []).toEqual([]);
    expect(s.lastBytesAt).toBe(T + 9000);
    m = progress(m, { phase: 'copy', bytesDone: 100 }, T + 10_000);
    m = progress(m, { phase: 'verify', bytesDone: 0 }, T + 11_000);
    // The phase ran from the retry on: 2 s, not 11 s.
    expect(stepOf(m).finishedPhases).toEqual([{ phase: 'copy', bytes: 100, durationMs: 2000 }]);
  });

  it('records no finished phase for phases that move no bytes', () => {
    let m = start();
    m = progress(m, { phase: 'hash', bytesDone: 100 }, T);
    m = progress(m, { phase: 'copy', bytesDone: 0 }, T + 1000);
    expect(stepOf(m).finishedPhases ?? []).toEqual([]);
  });

  it('records the last phase when the step completes', () => {
    let m = start();
    m = progress(m, { phase: 'files', bytesDone: 0 }, T);
    m = progress(m, { phase: 'files', bytesDone: 4000 }, T + 4000);
    m = reduceWorkflowEvent(
      m,
      {
        type: 'step:completed',
        payload: { runId: 'r', stepId: 's', status: 'success', durationMs: 4000 },
      },
      undefined,
      T + 4000,
    );
    expect(stepOf(m).finishedPhases).toEqual([{ phase: 'files', bytes: 4000, durationMs: 4000 }]);
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #45 / #46 — the end of a Sicherung run
// ---------------------------------------------------------------------------

type Ev = Parameters<typeof reduceWorkflowEvent>[1];

function reduceAll(events: Ev[]): Map<string, WorkflowRunProgress> {
  return events.reduce((m, e) => reduceWorkflowEvent(m, e), new Map<string, WorkflowRunProgress>());
}

function startedEv(runId: string, stepId: string, stepIndex = 0, totalSteps = 3): Ev {
  return {
    type: 'step:started',
    payload: { runId, workflowId: 'wf-1', stepId, stepType: 'source', stepIndex, totalSteps },
  };
}

function summaryEv(
  runId: string,
  stepResults: Array<{ stepId: string; status: 'success' | 'error' }>,
  success = false,
): Extract<Ev, { type: 'run:summary' }>['payload'] {
  return {
    runId,
    workflowId: 'wf-1',
    success,
    durationMs: 1000,
    filesScanned: 3,
    filesCopied: 0,
    bytesTransferred: 0,
    throughputBytes: 0,
    errors: stepResults.filter((r) => r.status === 'error').length,
    skipped: 0,
    stepResults: stepResults.map((r) => ({ ...r, stepType: 'x', durationMs: 1 })),
  };
}

function finishedEv(
  runId: string,
  status: string,
  summary: Extract<Ev, { type: 'run:summary' }>['payload'],
): Ev {
  return {
    type: 'workflow:finished',
    payload: { workflowId: 'wf-1', runId, status, cancelled: status === 'cancelled', summary },
  };
}

describe('the end of a Sicherung run (#45 / #46)', () => {
  it('a step that only logged "not started" is pending, not running (#45)', () => {
    const runs = reduceAll([
      startedEv('r1', 'source-1'),
      {
        type: 'step:completed',
        payload: { runId: 'r1', stepId: 'source-1', status: 'error', durationMs: 5 },
      },
      {
        type: 'step:log',
        payload: {
          runId: 'r1',
          stepId: 'backup',
          message: 'Step not started: the run was cancelled',
          level: 'warn',
          timestamp: 1,
        },
      },
    ]);
    expect(runs.get('r1')?.steps.get('backup')?.status).toBe('pending');
  });

  it('run:summary settles every step: none stays running (#45)', () => {
    const runs = reduceAll([
      startedEv('r1', 'source-1'),
      startedEv('r1', 'filter-1', 1),
      {
        type: 'run:summary',
        payload: summaryEv('r1', [
          { stepId: 'source-1', status: 'error' },
          { stepId: 'backup', status: 'error' },
        ]),
      },
    ]);
    const steps = [...(runs.get('r1')?.steps.values() ?? [])];
    expect(steps.some((s) => s.status === 'running')).toBe(false);
    expect(runs.get('r1')?.steps.get('backup')?.status).toBe('error');
    expect(runs.get('r1')?.steps.get('source-1')?.status).toBe('error');
  });

  it('workflow:finished marks a cancelled run as cancelled (#45)', () => {
    const summary = summaryEv('r1', [{ stepId: 'source-1', status: 'error' }]);
    const runs = reduceAll([
      startedEv('r1', 'source-1'),
      { type: 'run:summary', payload: summary },
      finishedEv('r1', 'cancelled', summary),
    ]);
    const run = runs.get('r1');
    expect(run?.cancelled).toBe(true);
    expect(run?.finalStatus).toBe('cancelled');
    expect(run?.isRunning).toBe(false);
  });

  it('workflow:finished without run:summary ends the run with its summary (#46)', () => {
    const synthetic = summaryEv('r1', []);
    const runs = reduceAll([startedEv('r1', 'source-1'), finishedEv('r1', 'error', synthetic)]);
    const run = runs.get('r1');
    expect(run?.isRunning).toBe(false);
    expect(run?.summary).toEqual(synthetic);
    expect(run?.steps.get('source-1')?.status).not.toBe('running');
  });

  it('a late step event after workflow:finished does not revive the run (#46)', () => {
    const runs = reduceAll([
      startedEv('r1', 'source-1'),
      finishedEv('r1', 'error', summaryEv('r1', [])),
      {
        type: 'step:log',
        payload: { runId: 'r1', stepId: 'source-1', message: 'x', level: 'info', timestamp: 2 },
      },
    ]);
    expect(runs.get('r1')?.isRunning).toBe(false);
  });

  it('keeps the executor summary when run:summary came first (#46)', () => {
    const real = summaryEv('r1', [{ stepId: 'source-1', status: 'success' }], true);
    const runs = reduceAll([
      startedEv('r1', 'source-1'),
      { type: 'run:summary', payload: real },
      finishedEv('r1', 'success', summaryEv('r1', [])),
    ]);
    expect(runs.get('r1')?.summary).toBe(real);
  });

  it('workflow:finished for an unknown run changes nothing (#46)', () => {
    const prev = new Map<string, WorkflowRunProgress>();
    expect(reduceWorkflowEvent(prev, finishedEv('rx', 'success', summaryEv('rx', [])))).toBe(prev);
  });
});

// Review 2026-11-12 #126: after a Stop the interrupted step reads
// "abgebrochen", not "fehlgeschlagen", and a step that never ran reads
// "nicht ausgeführt", not "wartet".
describe('step statuses after the run ended (#126)', () => {
  function completedEv(runId: string, stepId: string, code?: string): Ev[] {
    return [
      {
        type: 'step:log',
        payload: {
          runId,
          stepId,
          message: 'Cancelled after 3 of 9 file(s)',
          level: 'error',
          timestamp: 2,
          ...(code === undefined ? {} : { code }),
        },
      },
      { type: 'step:completed', payload: { runId, stepId, status: 'error', durationMs: 5 } },
    ];
  }

  it('a cancelled run: the interrupted step is cancelled, a never-run step skipped', () => {
    const summary = summaryEv('r1', [
      { stepId: 'source-1', status: 'success' },
      { stepId: 'backup', status: 'error' },
    ]);
    const runs = reduceAll([
      startedEv('r1', 'source-1'),
      {
        type: 'step:completed',
        payload: { runId: 'r1', stepId: 'source-1', status: 'success', durationMs: 1 },
      },
      startedEv('r1', 'backup', 1),
      ...completedEv('r1', 'backup', 'WORKFLOW_ABORTED'),
      {
        type: 'step:log',
        payload: {
          runId: 'r1',
          stepId: 'retention',
          message: 'Step not started: the run was cancelled',
          level: 'warn',
          timestamp: 3,
          code: 'WORKFLOW_ABORTED',
        },
      },
      { type: 'run:summary', payload: summary },
      finishedEv('r1', 'cancelled', summary),
    ]);
    const steps = runs.get('r1')?.steps;
    expect(steps?.get('source-1')?.status).toBe('success');
    expect(steps?.get('backup')?.status).toBe('cancelled');
    expect(steps?.get('retention')?.status).toBe('cancelled');
  });

  it('a failed run: the failed step stays an error, a pending one is skipped', () => {
    const summary = summaryEv('r1', [{ stepId: 'backup', status: 'error' }]);
    const runs = reduceAll([
      startedEv('r1', 'backup'),
      ...completedEv('r1', 'backup', 'BACKUP_VERIFY_MISMATCH'),
      {
        type: 'step:log',
        payload: { runId: 'r1', stepId: 'later', message: 'x', level: 'info', timestamp: 3 },
      },
      { type: 'run:summary', payload: summary },
      finishedEv('r1', 'error', summary),
    ]);
    expect(runs.get('r1')?.steps.get('backup')?.status).toBe('error');
    expect(runs.get('r1')?.steps.get('later')?.status).toBe('skipped');
  });

  it('a step that failed before the cancel stays an error', () => {
    const summary = summaryEv('r1', [
      { stepId: 'a', status: 'error' },
      { stepId: 'b', status: 'error' },
    ]);
    const runs = reduceAll([
      startedEv('r1', 'a'),
      ...completedEv('r1', 'a', 'FILE_IN_USE'),
      startedEv('r1', 'b', 1),
      ...completedEv('r1', 'b', 'WORKFLOW_ABORTED'),
      { type: 'run:summary', payload: summary },
      finishedEv('r1', 'cancelled', summary),
    ]);
    expect(runs.get('r1')?.steps.get('a')?.status).toBe('error');
    expect(runs.get('r1')?.steps.get('b')?.status).toBe('cancelled');
  });

  // Review of fix run 4: a Sicherung over two folders, stopped while both
  // sources run. run:summary already settled the running steps to 'error',
  // so the one without the focus read "fehlgeschlagen".
  it('every step running at the Stop is cancelled, not only the focus step', () => {
    const summary = summaryEv('r1', [
      { stepId: 'source-1', status: 'error' },
      { stepId: 'source-2', status: 'error' },
    ]);
    const runs = reduceAll([
      startedEv('r1', 'source-1', 0),
      startedEv('r1', 'source-2', 1),
      { type: 'run:summary', payload: summary },
      finishedEv('r1', 'cancelled', summary),
    ]);
    expect(runs.get('r1')?.steps.get('source-1')?.status).toBe('cancelled');
    expect(runs.get('r1')?.steps.get('source-2')?.status).toBe('cancelled');
  });

  it('a step that ended with its own abort code at the Stop is cancelled', () => {
    const summary = summaryEv('r1', [
      { stepId: 'source-1', status: 'error' },
      { stepId: 'backup', status: 'error' },
    ]);
    const runs = reduceAll([
      startedEv('r1', 'backup', 0),
      startedEv('r1', 'source-1', 1),
      ...completedEv('r1', 'backup', 'BACKUP_ABORTED'),
      { type: 'run:summary', payload: summary },
      finishedEv('r1', 'cancelled', summary),
    ]);
    expect(runs.get('r1')?.steps.get('backup')?.status).toBe('cancelled');
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 #44 — focus step of a run joined mid-step
// ---------------------------------------------------------------------------

function progressEv(runId: string, stepId: string, percent?: number): Ev {
  return {
    type: 'step:progress',
    payload: {
      runId,
      stepId,
      filesCopied: 1,
      filesTotal: 10,
      currentFile: 'a.txt',
      ...(percent === undefined ? {} : { percent }),
      phase: 'pack',
      bytesDone: 400,
      bytesTotal: 1000,
    },
  };
}

describe('focus step of a run joined mid-step (#44)', () => {
  it('a lone step:progress names its step as the current one', () => {
    const run = reduceAll([progressEv('r1', 'backup-1', 40)]).get('r1');
    expect(run?.currentStepId).toBe('backup-1');
    expect(run?.currentStepIndex).toBeNull();
    expect(run?.totalSteps).toBeNull();
  });

  it('a lone step:log names its step as the current one', () => {
    const run = reduceAll([
      {
        type: 'step:log',
        payload: { runId: 'r1', stepId: 'copy-1', message: 'x', level: 'info', timestamp: 1 },
      },
    ]).get('r1');
    expect(run?.currentStepId).toBe('copy-1');
  });

  it('moves on from a completed step to the one reporting progress (reconnect)', () => {
    const run = reduceAll([
      startedEv('r1', 's1', 0, 3),
      {
        type: 'step:completed',
        payload: { runId: 'r1', stepId: 's1', status: 'success', durationMs: 5 },
      },
      progressEv('r1', 's2'),
    ]).get('r1');
    expect(run?.currentStepId).toBe('s2');
    expect(run?.currentStepIndex).toBeNull();
    expect(run?.totalSteps).toBeNull();
  });

  it('keeps the focus on a running step while a parallel one reports', () => {
    const run = reduceAll([
      startedEv('r1', 's1', 0, 3),
      startedEv('r1', 's2', 1, 3),
      progressEv('r1', 's1'),
    ]).get('r1');
    expect(run?.currentStepId).toBe('s2');
    expect(run?.currentStepIndex).toBe(1);
    expect(run?.totalSteps).toBe(3);
  });

  it('a late log line of a finished step does not take the focus', () => {
    const run = reduceAll([
      startedEv('r1', 's1', 0, 3),
      {
        type: 'step:completed',
        payload: { runId: 'r1', stepId: 's1', status: 'success', durationMs: 5 },
      },
      startedEv('r1', 's2', 1, 3),
      {
        type: 'step:log',
        payload: { runId: 'r1', stepId: 's1', message: 'late', level: 'info', timestamp: 1 },
      },
    ]).get('r1');
    expect(run?.currentStepId).toBe('s2');
  });

  it('step:completed alone sets no focus; step:started overrides it', () => {
    const afterCompleted = reduceAll([
      {
        type: 'step:completed',
        payload: { runId: 'r1', stepId: 's1', status: 'success', durationMs: 5 },
      },
    ]);
    expect(afterCompleted.get('r1')?.currentStepId).toBeNull();
    const run = reduceWorkflowEvent(afterCompleted, startedEv('r1', 's2', 1, 3)).get('r1');
    expect(run?.currentStepId).toBe('s2');
    expect(run?.currentStepIndex).toBe(1);
  });

  it('takes the workflow id from the step event (#44 with #48)', () => {
    const run = reduceAll([
      {
        type: 'step:progress',
        payload: {
          runId: 'r1',
          workflowId: 'wf-9',
          stepId: 'backup-1',
          filesCopied: 1,
          filesTotal: 2,
          currentFile: '',
        },
      },
    ]).get('r1');
    expect(run?.workflowId).toBe('wf-9');
  });
});

// Review 2026-11-12 #12: a Sicherung is a running run from the moment the
// service registered it — before its drive probe and its first step.
describe('workflow:started (#12)', () => {
  it('creates a running run for the workflow without any step', () => {
    const runs = reduceAll([
      { type: 'workflow:started', payload: { workflowId: 'wf-9', runId: 'r9', origin: 'manual' } },
    ]);
    const run = runs.get('r9');
    expect(run?.isRunning).toBe(true);
    expect(run?.workflowId).toBe('wf-9');
    expect(run?.currentStepId).toBeNull();
  });

  it('the first step then continues the same run', () => {
    const runs = reduceAll([
      { type: 'workflow:started', payload: { workflowId: 'wf-1', runId: 'r1', origin: 'manual' } },
      startedEv('r1', 'source-1'),
    ]);
    expect(runs.size).toBe(1);
    expect(runs.get('r1')?.currentStepId).toBe('source-1');
  });
});
