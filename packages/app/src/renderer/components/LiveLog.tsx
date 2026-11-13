import React, { useEffect, useRef } from 'react';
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

export function LiveLog({ logs, maxHeight = 200 }: LiveLogProps): React.JSX.Element {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs.length]);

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
      role="log"
      aria-live="polite"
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
}
