// ---------------------------------------------------------------------------
// SyncVault — LogConsole
// ---------------------------------------------------------------------------
// Terminal-style live event log for the dashboard.
// Subscribes to WebSocket events and accumulates log lines.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { jobErrorText, useServiceEvents } from '../hooks/useWebSocket.js';
import { formatEstimatedDuration } from '../utils/cron-utils.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LogEntry {
  /** Stable monotonic id so React keys survive the head-slice (UI-09). */
  id: number;
  timestamp: number;
  type: string;
  message: string;
  level: 'info' | 'success' | 'warning' | 'error';
}

export interface LogConsoleProps {
  /**
   * id → display name for jobs AND workflows (APP-15). A Sicherung is a
   * workflow; looking names up in the job list alone printed "Unbekannt".
   */
  names: ReadonlyMap<string, string>;
  maxLines?: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTime(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/** i18n key of a run status — the same labels the activity feed uses. */
const STATUS_KEYS: Record<string, string> = {
  success: 'jobs.success',
  warning: 'jobs.warning',
  error: 'jobs.error',
  cancelled: 'jobs.cancelled',
  skipped: 'jobs.skipped',
  paused: 'jobs.paused',
  running: 'jobs.running',
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const DEFAULT_MAX_LINES = 100;

export function LogConsole({
  names,
  maxLines = DEFAULT_MAX_LINES,
}: LogConsoleProps): React.JSX.Element {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastProgressRef = useRef<string>('');
  // UI-09: monotonic id source for stable React keys (survives head-slicing).
  const nextIdRef = useRef(0);
  /**
   * Review 2026-11-12 #130: lines that came in while the window was hidden
   * (tray). They are added — all of them — when it is visible again, so a
   * hidden window neither renders nor lays out the console per event.
   */
  const pendingRef = useRef<LogEntry[]>([]);

  const nameOf = (id: string): string => names.get(id) ?? t('common.unknown');

  const finishedLine = (
    name: string,
    success: boolean,
    status: string,
    stats: { durationMs: number; files: number } | null,
  ): Pick<LogEntry, 'message' | 'level'> => {
    if (success) {
      const text = stats
        ? t('dashboard.jobFinished', {
            name,
            duration: formatEstimatedDuration(stats.durationMs, t),
            files: stats.files,
          })
        : t('dashboard.jobFinishedShort', { name });
      return { message: `\u2713 ${text}`, level: 'success' };
    }
    // APP-20: a failed run used to get a ✓ and the raw English status.
    const isError = status === 'error';
    const label = t(STATUS_KEYS[status] ?? 'common.unknown');
    return {
      message: `${isError ? '\u2717' : '\u26A0'} ${t('dashboard.jobEnded', { name, status: label })}`,
      level: isError ? 'error' : 'warning',
    };
  };

  // APP-12: every event is delivered synchronously — no single-slot
  // `lastEvent` that drops the first of two events arriving in one batch.
  useServiceEvents((event) => {
    let entry: Omit<LogEntry, 'id' | 'timestamp' | 'type'> | null = null;

    switch (event.type) {
      case 'job:started':
        entry = {
          message: `\u25B6 ${t('dashboard.jobStarted', { name: nameOf(event.payload.jobId) })}`,
          level: 'info',
        };
        break;

      case 'job:finished': {
        const { status, result } = event.payload;
        entry = finishedLine(
          nameOf(event.payload.jobId),
          status === 'success',
          status,
          result
            ? {
                durationMs: Math.max(0, result.finishedAt - result.startedAt),
                files: result.filesCopied,
              }
            : null,
        );
        break;
      }

      // Review 2026-11-12 #45: a Sicherung's end line comes from
      // `workflow:finished`, which carries the run row's real status — a
      // cancel is "Cancelled" (warning), not a failure, and a partial run is
      // already `warning` there (CORE-19). It is also the one end event sent
      // on every path, an executor that threw included.
      case 'workflow:finished': {
        const { status, summary, workflowId } = event.payload;
        entry = finishedLine(nameOf(workflowId), status === 'success', status, {
          durationMs: summary.durationMs,
          files: summary.filesCopied,
        });
        break;
      }

      case 'job:error':
        entry = {
          message: `\u2717 ${t('dashboard.jobError', { name: nameOf(event.payload.jobId), message: jobErrorText(event.payload) })}`,
          level: 'error',
        };
        break;

      case 'job:progress': {
        // Throttle progress: only log when currentFile changes
        const progressKey = `${event.payload.runId}:${event.payload.currentFile}`;
        if (progressKey === lastProgressRef.current) return;
        lastProgressRef.current = progressKey;

        if (event.payload.currentFile) {
          entry = {
            message: `  ${event.payload.filesCopied}/${event.payload.filesTotal} ${event.payload.currentFile}`,
            level: 'info',
          };
        }
        break;
      }
    }

    if (entry) {
      const withId: LogEntry = {
        ...entry,
        timestamp: Date.now(),
        type: event.type,
        id: nextIdRef.current++,
      };
      if (document.visibilityState === 'hidden') {
        pendingRef.current.push(withId);
        return;
      }
      setEntries((prev) => {
        const next = [...prev, withId];
        return next.length > maxLines ? next.slice(-maxLines) : next;
      });
    }
  });

  // #130: shown again — add what came in while hidden, in one render.
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'hidden' || pendingRef.current.length === 0) return;
      const pending = pendingRef.current;
      pendingRef.current = [];
      setEntries((prev) => {
        const next = [...prev, ...pending];
        return next.length > maxLines ? next.slice(-maxLines) : next;
      });
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return (): void => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [maxLines]);

  // Auto-scroll
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [entries]);

  return (
    <div className="sv-section-card">
      <div className="sv-section-card__header">
        <h3 className="sv-section-card__title">{t('dashboard.logConsole')}</h3>
      </div>
      <div
        className="sv-log-console"
        ref={scrollRef}
        role="log"
        aria-label={t('dashboard.logConsole')}
        aria-live="polite"
        data-testid="log-console"
      >
        {entries.length === 0 ? (
          <div className="sv-log-console__line sv-log-console__line--info" data-testid="log-empty">
            {t('dashboard.noLogs')}
          </div>
        ) : (
          entries.map((entry) => (
            <div
              key={entry.id}
              className={`sv-log-console__line sv-log-console__line--${entry.level}`}
              data-testid="log-line"
            >
              <span className="sv-log-console__timestamp">[{formatTime(entry.timestamp)}]</span>
              {entry.message}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
