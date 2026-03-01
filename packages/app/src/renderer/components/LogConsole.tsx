// ---------------------------------------------------------------------------
// SyncVault — LogConsole
// ---------------------------------------------------------------------------
// Terminal-style live event log for the dashboard.
// Subscribes to WebSocket events and accumulates log lines.
// ---------------------------------------------------------------------------

import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job } from '@syncvault/core';
import type { ServiceEvent } from '../hooks/useWebSocket.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LogEntry {
  timestamp: number;
  type: string;
  message: string;
  level: 'info' | 'success' | 'warning' | 'error';
}

export interface LogConsoleProps {
  lastEvent: ServiceEvent | null;
  jobs: Job[];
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

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const DEFAULT_MAX_LINES = 100;

export function LogConsole({
  lastEvent,
  jobs,
  maxLines = DEFAULT_MAX_LINES,
}: LogConsoleProps): React.JSX.Element {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastProgressRef = useRef<string>('');

  // Resolve jobId → name
  const jobName = (jobId: string): string => {
    const job = jobs.find((j) => j.id === jobId);
    return job?.name ?? t('common.unknown');
  };

  useEffect(() => {
    if (!lastEvent) return;

    let entry: LogEntry | null = null;
    const now = Date.now();

    switch (lastEvent.type) {
      case 'job:started':
        entry = {
          timestamp: now,
          type: lastEvent.type,
          message: `\u25B6 ${t('dashboard.jobStarted', { name: jobName(lastEvent.payload.jobId) })}`,
          level: 'info',
        };
        break;

      case 'job:finished': {
        const name = jobName(lastEvent.payload.jobId);
        entry = {
          timestamp: now,
          type: lastEvent.type,
          message:
            lastEvent.payload.status === 'success'
              ? `\u2713 ${t('dashboard.jobFinished', { name, duration: '', files: '' })}`
              : `\u2713 ${name} ${lastEvent.payload.status}`,
          level: lastEvent.payload.status === 'success' ? 'success' : 'warning',
        };
        break;
      }

      case 'job:error':
        entry = {
          timestamp: now,
          type: lastEvent.type,
          message: `\u2717 ${t('dashboard.jobError', { name: jobName(lastEvent.payload.jobId), message: lastEvent.payload.message })}`,
          level: 'error',
        };
        break;

      case 'job:progress': {
        // Throttle progress: only log when currentFile changes
        const progressKey = `${lastEvent.payload.runId}:${lastEvent.payload.currentFile}`;
        if (progressKey === lastProgressRef.current) return;
        lastProgressRef.current = progressKey;

        if (lastEvent.payload.currentFile) {
          entry = {
            timestamp: now,
            type: lastEvent.type,
            message: `  ${lastEvent.payload.filesCopied}/${lastEvent.payload.filesTotal} ${lastEvent.payload.currentFile}`,
            level: 'info',
          };
        }
        break;
      }
    }

    if (entry) {
      setEntries((prev) => {
        const next = [...prev, entry];
        return next.length > maxLines ? next.slice(-maxLines) : next;
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastEvent]);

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
          entries.map((entry, idx) => (
            <div
              key={idx}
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
