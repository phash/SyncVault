import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run, SyncProgress, Workflow } from '@syncvault/core';
import { RunStatus, averageBytesPerSecond, pauseEndsAt } from '@syncvault/core';
import { LivePipelineGraph } from './LivePipelineGraph.js';
import { LiveLog } from './LiveLog.js';
import type { LogEntry } from './LiveLog.js';
import { RunSummary } from './RunSummary.js';
import {
  ANNOUNCE_INTERVAL_MS,
  WorkflowLiveStatus,
  useThrottledText,
} from './WorkflowLiveStatus.js';
import { SpeedCurve } from './SpeedCurve.js';
import { TransferStats } from './TransferStats.js';
import { useSpeedHistory } from '../hooks/useSpeedHistory.js';
import {
  curveSpeed,
  deriveSyncLive,
  nextSyncTrack,
  syncFilesDone,
  useNow,
  useSyncTrack,
} from '../utils/live-transfer.js';
import type {
  StepProgress,
  StepStatus,
  WorkflowRunProgress,
} from '../hooks/useWorkflowProgress.js';
// UI-03: shared singleton formatters (formatBytes/formatDate) — previously
// duplicated locally in this component.
import { formatBytes, formatCount, formatDate, formatRunDuration } from '../utils/format.js';
import { jobTypeLabelKey } from '../utils/job-type-label.js';
import { stepLogCodeKey } from './step-log-codes.js';
import { describeJob } from '../utils/job-summary.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { BackupHistoryList, type BackupHistoryApi } from './BackupHistoryList.js';
import { workflowToSimpleForm } from '../pages/simple-job-mapping.js';
import {
  DEFAULT_KEEP_COUNT,
  unboundedBackupStepIds,
  workflowWithDefaultRetention,
} from '../utils/backup-retention.js';

export interface DisplayJob {
  id: string;
  name: string;
  description: string;
  type: string;
  enabled: boolean;
  _job?: Job;
  _workflow?: Workflow;
}

interface JobCardProps {
  job: DisplayJob;
  lastRun?: Run;
  workflow?: Workflow;
  /**
   * Review 2026-11-12 (2) #168: lists a Sicherung's archives in the opened
   * card. Stable per page (memoized), so it does not defeat React.memo.
   */
  backupHistoryApi?: BackupHistoryApi;
  runProgress?: WorkflowRunProgress;
  /** v0.3.0: live sync progress from the WebSocket jobProgress stream.
   *  Set only when this job is currently running. Renders a compact
   *  live strip above the header with percentage, files, bytes, and
   *  rolling-window speed. */
  liveProgress?: SyncProgress;
  onStart: (id: string, isWorkflow: boolean) => void | Promise<void>;
  onEdit: (id: string, isWorkflow: boolean) => void;
  onDelete: (id: string, isWorkflow: boolean) => void;
  /** FUNC-S-54: cancel a running job/workflow from the Jobs grid. */
  onStop?: (id: string, isWorkflow: boolean) => void | Promise<void>;
  onPause?: (jobId: string) => void | Promise<void>;
  onResume?: (jobId: string) => void | Promise<void>;
  /**
   * APP-27: open the Compare (preview) view for this job — what a run WOULD
   * copy/delete, before running it. Jobs only: the compare plan is computed
   * per job, a workflow has no single source/destination pair.
   */
  onPreview?: (jobId: string) => void;
  /** APP-7: a start request is in flight — the start button is disabled. */
  starting?: boolean;
  /**
   * Review 2026-11-12 #46: Stop was pressed and the run has not ended yet
   * (a Sicherung lets go only at the end of the unit it is in).
   */
  stopping?: boolean;
  /**
   * Review 2026-11-12 #84: Pause was accepted and the run has not paused yet
   * (it pauses at the end of the file in hand).
   */
  pausing?: boolean;
  /**
   * Review 2026-11-12 #57: open the run log of the last run. The Jobs page
   * offered no way from a failed card to its reason.
   */
  onShowLog?: (runId: string, jobName: string) => void;
  /**
   * Review 2026-11-12 #39: switch the job off (no automatic runs) or on
   * again. Receives the state to set.
   */
  onToggleEnabled?: (id: string, enabled: boolean) => void | Promise<void>;
  /**
   * Field feedback 2026-12 (WP6): save the workflow with a retention that
   * keeps {@link DEFAULT_KEEP_COUNT} backups. Called only after the user
   * confirmed — never applied silently.
   */
  onLimitBackups?: (id: string, patch: Pick<Workflow, 'steps' | 'edges'>) => void | Promise<void>;
}

/**
 * APP-24: a glyph per status so the state is not conveyed by colour alone.
 * Hidden from assistive tech — the status is also spelled out as text.
 */
const STATUS_ICONS: Record<string, string> = {
  running: '\u25CF',
  success: '\u2713',
  warning: '\u25B2',
  error: '\u2717',
  cancelled: '\u2298',
  skipped: '\u21B7',
  paused: '\u23F8',
  idle: '\u25CB',
};

/** Summary lines in display order (see `describeJob`). */
const SUMMARY_LINES = ['what', 'when', 'details'] as const;

/** The log of a card that shows none — one shared empty array. */
const NO_LOGS: LogEntry[] = [];

type StepLogs = StepProgress['logs'];

function sameArrays<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * Review 2026-11-12 #95: the card's merged live log, rebuilt only when a
 * step's log array changed. Every step:progress frame (10 Hz) hands the card
 * a new run object with the SAME log arrays; flattening and sorting up to
 * 1000 lines per step then, and re-rendering every row, was pure waste.
 * Adjusted while rendering when the arrays change (no effect + setState).
 */
function useMergedLogs(arrays: readonly StepLogs[] | null): LogEntry[] {
  const [cache, setCache] = useState<{ arrays: readonly StepLogs[]; merged: LogEntry[] }>({
    arrays: [],
    merged: NO_LOGS,
  });
  if (arrays === null) return NO_LOGS;
  if (sameArrays(cache.arrays, arrays)) return cache.merged;
  const merged = arrays.flat().sort((a, b) => a.timestamp - b.timestamp);
  setCache({ arrays, merged });
  return merged;
}

/** #95: the same Map while no step's status changed, so the step list skips. */
function useStableStatuses(next: Map<string, StepStatus>): Map<string, StepStatus> {
  const [kept, setKept] = useState(next);
  if (kept === next) return kept;
  const same = kept.size === next.size && [...next].every(([id, st]) => kept.get(id) === st);
  if (same) return kept;
  setKept(next);
  return next;
}

/**
 * 0.10.4 §A.4: every run status has its own class. Warning, cancelled and
 * skipped used to fall through to "idle" — a Sicherung that had just failed
 * half-way or was refused as a duplicate looked as if it had never run.
 */
function getStatusClass(lastRun: Run | undefined, isRunning: boolean): string {
  if (isRunning) return 'running';
  if (!lastRun) return 'idle';
  switch (lastRun.status) {
    case RunStatus.Success:
      return 'success';
    case RunStatus.Warning:
      return 'warning';
    case RunStatus.Error:
      return 'error';
    case RunStatus.Cancelled:
      return 'cancelled';
    case RunStatus.Skipped:
      return 'skipped';
    case RunStatus.Running:
      return 'running';
    case RunStatus.Paused:
      return 'paused';
    default:
      return 'idle';
  }
}

function getStatusKey(lastRun: Run | undefined, isRunning: boolean, cancelling = false): string {
  if (isRunning && cancelling) return 'jobs.cancelling';
  if (isRunning) return 'jobs.cardRunning';
  if (!lastRun) return 'jobs.cardIdle';
  switch (lastRun.status) {
    case RunStatus.Success:
      return 'jobs.cardSuccess';
    case RunStatus.Warning:
      return 'jobs.warning';
    case RunStatus.Error:
      return 'jobs.cardError';
    case RunStatus.Cancelled:
      return 'jobs.cancelled';
    case RunStatus.Skipped:
      return 'jobs.skipped';
    case RunStatus.Running:
      return 'jobs.cardRunning';
    case RunStatus.Paused:
      return 'jobs.paused';
    default:
      return 'jobs.cardIdle';
  }
}

/**
 * v0.3.0 compact live strip of a running sync job, with the transfer speed
 * of card variant B: curve, "Jetzt · Ø", the large file in flight or a stall.
 * Its own component so the one-second clock only ticks on running cards.
 */
function SyncLiveStrip({
  jobName,
  progress,
}: {
  jobName: string;
  progress: SyncProgress;
}): React.JSX.Element {
  const { t } = useTranslation();
  const now = useNow(1000);
  const track = useSyncTrack(progress) ?? nextSyncTrack(null, progress, now);
  const live = deriveSyncLive(progress, track, now);
  const samples = useSpeedHistory(progress.runId, curveSpeed(live));
  const pct = live.percent ?? 0;
  // The strip re-renders every second (clock, curve): screen readers get a
  // separate, throttled line in 10 % steps instead of a live strip.
  const announcement = useThrottledText(
    `${jobName}: ${t('liveCard.percent', { percent: Math.floor(pct / 10) * 10 })}`,
    ANNOUNCE_INTERVAL_MS,
  );

  return (
    <div className="sv-job-card__live">
      <div
        className="sv-running-job__bar"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${jobName}: ${pct}%`}
      >
        <div className="sv-running-job__bar-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="sv-job-card__live-stats">
        <span className="sv-running-job__pct">{pct}%</span>
        <span className="sv-running-job__files">
          {syncFilesDone(progress)} / {progress.filesTotal}
        </span>
        {/* A run that only deletes has no bytes to copy: no "0 B of 0 B". */}
        {progress.bytesTotal > 0 && (
          <span className="sv-running-job__bytes">
            {t('liveCard.bytesOf', {
              done: formatBytes(progress.bytesCopied),
              total: formatBytes(progress.bytesTotal),
            })}
          </span>
        )}
      </div>
      <SpeedCurve samples={samples} averageBytesPerSecond={live.average} />
      <TransferStats
        current={live.current}
        average={live.average}
        approximate={live.approximate}
        stalledForMs={live.stalledForMs}
        bigFile={live.bigFile}
        inFlight={live.inFlight}
        noFileDoneForMs={live.noFileDoneForMs}
      />
      {progress.currentFile && (
        <div className="sv-running-job__current" title={progress.currentFile}>
          {progress.currentFile}
        </div>
      )}
      <p className="sv-sr-only" aria-live="polite">
        {announcement}
      </p>
    </div>
  );
}

// UI-05: memoized so an unchanged card does not reconcile on every WS event.
// JobsPage rebuilds the live-progress maps on each event, but the per-card
// props (job, lastRun, runProgress, liveProgress) are stable for cards that
// aren't the running one — React.memo's shallow compare skips them.
/**
 * Review 2026-11-12 #161: the job types with a hyphen have camel-case keys —
 * `jobs.sync-two` is no key, so the card showed the raw type.
 */
/** Review 2026-11-12 #37: how long a Stop that just replaced Start ignores clicks. */
export const STOP_ARM_DELAY_MS = 1000;

function JobCardImpl({
  job,
  lastRun,
  workflow,
  backupHistoryApi,
  runProgress,
  liveProgress,
  onStart,
  onEdit,
  onDelete,
  onStop,
  onPause,
  onResume,
  onPreview,
  starting = false,
  stopping = false,
  pausing = false,
  onShowLog,
  onToggleEnabled,
  onLimitBackups,
}: JobCardProps): React.JSX.Element {
  const { t } = useTranslation();
  const isWorkflow = job.type === 'workflow';
  // v0.3.0: having a live-progress sample is itself a strong signal the
  // job is running — more current than the DB's last-run status.
  const isRunning =
    liveProgress !== undefined || (runProgress?.isRunning ?? lastRun?.status === RunStatus.Running);
  const isPaused = lastRun?.status === RunStatus.Paused;
  // A run from an older service carries no pause start: no end is named.
  const pauseUntil = isPaused && typeof lastRun.pausedAt === 'number' ? pauseEndsAt(lastRun) : null;
  // Review 2026-11-12 #46: the run row says Cancelled at once, while the
  // run itself still finishes the unit in hand. Only THIS run's row counts —
  // an older cancelled run says nothing about the current one.
  const isCancelling =
    isRunning &&
    (stopping ||
      (runProgress?.isRunning === true &&
        lastRun?.id === runProgress.runId &&
        lastRun.status === RunStatus.Cancelled));
  // Review 2026-11-12 #37: Stop appears where Start was. It arms only after
  // STOP_ARM_DELAY_MS, so the second click of a double click (or a click
  // delayed by RDP) does not stop the run it just started. A card that is
  // already running when it is shown is armed at once. Adjusted during
  // render when the running state flips (no setState in an effect).
  const [stopGuard, setStopGuard] = useState({ running: isRunning, armed: true });
  if (stopGuard.running !== isRunning) {
    setStopGuard({ running: isRunning, armed: !isRunning });
  }
  useEffect(() => {
    if (!isRunning || stopGuard.armed) return undefined;
    const timer = setTimeout(() => {
      setStopGuard((g) => (g.running ? { running: true, armed: true } : g));
    }, STOP_ARM_DELAY_MS);
    return (): void => clearTimeout(timer);
  }, [isRunning, stopGuard.armed]);
  const stopArmed = stopGuard.armed && !starting;
  const [expanded, setExpanded] = useState(false);
  // The saved keep count of a simple Sicherung, or null for anything else.
  const backupKeepCount = useMemo((): number | null => {
    if (!workflow) return null;
    try {
      const f = workflowToSimpleForm(workflow);
      return f?.mode === 'backup' ? f.keepCount : null;
    } catch {
      return null;
    }
  }, [workflow]);
  /**
   * Review 2026-11-12 #64: restarting or discarding a paused run throws its
   * progress away — the card asks first. Over RDP the glyph-only buttons sat
   * side by side and ↻ read like "continue".
   */
  const [confirmPaused, setConfirmPaused] = useState<'restart' | 'discard' | null>(null);
  // Field feedback 2026-12 (WP6): a Sicherung no retention limits grows the
  // destination with every run until it is full.
  const unboundedBackup = useMemo(
    () => (workflow ? unboundedBackupStepIds(workflow.steps).length > 0 : false),
    [workflow],
  );
  const [confirmLimit, setConfirmLimit] = useState(false);

  // Plain-language "what / when / details" lines. Memoized on the underlying
  // job/workflow objects (stable across WS progress events) and on `t`, whose
  // identity react-i18next changes when the language changes — so the lines
  // re-translate on a language switch and are not rebuilt on every render.
  const jobData = job._job;
  const workflowData = job._workflow;
  const { summaryLines, showTypeLabel } = useMemo(() => {
    const summary = describeJob(jobData, workflowData, t);
    return {
      summaryLines: summary
        ? SUMMARY_LINES.flatMap((kind) => {
            const text = summary[kind];
            return text === undefined ? [] : [{ kind, text }];
          })
        : [],
      showTypeLabel: summary?.what === undefined,
    };
  }, [jobData, workflowData, t]);

  const statusClass = getStatusClass(lastRun, isRunning ?? false);

  // Last run's average speed — null for old rows and runs without bytes.
  const lastRunAvg =
    lastRun === undefined
      ? null
      : averageBytesPerSecond(
          lastRun.throughputBytes ?? null,
          lastRun.startedAt,
          lastRun.finishedAt ?? lastRun.startedAt,
        );

  // Review 2026-11-12 #170: what the last run did, from the stored run row —
  // a plain job never had a summary, and a Sicherung lost its live one on a
  // reload. Only for a run that ended (not running or paused).
  const runCounts = useMemo((): string | null => {
    if (!lastRun || isRunning) return null;
    if (lastRun.status === RunStatus.Running || lastRun.status === RunStatus.Paused) return null;
    if (lastRun.finishedAt === null || lastRun.finishedAt === undefined) return null;
    const parts: string[] = [];
    if (lastRun.filesCopied === 0 && lastRun.filesDeleted === 0) {
      if (lastRun.status === RunStatus.Success) parts.push(t('jobs.cardNoChanges'));
    } else {
      parts.push(t('jobs.cardCopied', { files: formatCount(lastRun.filesCopied) }));
      if (lastRun.filesDeleted > 0) {
        parts.push(t('jobs.cardDeleted', { files: formatCount(lastRun.filesDeleted) }));
      }
      if (lastRun.bytesTotal > 0) parts.push(formatBytes(lastRun.bytesTotal));
    }
    parts.push(
      `${t('jobs.cardDuration')} ${formatRunDuration(lastRun.finishedAt - lastRun.startedAt)}`,
    );
    return parts.join(' \u00B7 ');
  }, [lastRun, isRunning, t]);

  // UI-05: build the step-status map once per runProgress change instead of
  // on every render (it was previously rebuilt inline in the JSX, handing
  // LivePipelineGraph a brand-new Map each render and defeating its memo).
  const freshStatuses = useMemo(() => {
    const map = new Map<string, StepStatus>();
    if (runProgress?.steps) {
      for (const [k, v] of runProgress.steps.entries()) map.set(k, v.status);
    }
    return map;
  }, [runProgress]);
  const stepStatuses = useStableStatuses(freshStatuses);

  // #57: a plain sync job has no step graph, and its live log / summary
  // come only from a Sicherung's step events — nothing to expand. A toggle
  // that opens an empty body is a dead click.
  // #26: whether there are logs is cheap to know; building and sorting them is
  // not, and a collapsed card does not show them.
  const hasLogs = runProgress
    ? Array.from(runProgress.steps.values()).some((s) => s.logs.length > 0)
    : false;
  const hasBody = workflow !== undefined || hasLogs || Boolean(runProgress?.summary);
  const showExpanded = hasBody && (expanded || isRunning);

  // UI-05: collect all logs from all steps for the live log view — memoized
  // so it only recomputes when the run progress object changes, and only for
  // a card that shows its body (Review 2026-11-12 #26).
  const logArrays = useMemo(
    () =>
      showExpanded && runProgress ? Array.from(runProgress.steps.values(), (s) => s.logs) : null,
    [runProgress, showExpanded],
  );
  const allLogs = useMergedLogs(logArrays);

  // #57: why the last run failed or warned, in one line under the meta row.
  // A known code is said in the user's language (as in Verlauf); the stored
  // message is the English diagnostic and stays in the title.
  const failed =
    !isRunning && (lastRun?.status === RunStatus.Error || lastRun?.status === RunStatus.Warning);
  const reasonKey = failed ? stepLogCodeKey(lastRun.errorCode) : null;
  const reason =
    reasonKey !== null
      ? t(reasonKey)
      : failed && lastRun.errorMessage
        ? lastRun.errorMessage
        : null;
  const reasonTitle = failed ? (lastRun.errorMessage ?? reason) : null;

  // The status glyph, the name and the status as visible text (#57: it was
  // screen-reader-only, so a failed run showed as a 13 px cross).
  const headerContent = (
    <>
      <span
        className={`sv-job-card__status sv-job-card__status-icon sv-job-card__status--${statusClass}`}
        aria-hidden="true"
      >
        {STATUS_ICONS[statusClass] ?? STATUS_ICONS['idle']}
      </span>
      <span className="sv-job-card__name" title={job.name}>
        {job.name}
      </span>
      <span
        className={`sv-job-card__status-text sv-job-card__status-label sv-job-card__status-label--${statusClass}`}
      >
        {t(getStatusKey(lastRun, isRunning ?? false, isCancelling))}
      </span>
    </>
  );

  return (
    <div
      className={`sv-job-card${showExpanded ? ' sv-job-card--expanded' : ''}${liveProgress ? ' sv-job-card--live' : ''}`}
      role="listitem"
      aria-label={job.name}
      data-job-id={job.id}
      // #120: the jobs page focuses a just-saved card that has no toggle.
      tabIndex={-1}
    >
      {/* Header — APP-24: the expand toggle is a real <button> that holds
          only the status and the name; the action buttons are its siblings,
          not nested interactive content inside a role="button". */}
      <div className="sv-job-card__header">
        {hasBody ? (
          <button
            type="button"
            className="sv-job-card__toggle"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={showExpanded}
          >
            {headerContent}
          </button>
        ) : (
          <div className="sv-job-card__toggle sv-job-card__toggle--static">{headerContent}</div>
        )}

        {/* Quick actions */}
        <div className="sv-job-card__actions">
          {/* #64: every run action carries its word; on a paused card
              "Fortsetzen" comes first, then the two that drop the pause. */}
          {isRunning ? (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={(e) => {
                e.stopPropagation();
                if (onStop) void onStop(job.id, isWorkflow);
              }}
              disabled={isCancelling || !stopArmed}
              aria-busy={isCancelling || undefined}
              aria-label={t('jobs.cardStop')}
              title={
                isCancelling
                  ? t('jobs.cancelling')
                  : stopArmed
                    ? t('jobs.cardStop')
                    : t('jobs.cardRunning')
              }
              data-testid={`job-stop-${job.id}`}
            >
              {/* #56: the word, not only a square glyph. */}
              <span aria-hidden="true">&#x25A0;</span> {t('jobs.cardStop')}
            </button>
          ) : isPaused ? (
            <>
              {onResume && (
                <button
                  type="button"
                  className="sv-btn sv-btn--primary sv-btn--sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    void onResume(job.id);
                  }}
                  aria-label={t('jobs.cardResume')}
                  title={t('jobs.cardResume')}
                >
                  <span aria-hidden="true">&#x23F5;</span> {t('jobs.cardResume')}
                </button>
              )}
              {/* #84: a paused job can also be started fresh (the service
                  supersedes the paused run). */}
              <button
                type="button"
                className="sv-btn sv-btn--ghost sv-btn--sm"
                onClick={() => setConfirmPaused('restart')}
                disabled={starting}
                aria-busy={starting || undefined}
                aria-label={t('jobs.cardRestart')}
                title={t('jobs.cardRestart')}
                data-testid={`job-start-${job.id}`}
              >
                <span aria-hidden="true">&#x21BB;</span> {t('jobs.cardRestart')}
              </button>
              {/* #84: throw the paused run away (the service ends it as cancelled). */}
              {onStop && (
                <button
                  type="button"
                  className="sv-btn sv-btn--ghost sv-btn--sm"
                  onClick={() => setConfirmPaused('discard')}
                  aria-label={t('jobs.cardDiscardPaused')}
                  title={t('jobs.cardDiscardPaused')}
                  data-testid={`job-discard-${job.id}`}
                >
                  <span aria-hidden="true">&#x2715;</span> {t('jobs.cardDiscard')}
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={() => void onStart(job.id, isWorkflow)}
              disabled={starting}
              aria-busy={starting || undefined}
              aria-label={t('jobs.cardStart')}
              title={t('jobs.cardStart')}
              data-testid={`job-start-${job.id}`}
            >
              <span aria-hidden="true">&#x25B6;</span> {t('jobs.cardStart')}
            </button>
          )}
          {/* 0.10.4 §B.2: only where pausing exists — a Sicherung is NotPausable. */}
          {isRunning && !isWorkflow && onPause && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={(e) => {
                e.stopPropagation();
                void onPause(job.id);
              }}
              disabled={pausing}
              aria-busy={pausing || undefined}
              aria-label={t('jobs.cardPause')}
              title={pausing ? t('jobs.cardPausing') : t('jobs.cardPause')}
            >
              <span aria-hidden="true">&#x23F8;</span> {t('jobs.cardPause')}
            </button>
          )}
          {lastRun && onShowLog && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={() => onShowLog(lastRun.id, job.name)}
              // Review 2026-11-12 #86: whose log it opens.
              aria-label={t('runLog.openFor', { name: job.name })}
              title={t('runLog.openFor', { name: job.name })}
              data-testid={`job-log-${job.id}`}
            >
              {/* The document glyph of the Dashboard's log buttons. */}
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M3 2h7l3 3v9a1 1 0 01-1 1H3a1 1 0 01-1-1V3a1 1 0 011-1z"
                  stroke="currentColor"
                  strokeWidth="1.2"
                />
                <path
                  d="M5 7h6M5 9.5h6M5 12h4"
                  stroke="currentColor"
                  strokeWidth="1"
                  strokeLinecap="round"
                />
              </svg>{' '}
              {/* #136: the word too — tooltips are unreliable over RDP. */}
              {t('runLog.title')}
            </button>
          )}
          {!isWorkflow && onPreview && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={() => onPreview(job.id)}
              aria-label={t('jobs.cardPreview')}
              title={t('jobs.cardPreview')}
              data-testid={`job-preview-${job.id}`}
            >
              <span aria-hidden="true">&#x1F441;</span> {t('jobs.cardPreviewShort')}
            </button>
          )}
          {onToggleEnabled && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={() => void onToggleEnabled(job.id, !job.enabled)}
              title={t('jobs.cardDisableHint')}
              data-testid={`job-toggle-enabled-${job.id}`}
            >
              {/* Glyph plus word: the state is never told by an icon alone. */}
              <span aria-hidden="true">&#x23FB;</span>{' '}
              {job.enabled ? t('jobs.cardDisable') : t('jobs.cardEnable')}
            </button>
          )}
          <button
            type="button"
            className="sv-btn sv-btn--ghost sv-btn--sm"
            onClick={() => onEdit(job.id, isWorkflow)}
            aria-label={t('jobs.cardEdit')}
            title={t('jobs.cardEdit')}
          >
            {/* #136: glyph and word, like the run actions (#64). */}
            <span aria-hidden="true">&#x270E;</span> {t('jobs.cardEdit')}
          </button>
          <button
            type="button"
            className="sv-btn sv-btn--ghost sv-btn--sm"
            onClick={() => onDelete(job.id, isWorkflow)}
            aria-label={t('jobs.cardDelete')}
            title={t('jobs.cardDelete')}
          >
            {/* #136: a bin, never the "✕" of "Verwerfen" — on a paused card
                the two sat side by side and looked like the same action. */}
            <span aria-hidden="true">&#x1F5D1;</span> {t('jobs.cardDelete')}
          </button>
        </div>
      </div>

      {/* Summary — what the job does and when, in plain words. Each line is
          single-line with an ellipsis; `title` carries the full text. */}
      {summaryLines.length > 0 && (
        <div className="sv-job-card__summary" data-testid={`job-summary-${job.id}`}>
          {summaryLines.map(({ kind, text }) => (
            <p
              key={kind}
              className={`sv-job-card__summary-line sv-job-card__summary-line--${kind}`}
              title={text}
            >
              {text}
            </p>
          ))}
        </div>
      )}

      {/* Meta row — the technical type label ("Workflow", "Einweg-Sync") is
          only shown while no What line says what the job does. */}
      {(showTypeLabel || lastRun || !job.enabled) && (
        <div className="sv-job-card__meta">
          {showTypeLabel && <span>{t(jobTypeLabelKey(String(job.type)), String(job.type))}</span>}
          {lastRun && (
            <span>
              {t('jobs.cardLastRun')}: {formatDate(lastRun.startedAt)}
              {lastRunAvg !== null && (
                <>
                  {' · '}
                  {t('jobs.cardLastRunAvg', {
                    // No bytes moved: no speed was measured — not "0 B/s".
                    speed: lastRun.throughputBytes === 0 ? '—' : `${formatBytes(lastRunAvg)}/s`,
                  })}
                </>
              )}
            </span>
          )}
          {runCounts !== null && (
            <span
              className="sv-job-card__run-counts"
              title={runCounts}
              data-testid={`job-run-counts-${job.id}`}
            >
              {runCounts}
            </span>
          )}
          {!job.enabled && <span>{t('jobs.cardDisabled')}</span>}
          {/* #83: a paused job starts neither by schedule nor by file change. */}
          {/* #15: the pause lifts itself 24 h after it began — say when. */}
          {isPaused && (
            <span data-testid={`job-paused-hint-${job.id}`}>
              {pauseUntil === null
                ? t('jobs.cardPausedHint')
                : // The pause ends at the next automatic trigger, so the run
                  // can stay "paused" for days after its end: a date in the
                  // past read as a broken pause.
                  pauseUntil <= Date.now()
                  ? t('jobs.cardPauseExpiredHint')
                  : t('jobs.cardPausedUntilHint', { until: formatDate(pauseUntil) })}
            </span>
          )}
        </div>
      )}

      {reason !== null && (
        <p
          className="sv-job-card__reason"
          title={reasonTitle ?? reason}
          data-testid={`job-reason-${job.id}`}
        >
          {reason}
        </p>
      )}

      {unboundedBackup && (
        <div
          className="sv-job-card__retention-warning"
          data-testid={`job-unbounded-backup-${job.id}`}
        >
          {/* Glyph plus words: never colour alone. */}
          <span>
            <span aria-hidden="true">{STATUS_ICONS['warning']} </span>
            {t('retention.unboundedWarning')}
          </span>
          {onLimitBackups && workflow && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={() => setConfirmLimit(true)}
              data-testid={`job-limit-backups-${job.id}`}
            >
              {t('retention.fixButton', { count: DEFAULT_KEEP_COUNT })}
            </button>
          )}
        </div>
      )}

      {/* v0.3.0: compact live progress strip — renders only when the job
          is currently running and the WebSocket has delivered a progress
          sample. Intentionally smaller than the Dashboard running-jobs
          card (no section wrapper, tighter rows, shared pulse styling). */}
      {liveProgress && <SyncLiveStrip jobName={job.name} progress={liveProgress} />}

      {/* #84: Pause was accepted; the run pauses after the file in hand. */}
      {pausing && isRunning && !isCancelling && (
        <p className="sv-job-card__cancelling" role="status" data-testid={`job-pausing-${job.id}`}>
          <span aria-hidden="true">{STATUS_ICONS['paused']} </span>
          {t('jobs.cardPausing')}
        </p>
      )}

      {/* #46: Stop was accepted; the run ends at the next unit boundary. */}
      {isCancelling && (
        <p
          className="sv-job-card__cancelling"
          role="status"
          data-testid={`job-cancelling-${job.id}`}
        >
          <span aria-hidden="true">{STATUS_ICONS['cancelled']} </span>
          {t('jobs.cancelling')}
        </p>
      )}

      {/* 0.10.4 §B.2: what a running Sicherung is doing right now. */}
      {isWorkflow && runProgress?.isRunning === true && (
        <WorkflowLiveStatus
          jobId={job.id}
          jobName={job.name}
          run={runProgress}
          workflow={workflow}
          startedAt={lastRun?.id === runProgress.runId ? lastRun.startedAt : runProgress.startedAt}
        />
      )}

      {/* Expanded body — mounted only while shown (#26): the collapsed
          state used to keep the whole log and step graph under display:none. */}
      {showExpanded && (
        <div className="sv-job-card__body">
          {/* Live pipeline graph */}
          {workflow && (
            <LivePipelineGraph
              steps={workflow.steps}
              edges={workflow.edges}
              stepStatuses={stepStatuses}
              // #126: after the run, a step that never ran is not "waiting".
              ended={runProgress !== undefined && !runProgress.isRunning}
            />
          )}

          {/* Live log */}
          {allLogs.length > 0 && <LiveLog logs={allLogs} maxHeight={160} />}

          {/* Run summary */}
          {runProgress?.summary && (
            <RunSummary summary={runProgress.summary} cancelled={runProgress.cancelled} />
          )}

          {/* #168: the archives — only once the user opened the card, so the
              Jobs page does not ask every NAS on load. */}
          {expanded && workflow && backupKeepCount !== null && backupHistoryApi && (
            <BackupHistoryList
              workflowId={workflow.id}
              keepCount={backupKeepCount}
              api={backupHistoryApi}
            />
          )}
        </div>
      )}

      {confirmPaused !== null && (
        <ConfirmDialog
          title={confirmPaused === 'restart' ? t('jobs.cardRestart') : t('jobs.cardDiscardPaused')}
          message={
            confirmPaused === 'restart'
              ? t('jobs.confirmRestartPaused', { name: job.name })
              : t('jobs.confirmDiscardPaused', { name: job.name })
          }
          confirmLabel={
            confirmPaused === 'restart' ? t('jobs.cardRestart') : t('jobs.cardDiscardPaused')
          }
          cancelLabel={t('common.cancel')}
          variant="danger"
          onConfirm={() => {
            const action = confirmPaused;
            setConfirmPaused(null);
            if (action === 'restart') void onStart(job.id, isWorkflow);
            else if (onStop) void onStop(job.id, isWorkflow);
          }}
          onCancel={() => setConfirmPaused(null)}
        />
      )}

      {confirmLimit && workflow && onLimitBackups && (
        <ConfirmDialog
          title={t('retention.confirmTitle')}
          message={t('retention.confirmMessage', { count: DEFAULT_KEEP_COUNT, name: job.name })}
          confirmLabel={t('retention.confirmButton', { count: DEFAULT_KEEP_COUNT })}
          cancelLabel={t('common.cancel')}
          onConfirm={() => {
            setConfirmLimit(false);
            void onLimitBackups(workflow.id, workflowWithDefaultRetention(workflow));
          }}
          onCancel={() => setConfirmLimit(false)}
        />
      )}
    </div>
  );
}

// UI-05: export the memoized component. Callbacks from JobsPage are
// `useCallback`'d and the data props are stable per-card, so memo skips
// re-rendering cards that didn't change on a WS progress event.
export const JobCard = React.memo(JobCardImpl);
