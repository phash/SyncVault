// ---------------------------------------------------------------------------
// SyncVault — live status of a running Sicherung (0.10.4 §B.2)
// ---------------------------------------------------------------------------
//   Läuft seit 02:14 · Schritt 3 von 4: Archiv packen (7z)
//   [████████████░░░░░░░░░░░]  52 %   daten/rechnung.pdf
//   Letzte Aktivität vor 1 s
//
// The bar is determinate from the step's percent (7-Zip), else from files x
// of y, else a calm indeterminate sweep (transform only, never blinking). The
// clock ticks every second and is therefore NOT in a live region: screen
// readers get a separate announcement, throttled, that changes with the step
// and in 10 % steps.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Workflow } from '@syncvault/core';
import type { WorkflowRunProgress } from '../hooks/useWorkflowProgress.js';
import { isSevenZipStep, stepLabel } from '../utils/step-label.js';

/** No event for this long and the heartbeat turns into a calm "no news" note — never an error. */
export const QUIET_AFTER_MS = 60_000;
/** Minimum gap between two screen-reader announcements. */
export const ANNOUNCE_INTERVAL_MS = 10_000;

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${minutes}:${seconds}` : `${minutes}:${seconds}`;
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState<number>(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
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
  const label = step === undefined ? null : stepLabel(t, definition, step.stepType);
  const position =
    label !== null && run.currentStepIndex !== null && run.totalSteps !== null
      ? { index: run.currentStepIndex + 1, total: run.totalSteps, step: label }
      : null;

  const elapsed = formatElapsed(now - startedAt);
  const line =
    position === null
      ? t('liveCard.elapsed', { elapsed })
      : t('liveCard.elapsedStep', { elapsed, ...position });

  const percent = step?.percent === undefined ? undefined : Math.round(step.percent);
  const files =
    step !== undefined && step.filesTotal > 0
      ? { done: step.filesCopied, total: step.filesTotal }
      : null;
  const barValue =
    percent ?? (files === null ? null : Math.round((files.done / files.total) * 100));

  const quietMs = Math.max(0, now - run.lastEventAt);
  const heartbeat =
    quietMs >= QUIET_AFTER_MS
      ? t(isSevenZipStep(definition) ? 'liveCard.quietSevenZip' : 'liveCard.quiet', {
          minutes: Math.floor(quietMs / 60_000),
        })
      : t('liveCard.lastActivity', { seconds: Math.floor(quietMs / 1000) });

  const announcement = useThrottledText(
    position === null
      ? ''
      : percent === undefined
        ? t('liveCard.announce', position)
        : t('liveCard.announcePercent', { ...position, percent: Math.floor(percent / 10) * 10 }),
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
      <p className="sv-wf-live__heartbeat" data-testid={`workflow-live-heartbeat-${jobId}`}>
        {heartbeat}
      </p>
      <p className="sv-sr-only" aria-live="polite" data-testid={`workflow-live-announce-${jobId}`}>
        {announcement}
      </p>
    </div>
  );
}
