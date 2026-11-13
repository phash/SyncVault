import React, { useCallback, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { stepLogCodeKey } from './step-log-codes.js';
import { formatTimeWithSeconds } from '../utils/format.js';

export interface LogEntry {
  /** Stable per line (see useWorkflowProgress); the row's React key. */
  id?: number;
  timestamp: number;
  message: string;
  level: 'info' | 'warn' | 'error';
  /** `SyncVaultError.code`, when the step reported one — see step-log-codes.ts. */
  code?: string;
}

interface LiveLogProps {
  logs: LogEntry[];
  maxHeight?: number;
}

/**
 * Review 2026-11-12 #95: memoised — a card re-rendered by a progress frame
 * hands over the same `logs` array, and then no row is rebuilt.
 */
export const LiveLog = React.memo(function LiveLog({
  logs,
  maxHeight = 200,
}: LiveLogProps): React.JSX.Element {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  // Review 2026-11-12 #82: follow new lines only while the reader is at the
  // bottom (the LogConsole pattern). Keyed on the newest line, not the
  // length: once a step holds its 200-line cap every new line evicts an old
  // one and the length no longer changes.
  const stickToBottomRef = useRef(true);
  const newest = logs[logs.length - 1];
  const newestKey = newest === undefined ? null : (newest.id ?? newest.timestamp);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
  }, []);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [newestKey, logs.length]);

  if (logs.length === 0) {
    return (
      <div className="sv-live-log sv-live-log--empty">
        <p className="sv-live-log__empty">{t('liveLog.noLogs')}</p>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="sv-live-log"
      style={{ maxHeight }}
      onScroll={handleScroll}
      role="log"
      // Review 2026-11-12 #83: not a live region — every copied file would be
      // queued for speech. WorkflowLiveStatus announces progress, throttled.
      aria-live="off"
      aria-label={t('liveLog.title')}
    >
      {logs.map((entry, i) => {
        // The diagnostic message stays exactly as the engine wrote it (it is
        // the same text that reaches the log file); the translated sentence is
        // ADDED next to it, never a replacement, so nothing is lost in a
        // language the reader does not have.
        const explanationKey = stepLogCodeKey(entry.code);
        return (
          <div
            // #24: a stable key — with the index, evicting the oldest line
            // shifted and re-rendered every row.
            key={entry.id ?? `i${i}`}
            className={`sv-live-log__entry sv-live-log__entry--${entry.level}`}
          >
            <time className="sv-live-log__time">{formatTimeWithSeconds(entry.timestamp)}</time>
            <span className="sv-live-log__msg">
              {entry.message}
              {explanationKey !== null && (
                <span
                  className="sv-live-log__explain"
                  data-testid={`live-log-explain-${entry.code ?? ''}`}
                >
                  {t(explanationKey)}
                </span>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
});
