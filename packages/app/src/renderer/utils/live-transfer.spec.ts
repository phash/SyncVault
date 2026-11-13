import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { SyncProgress } from '@syncvault/core';
import type { StepProgress, WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
import { reduceWorkflowEvent } from '../hooks/useWorkflowProgress.js';
import {
  curveSpeed,
  deriveSyncLive,
  deriveWorkflowLive,
  formatStallDuration,
  nextSyncTrack,
  syncFilesDone,
  useNow,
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
    finalStatus: null,
    cancelled: false,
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

  it('a streamed phase at 100 % is not a stall (datasync / rename / re-hash pending)', () => {
    const live = deriveWorkflowLive(
      run([
        step({
          phase: 'copy',
          bytesDone: 200,
          bytesTotal: 200,
          bytesPerSecond: 900,
          lastBytesAt: T,
        }),
      ]),
      T,
      T + 5_000,
    );
    expect(live.stalledForMs).toBeNull();
    expect(live.current).not.toBe(0);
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

  it('uses the step percent (7-Zip) for the bar while packing', () => {
    const live = deriveWorkflowLive(
      run([step({ percent: 52.4, phase: 'pack', bytesDone: 1, bytesTotal: 10 })]),
      T,
      T + 1000,
    );
    expect(live.percent).toBe(52);
  });

  it('after packing the bar follows the phase bytes, not the 100 % the pack left (R8)', () => {
    const live = deriveWorkflowLive(
      run([
        step({
          percent: 100,
          phase: 'copy',
          bytesDone: 2e9,
          bytesTotal: 30e9,
          bytesPerSecond: 1,
          lastBytesAt: T + 900,
        }),
      ]),
      T,
      T + 1000,
    );
    expect(live.percent).toBe(7);
  });

  it('keeps the step percent when a later phase has no total', () => {
    const live = deriveWorkflowLive(
      run([step({ percent: 100, phase: 'copy', bytesDone: 2e9, lastBytesAt: T })]),
      T,
      T + 1000,
    );
    expect(live.percent).toBe(100);
  });

  describe("the 'files' phase counts on completion (R6)", () => {
    const filesStep = (lastBytesAt: number) =>
      step({
        phase: 'files',
        bytesDone: 10,
        bytesPerSecond: 500,
        lastBytesAt,
        currentFile: 'docs/big.pdf',
      });

    it('quiet 10 s → the file in flight, no stall', () => {
      const live = deriveWorkflowLive(run([filesStep(T)]), T, T + 10_000);
      expect(live.stalledForMs).toBeNull();
      expect(live.noFileDoneForMs).toBeNull();
      expect(live.inFlight).toBe('big.pdf');
    });

    it('quiet 70 s → no file done for 70 s', () => {
      const live = deriveWorkflowLive(run([filesStep(T)]), T, T + 70_000);
      expect(live.stalledForMs).toBeNull();
      expect(live.inFlight).toBeNull();
      expect(live.noFileDoneForMs).toBe(70_000);
      expect(live.current).toBe(0);
    });

    it('a streamed copy phase still stalls after 5 s (unchanged)', () => {
      const live = deriveWorkflowLive(
        run([step({ phase: 'copy', bytesDone: 1, bytesPerSecond: 9, lastBytesAt: T })]),
        T,
        T + 5_000,
      );
      expect(live.stalledForMs).toBe(5_000);
      expect(live.inFlight).toBeNull();
      expect(live.noFileDoneForMs).toBeNull();
    });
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

  it('never shows 0 B/s: quiet 10 s names the file in flight (R6)', () => {
    let track: SyncTrack = nextSyncTrack(null, sample({ currentFile: 'a/b.dat' }), T);
    track = nextSyncTrack(track, sample({ currentFile: 'a/b.dat', filesCopied: 2 }), T + 2_000);
    expect(track.lastBytesAt).toBe(T);
    const live = deriveSyncLive(sample({ currentFile: 'a/b.dat' }), track, T + 10_000);
    expect(live.stalledForMs).toBeNull();
    expect(live.noFileDoneForMs).toBeNull();
    expect(live.inFlight).toBe('b.dat');
    track = nextSyncTrack(track, sample({ bytesCopied: 200 }), T + 10_100);
    expect(deriveSyncLive(sample({ bytesCopied: 200 }), track, T + 10_200).inFlight).toBeNull();
  });

  it('quiet 70 s says honestly that no file finished', () => {
    const p = sample();
    const live = deriveSyncLive(p, nextSyncTrack(null, p, T), T + 70_000);
    expect(live.stalledForMs).toBeNull();
    expect(live.inFlight).toBeNull();
    expect(live.noFileDoneForMs).toBe(70_000);
    expect(live.current).toBe(0);
  });

  it('nothing to report once every planned byte is copied (the deletes run)', () => {
    const p = sample({ bytesCopied: 1000 });
    const live = deriveSyncLive(p, nextSyncTrack(null, p, T), T + 90_000);
    expect(live.stalledForMs).toBeNull();
    expect(live.noFileDoneForMs).toBeNull();
    expect(live.inFlight).toBeNull();
  });

  // Review 2026-11-12 #105: a run that only deletes moves no bytes. It stood
  // at 0 % until it ended, and after a minute claimed that no file finished.
  describe('a run that only deletes', () => {
    const deleting = (filesDeleted: number): SyncProgress =>
      sample({ bytesTotal: 0, bytesCopied: 0, filesTotal: 4, filesCopied: 0, filesDeleted });

    it('advances by the files deleted', () => {
      const track = nextSyncTrack(null, deleting(0), T);
      expect(deriveSyncLive(deleting(2), track, T + 1000).percent).toBe(50);
      expect(deriveSyncLive(deleting(4), track, T + 2000).percent).toBe(100);
      expect(syncFilesDone(deleting(2))).toBe(2);
    });

    it('never claims that no file finished', () => {
      const track = nextSyncTrack(null, deleting(1), T);
      const live = deriveSyncLive(deleting(3), track, T + 90_000);
      expect(live.noFileDoneForMs).toBeNull();
      expect(live.inFlight).toBeNull();
      expect(live.stalledForMs).toBeNull();
    });

    it('a sample without filesDeleted (older service) still counts the copies', () => {
      const p = sample({ bytesTotal: 0, bytesCopied: 0, filesTotal: 4, filesCopied: 1 });
      expect(syncFilesDone(p)).toBe(1);
      expect(deriveSyncLive(p, nextSyncTrack(null, p, T), T + 1000).percent).toBe(25);
    });
  });

  it('empty files only: the percent still rises with the files copied', () => {
    const p = sample({ bytesTotal: 0, bytesCopied: 0, filesTotal: 4, filesCopied: 3 });
    expect(deriveSyncLive(p, nextSyncTrack(null, p, T), T + 1000).percent).toBe(75);
  });

  it('a lost clearing sample: the big file clears once its bytes were copied (R7 backstop)', () => {
    let track = nextSyncTrack(
      null,
      sample({ currentFile: 'a.iso', currentFileBytes: 4000, bytesCopied: 100 }),
      T,
    );
    track = nextSyncTrack(track, sample({ currentFile: 'x', bytesCopied: 3000 }), T + 1000);
    expect(track.bigFile).not.toBeNull();
    // The 'a.iso' post-copy sample was coalesced away; the next one is another file's.
    track = nextSyncTrack(track, sample({ currentFile: 'y', bytesCopied: 4100 }), T + 2000);
    expect(track.bigFile).toBeNull();
  });

  it('a big file in flight is kept until its own post-copy sample arrives', () => {
    let track = nextSyncTrack(null, sample({ currentFile: 'big/a.iso', currentFileBytes: 4e9 }), T);
    expect(track.bigFile).toEqual({
      path: 'big/a.iso',
      name: 'a.iso',
      bytes: 4e9,
      announcedAt: 100,
    });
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

describe('curveSpeed', () => {
  const base = deriveWorkflowLive(
    run([
      step({ phase: 'copy', bytesDone: 1, bytesTotal: 2, bytesPerSecond: 900, lastBytesAt: T }),
    ]),
    T,
    T + 1_000,
  );

  it('plots Jetzt while bytes move', () => {
    expect(curveSpeed(base)).toBe(900);
  });

  it('plots nothing while a file is in flight, a big file runs or no file finished', () => {
    expect(curveSpeed({ ...base, inFlight: 'a.bin' })).toBeNull();
    expect(curveSpeed({ ...base, bigFile: { name: 'a.iso', bytes: 4e9 } })).toBeNull();
    expect(curveSpeed({ ...base, noFileDoneForMs: 70_000 })).toBeNull();
  });

  it('plots nothing in a phase without a speed', () => {
    expect(curveSpeed({ ...base, showSpeed: false })).toBeNull();
  });
});

// Review 2026-11-12 #44: built through the real reducer, not a fixture that
// presets the focus step — a run joined mid-step only gets step:progress.
describe('deriveWorkflowLive — a run joined mid-step (#44)', () => {
  it('reads percent, phase and bytes of the step that reports', () => {
    const runs = reduceWorkflowEvent(
      new Map(),
      {
        type: 'step:progress',
        payload: {
          runId: 'r1',
          stepId: 'backup-1',
          filesCopied: 1,
          filesTotal: 2,
          currentFile: '',
          percent: 40,
          phase: 'pack',
          bytesDone: 400,
          bytesTotal: 1000,
        },
      },
      undefined,
      T,
    );
    const run = runs.get('r1');
    if (run === undefined) throw new Error('run missing');
    const live = deriveWorkflowLive(run, T, T + 1_000);
    expect(live.percent).toBe(40);
    expect(live.phaseLabel).toBe('pack');
    expect(live.bytesDone).not.toBeNull();
    expect(live.bytesTotal).not.toBeNull();
  });
});

// Review 2026-11-12 #96: the 1 Hz clock stops while the window is hidden (the
// progress it is compared with is frozen too) and catches up when shown.
describe('useNow — hidden window (#96)', () => {
  function setVisibility(state: 'visible' | 'hidden'): void {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  }
  afterEach(() => {
    setVisibility('visible');
    vi.useRealTimers();
  });

  it('does not tick while hidden and jumps to the current time when shown', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { result } = renderHook(() => useNow(1000));
    setVisibility('hidden');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const frozen = result.current;
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(result.current).toBe(frozen);
    setVisibility('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(result.current).toBe(Date.now());
    expect(result.current).toBeGreaterThanOrEqual(frozen + 5_000);
  });
});
