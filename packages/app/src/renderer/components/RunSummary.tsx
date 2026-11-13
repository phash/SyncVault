import React from 'react';
import { useTranslation } from 'react-i18next';
import type { RunSummaryEvent } from '@syncvault/core';
import { formatBytes, formatRunDuration } from '../utils/format.js';

interface RunSummaryProps {
  summary: RunSummaryEvent;
  /**
   * The user stopped the run (Review 2026-11-12 #45). Its summary says
   * `success: false`, but a cancel is not a failure.
   */
  cancelled?: boolean;
}

type Outcome = 'cancelled' | 'error' | 'warning' | 'success';

const OUTCOME_ICON: Record<Outcome, string> = {
  cancelled: '\u2298 ',
  error: '\u2717 ',
  warning: '\u26A0 ',
  success: '\u2713 ',
};

const OUTCOME_KEY: Record<Outcome, string> = {
  cancelled: 'jobs.cancelled',
  error: 'liveLog.failed',
  warning: 'liveLog.partial',
  success: 'liveLog.success',
};

export function RunSummary({ summary, cancelled = false }: RunSummaryProps): React.JSX.Element {
  const { t } = useTranslation();
  // CORE-19: success + partial = skipped files → warning, not green.
  const outcome: Outcome = cancelled
    ? 'cancelled'
    : !summary.success
      ? 'error'
      : summary.partial
        ? 'warning'
        : 'success';

  return (
    <div className="sv-run-summary" aria-label={t('liveLog.summary')}>
      <h4 className="sv-run-summary__title">{t('liveLog.summary')}</h4>
      <dl className="sv-run-summary__grid">
        <dt>{t('liveLog.result')}</dt>
        {/* Icon + text, never colour alone. */}
        <dd className={`sv-run-summary--${outcome}`}>
          <span aria-hidden="true">{OUTCOME_ICON[outcome]}</span>
          {t(OUTCOME_KEY[outcome])}
        </dd>
        <dt>{t('liveLog.duration')}</dt>
        <dd>{formatRunDuration(summary.durationMs)}</dd>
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
