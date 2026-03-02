import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

export interface LogEntry {
  timestamp: number;
  message: string;
  level: 'info' | 'warn' | 'error';
}

interface LiveLogProps {
  logs: LogEntry[];
  maxHeight?: number;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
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
      {logs.map((entry, i) => (
        <div key={i} className={`sv-live-log__entry sv-live-log__entry--${entry.level}`}>
          <time className="sv-live-log__time">{formatTime(entry.timestamp)}</time>
          <span className="sv-live-log__msg">{entry.message}</span>
        </div>
      ))}
    </div>
  );
}
