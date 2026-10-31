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

/** What a live transfer view renders. */
export interface LiveTransfer {
  /** "Jetzt" in bytes/s; `null` when nothing measures it (rendered as —). */
  current: number | null;
  /** Run average so far in bytes/s; `null` when unknown. */
  average: number | null;
  /** The current figure is an estimate (pack): marked ≈, never a stall. */
  approximate: boolean;
  /** How long the bytes have not moved, when that counts as a stall. */
  stalledForMs: number | null;
  /** A large file is being copied right now (sync jobs). */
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

/** How long a running step's bytes stood still, when that is a stall; else null. */
function stepStall(step: StepProgress, now: number): number | null {
  if (!isByteMoving(step.phase) || step.approximate === true || step.lastBytesAt === undefined) {
    return null;
  }
  const quiet = now - step.lastBytesAt;
  return quiet > SPEED_WINDOW_MS ? quiet : null;
}

function percentOf(done: number, total: number): number {
  return Math.round((done / total) * 100);
}

/**
 * Live figures of a running Sicherung / workflow run. `startedAt` is the
 * run's start (its `runs` row when known, else the first event heard).
 * Several running steps: "Jetzt" is their sum; a stall shows only when every
 * moving step has stalled.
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
  let stalledSteps = 0;
  let shortestStall: number | null = null;
  let runningSteps = 0;

  for (const step of run.steps.values()) {
    if (step.runBytes !== undefined) runBytes = (runBytes ?? 0) + step.runBytes;
    if (step.status !== 'running') continue;
    runningSteps++;
    if (!isByteMoving(step.phase)) continue;
    movingSteps++;
    if (step.approximate === true) approximate = true;
    const stall = stepStall(step, now);
    if (stall !== null) {
      stalledSteps++;
      shortestStall = shortestStall === null ? stall : Math.min(shortestStall, stall);
      current = current ?? 0;
    } else if (step.bytesPerSecond !== undefined) {
      current = (current ?? 0) + step.bytesPerSecond;
    }
  }

  const allStalled = movingSteps > 0 && stalledSteps === movingSteps;
  const focus = run.currentStepId === null ? undefined : run.steps.get(run.currentStepId);
  const bytesDone = focus?.bytesDone ?? null;
  const bytesTotal = focus?.bytesTotal ?? null;

  let percent: number | null = null;
  if (focus?.percent !== undefined) percent = Math.round(focus.percent);
  else if (bytesDone !== null && bytesTotal !== null && bytesTotal > 0)
    percent = percentOf(bytesDone, bytesTotal);
  else if (focus !== undefined && focus.filesTotal > 0)
    percent = percentOf(focus.filesCopied, focus.filesTotal);

  return {
    current: allStalled ? 0 : current,
    average: averageBytesPerSecond(runBytes, startedAt, now),
    approximate,
    stalledForMs: allStalled ? shortestStall : null,
    bigFile: null,
    percent,
    phaseLabel: focus?.phase ?? null,
    showSpeed: movingSteps > 0,
    bytesDone,
    bytesTotal,
    runningSteps,
  };
}

/** What a sync card remembers between samples (renderer clock). */
export interface SyncTrack {
  runId: string;
  lastBytesCopied: number;
  /** When `bytesCopied` last changed. */
  lastBytesAt: number;
  /** The large file in flight: kept until its own post-copy sample arrives. */
  bigFile: { path: string; name: string; bytes: number } | null;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/**
 * Fold one sync sample into the track. With several copy workers another
 * file's sample can arrive while the large file is still in flight, so the
 * large file ends only with a sample naming IT without `currentFileBytes`.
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
  else if (bigFile !== null && progress.currentFile === bigFile.path) bigFile = null;
  return {
    runId: prev.runId,
    lastBytesCopied: progress.bytesCopied,
    lastBytesAt: moved ? now : prev.lastBytesAt,
    bigFile,
  };
}

/**
 * Live figures of a running sync job. A stall: `bytesCopied` stood still for
 * longer than the speed window, no large file is in flight, and bytes are
 * still left to copy (once all are copied the run deletes, which moves none).
 */
export function deriveSyncLive(
  progress: SyncProgress,
  track: SyncTrack,
  now: number,
): LiveTransfer {
  const bigFile =
    track.bigFile === null ? null : { name: track.bigFile.name, bytes: track.bigFile.bytes };
  const quiet = now - track.lastBytesAt;
  const bytesLeft = progress.bytesTotal <= 0 || progress.bytesCopied < progress.bytesTotal;
  const stalled = bigFile === null && bytesLeft && quiet > SPEED_WINDOW_MS;
  const percent =
    progress.bytesTotal > 0
      ? percentOf(progress.bytesCopied, progress.bytesTotal)
      : progress.filesTotal > 0
        ? percentOf(progress.filesCopied, progress.filesTotal)
        : 0;
  return {
    current: stalled ? 0 : progress.bytesPerSecond > 0 ? progress.bytesPerSecond : null,
    average:
      progress.runStartedAt === undefined
        ? null
        : averageBytesPerSecond(progress.bytesCopied, progress.runStartedAt, now),
    approximate: false,
    stalledForMs: stalled ? quiet : null,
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
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return (): void => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * The track of a live sync sample stream, folded on every new sample.
 * `undefined` progress (not running) clears it.
 */
export function useSyncTrack(progress: SyncProgress | undefined): SyncTrack | null {
  const [track, setTrack] = useState<SyncTrack | null>(null);
  useEffect(() => {
    // Folding needs the arrival time, so it runs after render, not in it.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTrack((prev) => (progress === undefined ? null : nextSyncTrack(prev, progress, Date.now())));
  }, [progress]);
  return track;
}
