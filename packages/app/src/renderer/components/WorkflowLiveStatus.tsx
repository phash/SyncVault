// ---------------------------------------------------------------------------
// SyncVault — live status of a running Sicherung (0.10.4 §B.2)
// ---------------------------------------------------------------------------
//   Laufzeit 02:14 · Schritt 3 von 4: Archiv packen (7z)
//   [████████████░░░░░░░░░░░]  52 %   daten/rechnung.pdf
//   Letzte Aktivität vor 1 s
//   ~~~~ speed curve ~~~~  Jetzt 48.2 MB/s · Ø 41.7 MB/s
//   Kopieren aufs Ziel · 18.6 GB von 30.0 GB
//   Packen: fertig nach 8 min 12 s, Ø 61.0 MB/s
//
// The bar is determinate from the step's percent (7-Zip), else from files x
// of y, else a calm indeterminate sweep (transform only, never blinking). The
// clock ticks every second and is therefore NOT in a live region: screen
// readers get a separate announcement, throttled, that changes with the step
// and in 10 % steps.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { formatPhaseSummary } from '@syncvault/core';
import type { Workflow } from '@syncvault/core';
import type { FinishedPhase, WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
import { useSpeedHistory } from '../hooks/useSpeedHistory.js';
import { formatBytes, formatRunDuration } from '../utils/format.js';
import { QUIET_AFTER_MS, curveSpeed, deriveWorkflowLive, useNow } from '../utils/live-transfer.js';
import { isSevenZipStep, stepLabel } from '../utils/step-label.js';
import { SpeedCurve } from './SpeedCurve.js';
import { TransferStats } from './TransferStats.js';

/** No event for this long and the heartbeat turns into a calm "no news" note — never an error. */
export { QUIET_AFTER_MS };
/** Minimum gap between two screen-reader announcements. */
export const ANNOUNCE_INTERVAL_MS = 10_000;

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${minutes}:${seconds}` : `${minutes}:${seconds}`;
}

/** `text`, but changed at most once per `intervalMs` — the latest value wins. */
export function useThrottledText(text: string, intervalMs: number): string {
  const [shown, setShown] = useState(text);
  const lastShownAt = useRef<number | null>(null);
  useEffect(() => {
    if (text === shown) return undefined;
    const last = lastShownAt.current;
    const wait = last === null ? 0 : Math.max(0, last + intervalMs - Date.now());
    const timer = setTimeout(() => {
      lastShownAt.current = Date.now();
      setShown(text);
    }, wait);
    return () => clearTimeout(timer);
  }, [text, shown, intervalMs]);
  return shown;
}

function phaseDoneText(t: TFunction, phase: FinishedPhase): string {
  const { bytesPerSecond } = formatPhaseSummary(phase.bytes, phase.durationMs);
  return t('liveCard.phaseDone', {
    phase: t(`liveCard.phase.${phase.phase}`),
    // A duration, not a clock reading (Review 2026-11-12 #137).
    duration: formatRunDuration(phase.durationMs),
    speed: bytesPerSecond === null ? '—' : `${formatBytes(bytesPerSecond)}/s`,
  });
}

interface WorkflowLiveStatusProps {
  jobId: string;
  jobName: string;
  run: WorkflowRunProgress;
  workflow?: Workflow;
  /** When the run started: its `runs` row when the card has it, else the first event heard. */
  startedAt: number;
}

export function WorkflowLiveStatus({
  jobId,
  jobName,
  run,
  workflow,
  startedAt,
}: WorkflowLiveStatusProps): React.JSX.Element {
  const { t } = useTranslation();
  const now = useNow(1000);

  const stepId = run.currentStepId;
  const step = stepId === null ? undefined : run.steps.get(stepId);
  const definition = stepId === null ? undefined : workflow?.steps.find((s) => s.id === stepId);
  // A step known only by id (no definition, no type yet) has no name: no label.
  const rawLabel = step === undefined ? '' : stepLabel(t, definition, step.stepType);
  const label = rawLabel === '' ? null : rawLabel;
  const position =
    label !== null && run.currentStepIndex !== null && run.totalSteps !== null
      ? { index: run.currentStepIndex + 1, total: run.totalSteps, step: label }
      : null;

  // Review 2026-11-12 #44: a run joined mid-step knows its step but not the
  // step's position in the workflow — name the step without "x of y".
  const elapsed = formatElapsed(now - startedAt);
  const line =
    position !== null
      ? t('liveCard.elapsedStep', { elapsed, ...position })
      : label !== null
        ? t('liveCard.elapsedStepNoIndex', { elapsed, step: label })
        : t('liveCard.elapsed', { elapsed });

  const live = deriveWorkflowLive(run, startedAt, now);
  const samples = useSpeedHistory(run.runId, curveSpeed(live));
  const hasTransfer = [...run.steps.values()].some((s) => s.phase !== undefined);
  const finishedPhases: FinishedPhase[] = [...run.steps.values()].flatMap(
    (s) => s.finishedPhases ?? [],
  );

  const percent =
    step?.percent !== undefined || live.bytesTotal !== null
      ? (live.percent ?? undefined)
      : undefined;
  const files =
    step !== undefined && step.filesTotal > 0
      ? { done: step.filesCopied, total: step.filesTotal }
      : null;
  const barValue = live.percent;

  const quietMs = Math.max(0, now - run.lastEventAt);
  const heartbeat =
    quietMs >= QUIET_AFTER_MS
      ? t(isSevenZipStep(definition) ? 'liveCard.quietSevenZip' : 'liveCard.quiet', {
          minutes: Math.floor(quietMs / 60_000),
        })
      : t('liveCard.lastActivity', { seconds: Math.floor(quietMs / 1000) });

  const tenths = percent === undefined ? undefined : Math.floor(percent / 10) * 10;
  const announcement = useThrottledText(
    position !== null
      ? tenths === undefined
        ? t('liveCard.announce', position)
        : t('liveCard.announcePercent', { ...position, percent: tenths })
      : label !== null
        ? tenths === undefined
          ? t('liveCard.announceNoIndex', { step: label })
          : t('liveCard.announcePercentNoIndex', { step: label, percent: tenths })
        : '',
    ANNOUNCE_INTERVAL_MS,
  );
  const progressLabel = t('liveCard.progressLabel', { name: jobName });

  return (
    <div className="sv-wf-live" data-testid={`workflow-live-${jobId}`}>
      <p className="sv-wf-live__line" title={line} data-testid={`workflow-live-step-${jobId}`}>
        {line}
      </p>
      {barValue !== null ? (
        <div
          className="sv-wf-live__bar"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={barValue}
          aria-label={progressLabel}
          data-testid={`workflow-live-bar-${jobId}`}
        >
          <div className="sv-wf-live__fill" style={{ width: `${barValue}%` }} />
        </div>
      ) : (
        <div
          className="sv-wf-live__bar"
          role="progressbar"
          aria-label={progressLabel}
          aria-valuetext={t('liveCard.working')}
          data-testid={`workflow-live-bar-${jobId}`}
        >
          <div className="sv-wf-live__indeterminate" />
        </div>
      )}
      <div className="sv-wf-live__stats">
        {percent !== undefined && (
          <span data-testid={`workflow-live-percent-${jobId}`}>
            {t('liveCard.percent', { percent })}
          </span>
        )}
        {files !== null && (
          <span data-testid={`workflow-live-files-${jobId}`}>{t('liveCard.files', files)}</span>
        )}
        {step !== undefined && step.currentFile !== '' && (
          <span className="sv-wf-live__current" title={step.currentFile}>
            {step.currentFile}
          </span>
        )}
      </div>
      {hasTransfer && (
        <>
          <SpeedCurve samples={samples} averageBytesPerSecond={live.average} />
          {live.showSpeed && (
            <TransferStats
              current={live.current}
              average={live.average}
              approximate={live.approximate}
              stalledForMs={live.stalledForMs}
              bigFile={live.bigFile}
              inFlight={live.inFlight}
              noFileDoneForMs={live.noFileDoneForMs}
            />
          )}
          {live.phaseLabel !== null && (
            <p className="sv-wf-live__phase" data-testid={`workflow-live-phase-${jobId}`}>
              {t(`liveCard.phase.${live.phaseLabel}`)}
              {live.bytesDone !== null && live.bytesTotal !== null && (
                <>
                  {' · '}
                  {t('liveCard.bytesOf', {
                    done: formatBytes(live.bytesDone),
                    total: formatBytes(live.bytesTotal),
                  })}
                </>
              )}
            </p>
          )}
          {finishedPhases.length > 0 && (
            <ul className="sv-wf-live__phases" data-testid={`workflow-live-phases-${jobId}`}>
              {finishedPhases.map((p, i) => (
                <li key={`${p.phase}-${i}`}>{phaseDoneText(t, p)}</li>
              ))}
            </ul>
          )}
        </>
      )}
      <p className="sv-wf-live__heartbeat" data-testid={`workflow-live-heartbeat-${jobId}`}>
        {heartbeat}
      </p>
      <p className="sv-sr-only" aria-live="polite" data-testid={`workflow-live-announce-${jobId}`}>
        {announcement}
      </p>
    </div>
  );
}
