// ---------------------------------------------------------------------------
// SyncVault — LogConsole
// ---------------------------------------------------------------------------
// Terminal-style live event log for the dashboard.
// Subscribes to WebSocket events and accumulates log lines.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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

/**
 * Review 2026-11-12 #27: one progress line per run at most this often. Each
 * throttled frame names a new file, so with several runs the console got ~10
 * lines per second per run and pushed an error line out within seconds.
 */
export const PROGRESS_LINE_INTERVAL_MS = 1000;

/** Distance from the bottom (px) that still counts as "following". */
const STICK_THRESHOLD_PX = 8;

/** Lines that a screen reader hears (#66) — never the per-file progress. */
const ANNOUNCED_TYPES = new Set(['job:started', 'job:finished', 'workflow:finished', 'job:error']);

/**
 * Appends `added` and trims to `maxLines`, dropping the oldest progress
 * lines first, so start, end and error lines outlive the per-file noise.
 */
function appendLines(prev: LogEntry[], added: LogEntry[], maxLines: number): LogEntry[] {
  const next = [...prev, ...added];
  let excess = next.length - maxLines;
  if (excess <= 0) return next;
  const kept: LogEntry[] = [];
  for (const entry of next) {
    if (excess > 0 && entry.type === 'job:progress') {
      excess--;
      continue;
    }
    kept.push(entry);
  }
  return excess > 0 ? kept.slice(excess) : kept;
}

/**
 * Review 2026-11-12 #130 follow-up: the lines that arrive while the window is
 * hidden (in the tray, for hours of a large sync). Only `maxLines` of them can
 * ever be shown, so the buffer is trimmed the way the console trims itself —
 * amortised, once it holds twice that — instead of keeping one entry, file
 * path included, per file.
 */
export function bufferHiddenLine(
  pending: LogEntry[],
  entry: LogEntry,
  maxLines: number,
): LogEntry[] {
  pending.push(entry);
  return pending.length > 2 * maxLines ? appendLines([], pending, maxLines) : pending;
}

/**
 * Review 2026-11-12 #97: memoised — the Dashboard re-renders on every live
 * frame, while the console's only prop (`names`) stays the same; its own
 * lines come from its event subscription.
 */
export const LogConsole = React.memo(function LogConsole({
  names,
  maxLines = DEFAULT_MAX_LINES,
}: LogConsoleProps): React.JSX.Element {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** #27: per run, the file and time of its last progress line. */
  const lastProgressRef = useRef(new Map<string, { file: string; at: number }>());
  /** #27: false once the user scrolled up; new lines then leave the view alone. */
  const stickToBottomRef = useRef(true);
  /** #66: the latest start/end/error line, for the screen-reader region. */
  const [announcement, setAnnouncement] = useState('');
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
            duration: formatEstimatedDuration(stats.durationMs),
            count: stats.files,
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
        lastProgressRef.current.delete(event.payload.runId);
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

      case 'job:paused':
        lastProgressRef.current.delete(event.payload.runId);
        break;

      case 'job:error':
        lastProgressRef.current.delete(event.payload.runId);
        entry = {
          message: `\u2717 ${t('dashboard.jobError', { name: nameOf(event.payload.jobId), message: jobErrorText(event.payload) })}`,
          level: 'error',
        };
        break;

      case 'job:progress': {
        // #27: per run — a new file, and not more often than once a second.
        const { runId, currentFile } = event.payload;
        if (!currentFile) return;
        const last = lastProgressRef.current.get(runId);
        const now = Date.now();
        if (last && (last.file === currentFile || now - last.at < PROGRESS_LINE_INTERVAL_MS)) {
          return;
        }
        lastProgressRef.current.set(runId, { file: currentFile, at: now });
        entry = {
          message: `  ${event.payload.filesCopied}/${event.payload.filesTotal} ${currentFile}`,
          level: 'info',
        };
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
      if (ANNOUNCED_TYPES.has(withId.type)) setAnnouncement(withId.message);
      if (document.visibilityState === 'hidden') {
        pendingRef.current = bufferHiddenLine(pendingRef.current, withId, maxLines);
        return;
      }
      setEntries((prev) => appendLines(prev, [withId], maxLines));
    }
  });

  // #130: shown again — add what came in while hidden, in one render.
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'hidden' || pendingRef.current.length === 0) return;
      const pending = pendingRef.current;
      pendingRef.current = [];
      setEntries((prev) => appendLines(prev, pending, maxLines));
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return (): void => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [maxLines]);

  // #27: follow new lines only while the view is at the bottom. Scrolled up,
  // the user keeps their place, and no layout is read per line.
  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
  }, []);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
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
        // #66: role="log" is polite by default and announced every copied
        // file path. The region below says starts, ends and errors instead.
        aria-live="off"
        data-testid="log-console"
        onScroll={handleScroll}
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
      <div
        className="sv-sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="log-console-announce"
      >
        {announcement}
      </div>
    </div>
  );
});
