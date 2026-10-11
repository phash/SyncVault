import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run, SyncProgress, Workflow } from '@syncvault/core';
import { RunStatus } from '@syncvault/core';
import { LivePipelineGraph } from './LivePipelineGraph.js';
import { LiveLog } from './LiveLog.js';
import { RunSummary } from './RunSummary.js';
import { WorkflowLiveStatus } from './WorkflowLiveStatus.js';
import type { StepStatus, WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
// UI-03: shared singleton formatters (formatBytes/formatDate) — previously
// duplicated locally in this component.
import { formatBytes, formatDate } from '../utils/format.js';
import { describeJob } from '../utils/job-summary.js';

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

function getStatusKey(lastRun: Run | undefined, isRunning: boolean): string {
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

// UI-05: memoized so an unchanged card does not reconcile on every WS event.
// JobsPage rebuilds the live-progress maps on each event, but the per-card
// props (job, lastRun, runProgress, liveProgress) are stable for cards that
// aren't the running one — React.memo's shallow compare skips them.
function JobCardImpl({
  job,
  lastRun,
  workflow,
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
}: JobCardProps): React.JSX.Element {
  const { t } = useTranslation();
  const isWorkflow = job.type === 'workflow';
  // v0.3.0: having a live-progress sample is itself a strong signal the
  // job is running — more current than the DB's last-run status.
  const isRunning =
    liveProgress !== undefined || (runProgress?.isRunning ?? lastRun?.status === RunStatus.Running);
  const isPaused = lastRun?.status === RunStatus.Paused;
  const [expanded, setExpanded] = useState(false);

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

  const showExpanded = expanded || isRunning;
  const statusClass = getStatusClass(lastRun, isRunning ?? false);

  // v0.3.0: derived values for the compact live strip. Cheap to compute
  // on every render — no need to memoize.
  const livePct = liveProgress
    ? liveProgress.bytesTotal > 0
      ? Math.round((liveProgress.bytesCopied / liveProgress.bytesTotal) * 100)
      : liveProgress.filesTotal > 0
        ? Math.round((liveProgress.filesCopied / liveProgress.filesTotal) * 100)
        : 0
    : 0;
  const liveSpeed =
    liveProgress && liveProgress.bytesPerSecond > 0
      ? `${formatBytes(liveProgress.bytesPerSecond)}/s`
      : '—';

  // UI-05: collect all logs from all steps for the live log view — memoized
  // so it only recomputes when the run progress object changes.
  const allLogs = useMemo(
    () =>
      runProgress
        ? Array.from(runProgress.steps.values())
            .flatMap((s) => s.logs)
            .sort((a, b) => a.timestamp - b.timestamp)
        : [],
    [runProgress],
  );

  // UI-05: build the step-status map once per runProgress change instead of
  // on every render (it was previously rebuilt inline in the JSX, handing
  // LivePipelineGraph a brand-new Map each render and defeating its memo).
  const stepStatuses = useMemo(() => {
    const map = new Map<string, StepStatus>();
    if (runProgress?.steps) {
      for (const [k, v] of runProgress.steps.entries()) map.set(k, v.status);
    }
    return map;
  }, [runProgress]);

  return (
    <div
      className={`sv-job-card${showExpanded ? ' sv-job-card--expanded' : ''}${liveProgress ? ' sv-job-card--live' : ''}`}
      role="listitem"
      aria-label={job.name}
    >
      {/* Header — APP-24: the expand toggle is a real <button> that holds
          only the status and the name; the action buttons are its siblings,
          not nested interactive content inside a role="button". */}
      <div className="sv-job-card__header">
        <button
          type="button"
          className="sv-job-card__toggle"
          onClick={() => setExpanded(!expanded)}
          aria-expanded={showExpanded}
        >
          <span
            className={`sv-job-card__status sv-job-card__status-icon sv-job-card__status--${statusClass}`}
            aria-hidden="true"
          >
            {STATUS_ICONS[statusClass] ?? STATUS_ICONS['idle']}
          </span>
          <span className="sv-job-card__name">{job.name}</span>
          <span className="sv-job-card__status-text sv-sr-only">
            {t(getStatusKey(lastRun, isRunning ?? false))}
          </span>
        </button>

        {/* Quick actions */}
        <div className="sv-job-card__actions">
          {isRunning ? (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={(e) => {
                e.stopPropagation();
                if (onStop) void onStop(job.id, isWorkflow);
              }}
              aria-label={t('jobs.cardStop')}
              title={t('jobs.cardStop')}
              data-testid={`job-stop-${job.id}`}
            >
              &#x25A0;
            </button>
          ) : isPaused ? null : (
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
              &#x25B6;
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
              aria-label={t('jobs.cardPause')}
              title={t('jobs.cardPause')}
            >
              &#x23F8;
            </button>
          )}
          {isPaused && onResume && (
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-btn--sm"
              onClick={(e) => {
                e.stopPropagation();
                void onResume(job.id);
              }}
              aria-label={t('jobs.cardResume')}
              title={t('jobs.cardResume')}
            >
              &#x25B6;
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
              &#x1F441;
            </button>
          )}
          <button
            type="button"
            className="sv-btn sv-btn--ghost sv-btn--sm"
            onClick={() => onEdit(job.id, isWorkflow)}
            aria-label={t('jobs.cardEdit')}
            title={t('jobs.cardEdit')}
          >
            &#x270E;
          </button>
          <button
            type="button"
            className="sv-btn sv-btn--ghost sv-btn--sm"
            onClick={() => onDelete(job.id, isWorkflow)}
            aria-label={t('jobs.cardDelete')}
            title={t('jobs.cardDelete')}
          >
            &#x2715;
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
          {showTypeLabel && <span>{t(`jobs.${job.type}`, job.type)}</span>}
          {lastRun && (
            <span>
              {t('jobs.cardLastRun')}: {formatDate(lastRun.startedAt)}
            </span>
          )}
          {!job.enabled && <span>{t('jobs.cardDisabled')}</span>}
        </div>
      )}

      {/* v0.3.0: compact live progress strip — renders only when the job
          is currently running and the WebSocket has delivered a progress
          sample. Intentionally smaller than the Dashboard running-jobs
          card (no section wrapper, tighter rows, shared pulse styling). */}
      {liveProgress && (
        <div className="sv-job-card__live" aria-live="polite">
          <div
            className="sv-running-job__bar"
            role="progressbar"
            aria-valuenow={livePct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={`${job.name}: ${livePct}%`}
          >
            <div className="sv-running-job__bar-fill" style={{ width: `${livePct}%` }} />
          </div>
          <div className="sv-job-card__live-stats">
            <span className="sv-running-job__pct">{livePct}%</span>
            <span className="sv-running-job__files">
              {liveProgress.filesCopied} / {liveProgress.filesTotal}
            </span>
            <span
              className="sv-running-job__speed"
              aria-label={t('dashboard.runningSpeed')}
              title={t('dashboard.runningSpeed')}
            >
              {liveSpeed}
            </span>
            <span className="sv-running-job__bytes">
              {formatBytes(liveProgress.bytesCopied)} / {formatBytes(liveProgress.bytesTotal)}
            </span>
          </div>
          {liveProgress.currentFile && (
            <div className="sv-running-job__current" title={liveProgress.currentFile}>
              {liveProgress.currentFile}
            </div>
          )}
        </div>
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

      {/* Expanded body */}
      <div className="sv-job-card__body">
        {/* Live pipeline graph */}
        {workflow && (
          <LivePipelineGraph
            steps={workflow.steps}
            edges={workflow.edges}
            stepStatuses={stepStatuses}
          />
        )}

        {/* Live log */}
        {allLogs.length > 0 && <LiveLog logs={allLogs} maxHeight={160} />}

        {/* Run summary */}
        {runProgress?.summary && <RunSummary summary={runProgress.summary} />}
      </div>
    </div>
  );
}

// UI-05: export the memoized component. Callbacks from JobsPage are
// `useCallback`'d and the data props are stable per-card, so memo skips
// re-rendering cards that didn't change on a WS progress event.
export const JobCard = React.memo(JobCardImpl);
