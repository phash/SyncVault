// ---------------------------------------------------------------------------
// SyncVault — a Sicherung's step and end lines in the user's language
// ---------------------------------------------------------------------------
// Review 2026-11-12 #58: the service writes these run log lines in English
// ("Step 2/3 started: backup (7z)", "Workflow finished: … 4831838208
// byte(s)") and, since schema V17, stores a code and the values beside them
// (`WorkflowRunLog`, `RUN_LOG_LINE_CODES`). This turns such a row into the
// sentence the user reads. Any other row — and a coded row whose values are
// missing — returns null and keeps its message.
// ---------------------------------------------------------------------------

import type { TFunction } from 'i18next';
import { RunStatus } from '@syncvault/core';
import type { LogEntry, LogParams } from '@syncvault/core';
import { formatBytes, formatDate, formatRunDuration } from './format.js';
import { runStatusLabelKey } from './run-status.js';
import { stepLabelOf } from './step-label.js';

const RUN_STATUSES: ReadonlySet<string> = new Set(Object.values(RunStatus));

function isRunStatus(value: string | undefined): value is RunStatus {
  return value !== undefined && RUN_STATUSES.has(value);
}

function num(params: LogParams, key: string): number | undefined {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function str(params: LogParams, key: string): string | undefined {
  const v = params[key];
  return typeof v === 'string' ? v : undefined;
}

function stepVars(
  params: LogParams,
  t: TFunction,
): { position: string; total: number; step: string } | null {
  const total = num(params, 'total');
  const type = str(params, 'type');
  const position = params['position'];
  if (total === undefined || type === undefined) return null;
  if (typeof position !== 'number' && position !== '?') return null;
  const packed = params['packed'];
  return {
    position: String(position),
    total,
    step: stepLabelOf(t, type, {
      ...(typeof packed === 'boolean' ? { packed } : {}),
      ...(str(params, 'format') === undefined ? {} : { format: str(params, 'format') }),
    }),
  };
}

export function runLogLineText(
  entry: Pick<LogEntry, 'code' | 'params'>,
  t: TFunction,
): string | null {
  const params = entry.params;
  if (params === undefined || params === null) return null;
  switch (entry.code) {
    case 'WF_STEP_STARTED': {
      const vars = stepVars(params, t);
      return vars === null ? null : t('runLog.line.stepStarted', vars);
    }
    case 'WF_STEP_FINISHED': {
      const vars = stepVars(params, t);
      const durationMs = num(params, 'durationMs');
      if (vars === null || durationMs === undefined) return null;
      return t('runLog.line.stepFinished', { ...vars, duration: formatRunDuration(durationMs) });
    }
    case 'WF_RUN_FINISHED': {
      const status = str(params, 'status');
      const found = num(params, 'filesScanned');
      const written = num(params, 'filesCopied');
      const bytes = num(params, 'bytes');
      if (
        !isRunStatus(status) ||
        found === undefined ||
        written === undefined ||
        bytes === undefined
      ) {
        return null;
      }
      return t('runLog.line.runFinished', {
        status: t(runStatusLabelKey(status)),
        found,
        written,
        size: formatBytes(bytes),
      });
    }
    // Review 2026-11-12 #40: a plain job's own lines.
    case 'JOB_RUN_STARTED': {
      const job = str(params, 'job');
      return job === undefined ? null : t('runLog.line.jobStarted', { job });
    }
    case 'JOB_RUN_FINISHED': {
      const status = str(params, 'status');
      const resumed = params['resumed'];
      const copied = num(params, 'copied');
      const deleted = num(params, 'deleted');
      const skipped = num(params, 'skipped');
      if (
        (status !== 'completed' && status !== 'failed') ||
        typeof resumed !== 'boolean' ||
        copied === undefined ||
        deleted === undefined ||
        skipped === undefined
      ) {
        return null;
      }
      const line = t(status === 'failed' ? 'runLog.line.jobFailed' : 'runLog.line.jobCompleted', {
        copied,
        deleted,
        skipped,
      });
      return resumed ? `${line} ${t('runLog.line.resumed')}` : line;
    }
    case 'JOB_RUN_PAUSED': {
      const copied = num(params, 'copied');
      const remaining = num(params, 'remaining');
      if (copied === undefined || remaining === undefined) return null;
      return t('runLog.line.jobPaused', { copied, remaining });
    }
    case 'JOB_DRIVE_WAIT': {
      const volume = str(params, 'volume');
      return volume === undefined ? null : t('runLog.line.driveWait', { volume });
    }
    case 'FILE_ERRORS_MORE': {
      const count = num(params, 'count');
      return count === undefined ? null : t('runLog.line.fileErrorsMore', { count });
    }
    case 'RUN_HELD_BACK_PAUSED': {
      // Review 2026-11-12 #135: local time, as on the job card.
      const until = num(params, 'until');
      return until === undefined
        ? null
        : t('runLog.line.heldBackPaused', { until: formatDate(until) });
    }
    default:
      return null;
  }
}
