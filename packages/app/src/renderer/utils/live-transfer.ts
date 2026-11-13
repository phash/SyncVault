// ---------------------------------------------------------------------------
// SyncVault — live transfer figures for the job card and the dashboard
// ---------------------------------------------------------------------------
// ONE derivation of "Jetzt", "Ø", stall, big file and percent from the live
// state — the job card (WorkflowLiveStatus, the sync strip in JobCard) and
// the dashboard row read the same numbers. Pure functions plus one small
// hook; display only, nothing here touches a run.
//
//   Jetzt  — the engine's current speed from the latest event; 0 while the
//            bytes of a byte-moving phase have not moved for longer than the
//            speed window (a stall), unless the bytes are an estimate.
//   Ø      — run bytes ÷ run wall time so far (`averageBytesPerSecond`).
// ---------------------------------------------------------------------------

import { useEffect, useState } from 'react';
import { BYTE_MOVING_PHASES, SPEED_WINDOW_MS, averageBytesPerSecond } from '@syncvault/core';
import type { SyncProgress, TransferPhaseLabel } from '@syncvault/core';
import type { StepProgress, WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
import { isDocumentHidden } from './visibility.js';

/**
 * No completed file for this long: a completion-counted stream stops naming
 * the file in flight and says honestly that nothing finished. Same threshold
 * as the card's quiet heartbeat.
 */
export const QUIET_AFTER_MS = 60_000;

/** What a live transfer view renders. */
export interface LiveTransfer {
  /** "Jetzt" in bytes/s; `null` when nothing measures it (rendered as —). */
  current: number | null;
  /** Run average so far in bytes/s; `null` when unknown. */
  average: number | null;
  /** The current figure is an estimate (pack): marked ≈, never a stall. */
  approximate: boolean;
  /** How long a STREAMED phase's bytes have not moved, when that is a stall. */
  stalledForMs: number | null;
  /**
   * A completion-counted stream (sync job, 'files' phase) has been quiet for
   * longer than the speed window: the file being copied (shown "kopiere …").
   */
  inFlight: string | null;
  /** Such a stream finished no file for at least {@link QUIET_AFTER_MS}. */
  noFileDoneForMs: number | null;
  /** A large file of known size is being copied right now (sync jobs). */
  bigFile: { name: string; bytes: number } | null;
  /** Bar value 0-100, or `null` for an indeterminate bar. */
  percent: number | null;
  /** The current phase, for its label. */
  phaseLabel: TransferPhaseLabel | null;
  /** Whether a speed makes sense now (a byte-moving phase is running). */
  showSpeed: boolean;
  /** Bytes of the current phase — `<done> von <total>` when the total is known. */
  bytesDone: number | null;
  bytesTotal: number | null;
  /** Steps running right now (parallel steps: more than one). */
  runningSteps: number;
}

/** "4 s" below a minute, whole minutes above — for "seit …". */
export function formatStallDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
}

function isByteMoving(phase: TransferPhaseLabel | undefined): phase is TransferPhaseLabel {
  return phase !== undefined && BYTE_MOVING_PHASES.has(phase);
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function percentOf(done: number, total: number): number {
  return Math.round((done / total) * 100);
}

/**
 * What a quiet stream shows. Streamed phases (copy/verify from the verified
 * copy) report bytes while they move, so silence past the window is a stall.
 * Completion-counted streams (sync jobs, the 'files' phase) only count a file
 * once it is done — silence means a file is in flight; only after
 * {@link QUIET_AFTER_MS} without a finished file is it worth a warning.
 */
type Quiet =
  | { kind: 'ok' }
  | { kind: 'stalled'; ms: number }
  | { kind: 'inFlight'; name: string }
  | { kind: 'noFileDone'; ms: number };

function quietState(quietMs: number, completionCounted: boolean, currentFile: string): Quiet {
  if (quietMs <= SPEED_WINDOW_MS) return { kind: 'ok' };
  if (!completionCounted) return { kind: 'stalled', ms: quietMs };
  if (quietMs >= QUIET_AFTER_MS) return { kind: 'noFileDone', ms: quietMs };
  return currentFile === '' ? { kind: 'ok' } : { kind: 'inFlight', name: baseName(currentFile) };
}

function stepQuiet(step: StepProgress, now: number): Quiet {
  if (!isByteMoving(step.phase) || step.approximate === true || step.lastBytesAt === undefined) {
    return { kind: 'ok' };
  }
  // Every byte of the phase moved: what is left (datasync, rename, re-hash)
  // moves none, so silence is not a stall — like a sync's bytesLeft rule.
  if (
    step.bytesDone !== undefined &&
    step.bytesTotal !== undefined &&
    step.bytesTotal > 0 &&
    step.bytesDone >= step.bytesTotal
  ) {
    return { kind: 'ok' };
  }
  return quietState(now - step.lastBytesAt, step.phase === 'files', step.currentFile);
}

function minOf(values: number[]): number | null {
  return values.length === 0 ? null : Math.min(...values);
}

/**
 * Live figures of a running Sicherung / workflow run. `startedAt` is the
 * run's start (its `runs` row when known, else the first event heard).
 * Several running steps: "Jetzt" is their sum; a quiet state shows only when
 * no moving step is fine — a file in flight first, then a stall (all
 * stalled), then "no file done".
 */
export function deriveWorkflowLive(
  run: WorkflowRunProgress,
  startedAt: number,
  now: number,
): LiveTransfer {
  let runBytes: number | null = null;
  let current: number | null = null;
  let approximate = false;
  let movingSteps = 0;
  let runningSteps = 0;
  const quiets: Quiet[] = [];

  for (const step of run.steps.values()) {
    if (step.runBytes !== undefined) runBytes = (runBytes ?? 0) + step.runBytes;
    if (step.status !== 'running') continue;
    runningSteps++;
    if (!isByteMoving(step.phase)) continue;
    movingSteps++;
    if (step.approximate === true) approximate = true;
    const quiet = stepQuiet(step, now);
    quiets.push(quiet);
    if (quiet.kind === 'stalled' || quiet.kind === 'noFileDone') current = current ?? 0;
    else if (step.bytesPerSecond !== undefined) current = (current ?? 0) + step.bytesPerSecond;
  }

  let stalledForMs: number | null = null;
  let inFlight: string | null = null;
  let noFileDoneForMs: number | null = null;
  if (movingSteps > 0 && quiets.every((q) => q.kind !== 'ok')) {
    const flying = quiets.find((q) => q.kind === 'inFlight');
    const stalls = quiets.flatMap((q) => (q.kind === 'stalled' ? [q.ms] : []));
    const idle = quiets.flatMap((q) => (q.kind === 'noFileDone' ? [q.ms] : []));
    if (flying !== undefined) inFlight = flying.name;
    else if (idle.length === 0) stalledForMs = minOf(stalls);
    else noFileDoneForMs = minOf(idle);
  }
  if (stalledForMs !== null || noFileDoneForMs !== null) current = 0;

  const focus = run.currentStepId === null ? undefined : run.steps.get(run.currentStepId);
  const bytesDone = focus?.bytesDone ?? null;
  const bytesTotal = focus?.bytesTotal ?? null;
  const phaseBytes =
    bytesDone !== null && bytesTotal !== null && bytesTotal > 0 ? { bytesDone, bytesTotal } : null;

  // R8: the 7-Zip percent describes the pack only; it stays at 100 while the
  // archive is copied, so after the pack the phase bytes drive the bar.
  let percent: number | null = null;
  if (phaseBytes !== null && focus?.phase !== undefined && focus.phase !== 'pack')
    percent = percentOf(phaseBytes.bytesDone, phaseBytes.bytesTotal);
  else if (focus?.percent !== undefined) percent = Math.round(focus.percent);
  else if (phaseBytes !== null) percent = percentOf(phaseBytes.bytesDone, phaseBytes.bytesTotal);
  else if (focus !== undefined && focus.filesTotal > 0)
    percent = percentOf(focus.filesCopied, focus.filesTotal);

  return {
    current,
    average: averageBytesPerSecond(runBytes, startedAt, now),
    approximate,
    stalledForMs,
    inFlight,
    noFileDoneForMs,
    bigFile: null,
    percent,
    phaseLabel: focus?.phase ?? null,
    showSpeed: movingSteps > 0,
    bytesDone,
    bytesTotal,
    runningSteps,
  };
}

/**
 * The value the speed curve plots now. While a file is in flight, a large
 * file runs or no file finished, "Jetzt" is the engine's last figure, not a
 * measurement — plotting it would draw a frozen line that looks live.
 */
export function curveSpeed(live: LiveTransfer): number | null {
  if (!live.showSpeed) return null;
  if (live.inFlight !== null || live.bigFile !== null || live.noFileDoneForMs !== null) return null;
  return live.current;
}

/** What a sync card remembers between samples (renderer clock). */
export interface SyncTrack {
  runId: string;
  lastBytesCopied: number;
  /** When `bytesCopied` last changed. */
  lastBytesAt: number;
  /**
   * The large file in flight: kept until its own post-copy sample arrives,
   * or (backstop, the service throttle can coalesce that sample away) until
   * `bytesCopied` grew by its size since the announcement.
   */
  bigFile: { path: string; name: string; bytes: number; announcedAt: number } | null;
}

/**
 * Fold one sync sample into the track. With several copy workers another
 * file's sample can arrive while the large file is still in flight, so the
 * large file ends only with a sample naming IT without `currentFileBytes` —
 * or once as many bytes as it holds were copied since it was announced.
 */
export function nextSyncTrack(
  prev: SyncTrack | null,
  progress: SyncProgress,
  now: number,
): SyncTrack {
  const bigFileHere =
    progress.currentFileBytes === undefined
      ? null
      : {
          path: progress.currentFile,
          name: baseName(progress.currentFile),
          bytes: progress.currentFileBytes,
          announcedAt: progress.bytesCopied,
        };
  if (prev === null || prev.runId !== progress.runId) {
    return {
      runId: progress.runId,
      lastBytesCopied: progress.bytesCopied,
      lastBytesAt: now,
      bigFile: bigFileHere,
    };
  }
  const moved = progress.bytesCopied !== prev.lastBytesCopied;
  let bigFile = prev.bigFile;
  if (bigFileHere !== null) bigFile = bigFileHere;
  else if (
    bigFile !== null &&
    (progress.currentFile === bigFile.path ||
      progress.bytesCopied - bigFile.announcedAt >= bigFile.bytes)
  )
    bigFile = null;
  return {
    runId: prev.runId,
    lastBytesCopied: progress.bytesCopied,
    lastBytesAt: moved ? now : prev.lastBytesAt,
    bigFile,
  };
}

/**
 * Files a sync run is done with: copied plus deleted. `filesTotal` counts
 * both, so the copies alone left a run that only deletes at "0 / N" until it
 * ended (review 2026-11-12 #105). A sample of an older service has no
 * deleted count.
 */
export function syncFilesDone(progress: SyncProgress): number {
  return progress.filesCopied + (progress.filesDeleted ?? 0);
}

/**
 * Live figures of a running sync job. Its bytes count when a file is done,
 * so it never shows "0 B/s": quiet past the speed window names the file in
 * flight, quiet past {@link QUIET_AFTER_MS} says no file finished. Nothing
 * of that while a large file of known size is in flight, once every planned
 * byte is copied (the run then deletes, which moves none), or in a run that
 * has no bytes to copy at all.
 */
export function deriveSyncLive(
  progress: SyncProgress,
  track: SyncTrack,
  now: number,
): LiveTransfer {
  const bigFile =
    track.bigFile === null ? null : { name: track.bigFile.name, bytes: track.bigFile.bytes };
  const bytesLeft = progress.bytesTotal > 0 && progress.bytesCopied < progress.bytesTotal;
  const quiet: Quiet =
    bigFile === null && bytesLeft
      ? quietState(now - track.lastBytesAt, true, progress.currentFile)
      : { kind: 'ok' };
  const percent =
    progress.bytesTotal > 0
      ? percentOf(progress.bytesCopied, progress.bytesTotal)
      : progress.filesTotal > 0
        ? percentOf(syncFilesDone(progress), progress.filesTotal)
        : 0;
  const engineSpeed = progress.bytesPerSecond > 0 ? progress.bytesPerSecond : null;
  return {
    current: quiet.kind === 'noFileDone' ? 0 : engineSpeed,
    average:
      progress.runStartedAt === undefined
        ? null
        : averageBytesPerSecond(progress.bytesCopied, progress.runStartedAt, now),
    approximate: false,
    stalledForMs: null,
    inFlight: quiet.kind === 'inFlight' ? quiet.name : null,
    noFileDoneForMs: quiet.kind === 'noFileDone' ? quiet.ms : null,
    bigFile,
    percent,
    phaseLabel: 'files',
    showSpeed: true,
    bytesDone: progress.bytesCopied,
    bytesTotal: progress.bytesTotal,
    runningSteps: 1,
  };
}

/** A clock that ticks every `intervalMs` — re-renders a live view. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState<number>(Date.now);
  useEffect(() => {
    // Review 2026-11-12 #96: while the window is hidden the live progress is
    // not committed, so a ticking clock turned every card "stalled" and
    // re-rendered a page nobody saw. The clock stops with it and catches up
    // the moment the window is shown.
    const timer = setInterval(() => {
      if (!isDocumentHidden()) setNow(Date.now());
    }, intervalMs);
    const onShown = (): void => {
      if (!isDocumentHidden()) setNow(Date.now());
    };
    document.addEventListener('visibilitychange', onShown);
    window.addEventListener('focus', onShown);
    return (): void => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onShown);
      window.removeEventListener('focus', onShown);
    };
  }, [intervalMs]);
  return now;
}

interface SyncTrackState {
  progress: SyncProgress | undefined;
  track: SyncTrack | null;
}

function foldSample(prev: SyncTrack | null, progress: SyncProgress | undefined): SyncTrack | null {
  return progress === undefined ? null : nextSyncTrack(prev, progress, Date.now());
}

/**
 * The track of a live sync sample stream, folded on every new sample.
 * `undefined` progress (not running) clears it.
 *
 * Review 2026-11-12 #132: folded while rendering the new sample (React's
 * "adjust state when a prop changes"), not in an effect followed by setState.
 * That committed every running row twice per sample, and the first commit
 * paired the new sample with the previous sample's track. The arrival time
 * is still the renderer clock when the sample is first rendered.
 */
export function useSyncTrack(progress: SyncProgress | undefined): SyncTrack | null {
  const [state, setState] = useState<SyncTrackState>(() => ({
    progress,
    track: foldSample(null, progress),
  }));
  if (progress !== state.progress) {
    const track = foldSample(state.track, progress);
    setState({ progress, track });
    return track;
  }
  return state.track;
}
