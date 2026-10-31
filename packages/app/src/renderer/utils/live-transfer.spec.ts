import { describe, it, expect } from 'vitest';
import type { SyncProgress } from '@syncvault/core';
import type { StepProgress, WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
import {
  deriveSyncLive,
  deriveWorkflowLive,
  formatStallDuration,
  nextSyncTrack,
  type SyncTrack,
} from './live-transfer.js';

const T = 1_760_000_000_000;

function step(over: Partial<StepProgress> = {}): StepProgress {
  return {
    stepId: 's1',
    stepType: 'backup',
    status: 'running',
    filesCopied: 0,
    filesTotal: 0,
    currentFile: '',
    logs: [],
    durationMs: 0,
    ...over,
  };
}

function run(steps: StepProgress[], over: Partial<WorkflowRunProgress> = {}): WorkflowRunProgress {
  return {
    runId: 'r1',
    workflowId: 'w1',
    steps: new Map(steps.map((s) => [s.stepId, s])),
    summary: null,
    isRunning: true,
    startedAt: T,
    lastEventAt: T,
    currentStepId: steps[steps.length - 1]?.stepId ?? null,
    currentStepIndex: 0,
    totalSteps: steps.length,
    ...over,
  };
}

describe('formatStallDuration', () => {
  it('reads seconds below a minute, whole minutes above', () => {
    expect(formatStallDuration(4_500)).toBe('4 s');
    expect(formatStallDuration(59_999)).toBe('59 s');
    expect(formatStallDuration(120_000)).toBe('2 min');
    expect(formatStallDuration(150_000)).toBe('2 min');
  });
});

describe('deriveWorkflowLive', () => {
  it('reads Jetzt from the event and Ø from the run bytes over the run time', () => {
    const live = deriveWorkflowLive(
      run([
        step({
          phase: 'copy',
          bytesDone: 50,
          bytesTotal: 200,
          bytesPerSecond: 1000,
          runBytes: 10_000,
          lastBytesAt: T + 9_500,
        }),
      ]),
      T,
      T + 10_000,
    );
    expect(live.current).toBe(1000);
    expect(live.average).toBe(1000);
    expect(live.approximate).toBe(false);
    expect(live.stalledForMs).toBeNull();
    expect(live.bigFile).toBeNull();
    expect(live.phaseLabel).toBe('copy');
    expect(live.showSpeed).toBe(true);
    expect(live.bytesDone).toBe(50);
    expect(live.bytesTotal).toBe(200);
    expect(live.percent).toBe(25);
  });

  it('a byte-moving phase whose bytes stopped is a stall with Jetzt 0', () => {
    const live = deriveWorkflowLive(
      run([step({ phase: 'copy', bytesDone: 50, bytesPerSecond: 900, lastBytesAt: T })]),
      T,
      T + 5_000,
    );
    expect(live.current).toBe(0);
    expect(live.stalledForMs).toBe(5_000);
  });

  it('never stalls an approximate pack', () => {
    const live = deriveWorkflowLive(
      run([
        step({ phase: 'pack', approximate: true, bytesDone: 5, bytesPerSecond: 7, lastBytesAt: T }),
      ]),
      T,
      T + 30_000,
    );
    expect(live.stalledForMs).toBeNull();
    expect(live.approximate).toBe(true);
    expect(live.current).toBe(7);
  });

  it('a zip pack without a live speed shows no Jetzt number', () => {
    const live = deriveWorkflowLive(
      run([step({ phase: 'pack', approximate: true, bytesDone: 5, lastBytesAt: T })]),
      T,
      T + 1_000,
    );
    expect(live.current).toBeNull();
    expect(live.showSpeed).toBe(true);
  });

  it('hash and confirm show no speed and never stall', () => {
    for (const phase of ['hash', 'confirm'] as const) {
      const live = deriveWorkflowLive(
        run([step({ phase, bytesDone: 5, lastBytesAt: T })]),
        T,
        T + 60_000,
      );
      expect(live.showSpeed).toBe(false);
      expect(live.stalledForMs).toBeNull();
      expect(live.phaseLabel).toBe(phase);
    }
  });

  it('a step without transfer fields shows no speed', () => {
    const live = deriveWorkflowLive(run([step({ filesCopied: 1, filesTotal: 4 })]), T, T + 1000);
    expect(live.showSpeed).toBe(false);
    expect(live.average).toBeNull();
    expect(live.percent).toBe(25);
  });

  it('sums Jetzt and run bytes across running steps; finished steps keep their run bytes', () => {
    const live = deriveWorkflowLive(
      run([
        step({ stepId: 'done', status: 'success', phase: 'copy', runBytes: 4_000 }),
        step({
          stepId: 'a',
          phase: 'copy',
          bytesDone: 1,
          bytesPerSecond: 300,
          runBytes: 3_000,
          lastBytesAt: T + 1_900,
        }),
        step({
          stepId: 'b',
          phase: 'files',
          bytesDone: 1,
          bytesPerSecond: 200,
          runBytes: 3_000,
          lastBytesAt: T + 1_900,
        }),
      ]),
      T,
      T + 2_000,
    );
    expect(live.current).toBe(500);
    expect(live.average).toBe(5_000);
    expect(live.runningSteps).toBe(2);
  });

  it('with parallel steps a stall shows only when every moving step stalled', () => {
    const steps = [
      step({ stepId: 'a', phase: 'copy', bytesDone: 1, bytesPerSecond: 300, lastBytesAt: T }),
      step({
        stepId: 'b',
        phase: 'copy',
        bytesDone: 1,
        bytesPerSecond: 200,
        lastBytesAt: T + 9_000,
      }),
    ];
    const one = deriveWorkflowLive(run(steps), T, T + 10_000);
    expect(one.stalledForMs).toBeNull();
    expect(one.current).toBe(200);
    const both = deriveWorkflowLive(run(steps), T, T + 20_000);
    expect(both.stalledForMs).toBe(11_000);
    expect(both.current).toBe(0);
  });

  it('prefers the step percent (7-Zip) for the bar', () => {
    const live = deriveWorkflowLive(
      run([step({ percent: 52.4, phase: 'pack', bytesDone: 1, bytesTotal: 10 })]),
      T,
      T + 1000,
    );
    expect(live.percent).toBe(52);
  });
});

function sample(over: Partial<SyncProgress> = {}): SyncProgress {
  return {
    runId: 'run',
    currentFile: 'x.txt',
    filesTotal: 10,
    filesCopied: 1,
    bytesTotal: 1000,
    bytesCopied: 100,
    bytesPerSecond: 50,
    runStartedAt: T,
    ...over,
  };
}

describe('nextSyncTrack + deriveSyncLive', () => {
  it('Ø is bytesCopied over the time since runStartedAt', () => {
    const track = nextSyncTrack(null, sample(), T + 1000);
    const live = deriveSyncLive(sample({ bytesCopied: 4000, bytesTotal: 8000 }), track, T + 2000);
    expect(live.average).toBe(2000);
    expect(live.current).toBe(50);
    expect(live.percent).toBe(50);
  });

  it('no runStartedAt → no Ø', () => {
    const p = sample({ runStartedAt: undefined });
    expect(deriveSyncLive(p, nextSyncTrack(null, p, T), T + 1000).average).toBeNull();
  });

  it('stalls when bytesCopied did not change for more than the window', () => {
    let track: SyncTrack = nextSyncTrack(null, sample(), T);
    track = nextSyncTrack(track, sample({ filesCopied: 2 }), T + 2_000);
    expect(track.lastBytesAt).toBe(T);
    const live = deriveSyncLive(sample(), track, T + 3_500);
    expect(live.stalledForMs).toBe(3_500);
    expect(live.current).toBe(0);
    track = nextSyncTrack(track, sample({ bytesCopied: 200 }), T + 3_600);
    expect(deriveSyncLive(sample({ bytesCopied: 200 }), track, T + 3_700).stalledForMs).toBeNull();
  });

  it('no stall once every planned byte is copied (the deletes run)', () => {
    const p = sample({ bytesCopied: 1000 });
    expect(deriveSyncLive(p, nextSyncTrack(null, p, T), T + 60_000).stalledForMs).toBeNull();
  });

  it('a big file in flight is kept until its own post-copy sample arrives', () => {
    let track = nextSyncTrack(null, sample({ currentFile: 'big/a.iso', currentFileBytes: 4e9 }), T);
    expect(track.bigFile).toEqual({ path: 'big/a.iso', name: 'a.iso', bytes: 4e9 });
    // Another worker's post-copy sample: the big file is still running.
    track = nextSyncTrack(track, sample({ currentFile: 'small.txt', bytesCopied: 150 }), T + 100);
    expect(track.bigFile?.name).toBe('a.iso');
    const live = deriveSyncLive(sample(), track, T + 60_000);
    expect(live.bigFile).toEqual({ name: 'a.iso', bytes: 4e9 });
    expect(live.stalledForMs).toBeNull();
    // Its own sample without currentFileBytes: done.
    track = nextSyncTrack(
      track,
      sample({ currentFile: 'big/a.iso', bytesCopied: 4e9 }),
      T + 70_000,
    );
    expect(track.bigFile).toBeNull();
  });

  it('a new run starts a fresh track', () => {
    const first = nextSyncTrack(null, sample({ currentFile: 'a.iso', currentFileBytes: 1e9 }), T);
    const next = nextSyncTrack(first, sample({ runId: 'other' }), T + 5_000);
    expect(next.bigFile).toBeNull();
    expect(next.lastBytesAt).toBe(T + 5_000);
  });
});
