// ---------------------------------------------------------------------------
// SyncVault — one row of the dashboard's running-jobs table
// ---------------------------------------------------------------------------
//   Job · Phase · Jetzt · Ø gesamt · Fortschritt · Stop
//
// The figures come from the same derivation as the job card
// (`utils/live-transfer.ts`), so dashboard and card never disagree. A quiet
// stream (stall, file in flight, no file done) renders through
// `TransferStats` — the one place that words it; otherwise "Jetzt" is a plain
// value because the Ø has its own column. Status is text, never colour alone.
// ---------------------------------------------------------------------------

import React, { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { SyncProgress, Workflow } from '@syncvault/core';
import type { WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
import { formatBytes } from '../utils/format.js';
import {
  deriveSyncLive,
  deriveWorkflowLive,
  nextSyncTrack,
  useNow,
  useSyncTrack,
} from '../utils/live-transfer.js';
import type { LiveTransfer } from '../utils/live-transfer.js';
import { stepLabel } from '../utils/step-label.js';
import { TransferStats } from './TransferStats.js';
import { ANNOUNCE_INTERVAL_MS, useThrottledText } from './WorkflowLiveStatus.js';

/** A row tells the section when it needs attention (stalled / no file done). */
export type AttentionReporter = (id: string, name: string, needsAttention: boolean) => void;

function useReportAttention(
  report: AttentionReporter | undefined,
  id: string,
  name: string,
  live: LiveTransfer,
): void {
  const needs = live.stalledForMs !== null || live.noFileDoneForMs !== null;
  useEffect(() => {
    report?.(id, name, needs);
    return (): void => report?.(id, name, false);
  }, [report, id, name, needs]);
}

/**
 * Screen-reader summary of the running section: how many jobs run and which
 * ones made no progress. Throttled, so start/finish/stall changes are
 * announced at most once per interval — the rows themselves tick every second.
 */
export function RunningAnnouncer({
  count,
  stalledNames,
}: {
  count: number;
  stalledNames: string[];
}): React.JSX.Element {
  const { t } = useTranslation();
  const text =
    t('dashboard.runningAnnounce', { count }) +
    (stalledNames.length > 0
      ? `. ${t('dashboard.runningAnnounceStalled', { names: stalledNames.join(', ') })}`
      : '');
  const shown = useThrottledText(text, ANNOUNCE_INTERVAL_MS);
  return (
    <p className="sv-sr-only" aria-live="polite" data-testid="running-announce">
      {shown}
    </p>
  );
}

export interface RunningJobRowProps extends Pick<
  LiveTransfer,
  | 'current'
  | 'average'
  | 'approximate'
  | 'stalledForMs'
  | 'inFlight'
  | 'noFileDoneForMs'
  | 'bigFile'
  | 'percent'
> {
  /** Stable key for test ids (run id of a sync job, workflow id of a Sicherung). */
  id: string;
  name: string;
  phaseLabel: string;
  /**
   * Review 2026-11-12 #56: stop this run. Without it the button is shown but
   * not usable (the row's job is not known yet).
   */
  onStop?: () => void;
  /** Stop was sent and the run has not ended yet. */
  stopping?: boolean;
}

function speed(value: number | null): string {
  return value === null ? '—' : `${formatBytes(value)}/s`;
}

export function RunningJobRow({
  id,
  name,
  phaseLabel,
  current,
  average,
  approximate,
  stalledForMs,
  inFlight,
  noFileDoneForMs,
  bigFile,
  percent,
  onStop,
  stopping = false,
}: RunningJobRowProps): React.JSX.Element {
  const { t } = useTranslation();
  const quiet =
    bigFile !== null || stalledForMs !== null || inFlight !== null || noFileDoneForMs !== null;
  return (
    <tr className="sv-running-row" data-testid={`running-job-row-${id}`}>
      <td className="sv-running-row__name">{name}</td>
      <td>{phaseLabel}</td>
      <td data-testid={`running-job-now-${id}`} className="sv-running-row__now">
        {quiet ? (
          <TransferStats
            current={current}
            average={average}
            approximate={approximate}
            stalledForMs={stalledForMs}
            bigFile={bigFile}
            inFlight={inFlight}
            noFileDoneForMs={noFileDoneForMs}
          />
        ) : (
          `${approximate ? '≈ ' : ''}${speed(current)}`
        )}
      </td>
      <td data-testid={`running-job-avg-${id}`}>{speed(average)}</td>
      <td>
        <div className="sv-running-row__progress">
          <div
            className="sv-running-job__bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            aria-label={t('liveCard.progressLabel', { name })}
          >
            {percent !== null && (
              <div className="sv-running-job__bar-fill" style={{ width: `${percent}%` }} />
            )}
          </div>
          <span className="sv-running-job__pct">{percent === null ? '—' : `${percent} %`}</span>
        </div>
      </td>
      <td>
        <button
          type="button"
          className="sv-btn sv-btn--ghost sv-btn--sm"
          onClick={onStop}
          disabled={onStop === undefined || stopping}
          aria-busy={stopping || undefined}
          aria-label={t('dashboard.stopJob', { name })}
          data-testid={`running-job-stop-${id}`}
        >
          <span aria-hidden="true">&#x25A0; </span>
          {stopping ? t('jobs.cancelling') : t('jobs.cardStop')}
        </button>
      </td>
    </tr>
  );
}

/** A running sync job; ticks its own clock so only running rows re-render. */
export function SyncRunningRow({
  name,
  progress,
  onAttention,
  onStop,
  stopping,
}: {
  name: string;
  progress: SyncProgress;
  onAttention?: AttentionReporter;
  onStop?: () => void;
  stopping?: boolean;
}): React.JSX.Element {
  const { t } = useTranslation();
  const now = useNow(1000);
  const track = useSyncTrack(progress) ?? nextSyncTrack(null, progress, now);
  const live = deriveSyncLive(progress, track, now);
  useReportAttention(onAttention, progress.runId, name, live);
  return (
    <RunningJobRow
      {...live}
      id={progress.runId}
      name={name}
      phaseLabel={t('liveCard.phase.files')}
      onStop={onStop}
      stopping={stopping}
    />
  );
}

/**
 * Review 2026-11-12 #41: a sync job whose run row says it runs, before its
 * first progress sample — it is scanning and comparing the folders. No
 * figures yet: an indeterminate bar (no `aria-valuenow`) and the phase in
 * words. Replaced by the job's `SyncRunningRow` once a sample arrives.
 */
export function PreparingRunRow({
  id,
  name,
  onStop,
  stopping,
}: {
  id: string;
  name: string;
  onStop?: () => void;
  stopping?: boolean;
}): React.JSX.Element {
  const { t } = useTranslation();
  return (
    <RunningJobRow
      id={id}
      name={name}
      phaseLabel={t('dashboard.phasePreparing')}
      current={null}
      average={null}
      approximate={false}
      stalledForMs={null}
      inFlight={null}
      noFileDoneForMs={null}
      bigFile={null}
      percent={null}
      onStop={onStop}
      stopping={stopping}
    />
  );
}

/** A running Sicherung: several running steps read "N Schritte", their speeds summed. */
export function WorkflowRunningRow({
  workflow,
  run,
  startedAt,
  onAttention,
  cancelling = false,
  onStop,
}: {
  workflow: Workflow;
  run: WorkflowRunProgress;
  /**
   * The run's start for Ø: its `runs` row when known, else when the renderer
   * first heard the run. Steps that finished before the renderer joined sent
   * no `runBytes` it saw, so they contribute none (Ø reads low, never high).
   */
  startedAt: number;
  onAttention?: AttentionReporter;
  /**
   * Review 2026-11-12 #46: Stop was accepted (the run row says Cancelled)
   * and the run is winding down — the phase column says so.
   */
  cancelling?: boolean;
  onStop?: () => void;
}): React.JSX.Element {
  const { t } = useTranslation();
  const now = useNow(1000);
  const live = deriveWorkflowLive(run, startedAt, now);
  useReportAttention(onAttention, workflow.id, workflow.name, live);
  const step = run.currentStepId === null ? undefined : run.steps.get(run.currentStepId);
  const definition = workflow.steps.find((s) => s.id === run.currentStepId);
  let phaseLabel = '—';
  if (cancelling) phaseLabel = t('jobs.cancelling');
  else if (live.runningSteps > 1)
    phaseLabel = t('dashboard.stepsParallel', { count: live.runningSteps });
  else if (live.phaseLabel !== null) phaseLabel = t(`liveCard.phase.${live.phaseLabel}`);
  else if (step !== undefined) phaseLabel = stepLabel(t, definition, step.stepType);
  return (
    <RunningJobRow
      {...live}
      id={workflow.id}
      name={workflow.name}
      phaseLabel={phaseLabel}
      onStop={onStop}
      stopping={cancelling}
    />
  );
}
