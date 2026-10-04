import React from 'react';
import { useTranslation } from 'react-i18next';
import type { RunSummaryEvent } from '@syncvault/core';

interface RunSummaryProps {
  summary: RunSummaryEvent;
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m ${rem}s` : `${rem}s`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function RunSummary({ summary }: RunSummaryProps): React.JSX.Element {
  const { t } = useTranslation();

  return (
    <div className="sv-run-summary" aria-label={t('liveLog.summary')}>
      <h4 className="sv-run-summary__title">{t('liveLog.summary')}</h4>
      <dl className="sv-run-summary__grid">
        <dt>{t('liveLog.result')}</dt>
        {/* CORE-19: success + partial = skipped files → warning, not green.
            Icon + text, never colour alone. */}
        <dd
          className={
            !summary.success
              ? 'sv-run-summary--error'
              : summary.partial
                ? 'sv-run-summary--warning'
                : 'sv-run-summary--success'
          }
        >
          <span aria-hidden="true">
            {!summary.success ? '\u2717 ' : summary.partial ? '\u26A0 ' : '\u2713 '}
          </span>
          {!summary.success
            ? t('liveLog.failed')
            : summary.partial
              ? t('liveLog.partial')
              : t('liveLog.success')}
        </dd>
        <dt>{t('liveLog.duration')}</dt>
        <dd>{formatDuration(summary.durationMs)}</dd>
        <dt>{t('liveLog.filesScanned')}</dt>
        <dd>{summary.filesScanned}</dd>
        <dt>{t('liveLog.filesCopied')}</dt>
        <dd>{summary.filesCopied}</dd>
        <dt>{t('liveLog.bytesTransferred')}</dt>
        <dd>{formatBytes(summary.bytesTransferred)}</dd>
        <dt>{t('liveLog.errors')}</dt>
        <dd>{summary.errors}</dd>
        <dt>{t('liveLog.skipped')}</dt>
        <dd>{summary.skipped}</dd>
      </dl>
    </div>
  );
}
