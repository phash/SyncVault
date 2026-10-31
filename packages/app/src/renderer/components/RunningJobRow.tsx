// ---------------------------------------------------------------------------
// SyncVault — one row of the dashboard's running-jobs table
// ---------------------------------------------------------------------------
//   Job · Phase · Jetzt · Ø gesamt · Fortschritt
//
// The figures come from the same derivation as the job card
// (`utils/live-transfer.ts`), so dashboard and card never disagree. A quiet
// stream (stall, file in flight, no file done) renders through
// `TransferStats` — the one place that words it; otherwise "Jetzt" is a plain
// value because the Ø has its own column. Status is text, never colour alone.
// ---------------------------------------------------------------------------

import React from 'react';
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
    </tr>
  );
}

/** A running sync job; ticks its own clock so only running rows re-render. */
export function SyncRunningRow({
  name,
  progress,
}: {
  name: string;
  progress: SyncProgress;
}): React.JSX.Element {
  const { t } = useTranslation();
  const now = useNow(1000);
  const track = useSyncTrack(progress) ?? nextSyncTrack(null, progress, now);
  const live = deriveSyncLive(progress, track, now);
  return (
    <RunningJobRow
      {...live}
      id={progress.runId}
      name={name}
      phaseLabel={t('liveCard.phase.files')}
    />
  );
}

/** A running Sicherung: several running steps read "N Schritte", their speeds summed. */
export function WorkflowRunningRow({
  workflow,
  run,
}: {
  workflow: Workflow;
  run: WorkflowRunProgress;
}): React.JSX.Element {
  const { t } = useTranslation();
  const now = useNow(1000);
  const live = deriveWorkflowLive(run, run.startedAt, now);
  const step = run.currentStepId === null ? undefined : run.steps.get(run.currentStepId);
  const definition = workflow.steps.find((s) => s.id === run.currentStepId);
  let phaseLabel = '—';
  if (live.runningSteps > 1)
    phaseLabel = t('dashboard.stepsParallel', { count: live.runningSteps });
  else if (live.phaseLabel !== null) phaseLabel = t(`liveCard.phase.${live.phaseLabel}`);
  else if (step !== undefined) phaseLabel = stepLabel(t, definition, step.stepType);
  return <RunningJobRow {...live} id={workflow.id} name={workflow.name} phaseLabel={phaseLabel} />;
}
