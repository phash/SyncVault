import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { LogLevel } from '@syncvault/core';
import type { LogEntry } from '@syncvault/core';
import { useDialogFocus } from './ui/useDialogFocus.js';
import { stepLogCodeKey } from './step-log-codes.js';

// Review 2026-11-12 #95: the host locale like every other date in the app
// (utils/format.ts), not a pinned de-DE. Built once — construction is the cost.
const LOG_TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const RUN_DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

interface RunMeta {
  id: string;
  startedAt?: number;
}

export interface RunLogModalProps {
  runId: string;
  jobName: string;
  onClose: () => void;
}

/**
 * Perf audit (2026-05) H3: the run-detail endpoint paginates logs (the sync
 * engine writes one row per copied/deleted file). The modal loads one page and
 * offers "load more" rather than receiving an unbounded set. Kept in sync with
 * the server clamp (MAX_PAGE_LIMIT = 200).
 */
export const RUN_LOG_PAGE_SIZE = 200;

export function RunLogModal({ runId, jobName, onClose }: RunLogModalProps): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const [run, setRun] = useState<RunMeta | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState(false);

  const fetchIdRef = useRef(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // #95: a real modal — Tab stays inside, Escape closes (once), and the focus
  // goes back to the button that opened it.
  useDialogFocus(dialogRef, { active: true, onEscape: onClose });
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // The modal is mounted with `key={runId}` at every call site, so switching
  // to a different run REMOUNTS it — the per-run state reset then falls out of
  // initial state for free. That lets this effect avoid the synchronous
  // setState-in-effect anti-pattern (react-hooks/set-state-in-effect), which
  // triggers a cascading re-render and a React dev-mode error.
  useEffect(() => {
    const fetchId = ++fetchIdRef.current;
    api
      .fetchRunDetails(runId, { limit: RUN_LOG_PAGE_SIZE, offset: 0 })
      .then((data) => {
        if (fetchId !== fetchIdRef.current) return;
        setRun({ id: data.id, startedAt: data.startedAt });
        setLogs(data.logs);
        // A full page implies there may be more rows to fetch.
        setHasMore(data.logs.length === RUN_LOG_PAGE_SIZE);
        setLoading(false);
      })
      .catch(() => {
        if (fetchId === fetchIdRef.current) {
          setError(true);
          setLoading(false);
        }
      });
  }, [runId, api]);

  const handleLoadMore = useCallback(() => {
    const fetchId = fetchIdRef.current;
    setLoadingMore(true);
    api
      .fetchRunDetails(runId, { limit: RUN_LOG_PAGE_SIZE, offset: logs.length })
      .then((data) => {
        if (fetchId !== fetchIdRef.current) return;
        setLogs((prev) => [...prev, ...data.logs]);
        setHasMore(data.logs.length === RUN_LOG_PAGE_SIZE);
        setLoadingMore(false);
      })
      .catch(() => {
        if (fetchId === fetchIdRef.current) setLoadingMore(false);
      });
  }, [api, runId, logs.length]);

  const handleBackdropClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target === e.currentTarget) onClose();
    },
    [onClose],
  );

  // Review 2026-11-12 #127: the rows are built only when the logs or the
  // language change. Every WebSocket event re-renders the host page, and with
  // it this modal — thousands of rows after a few "load more".
  const rows = useMemo(
    () =>
      logs.map((entry) => {
        const explainKey = stepLogCodeKey(entry.code);
        return (
          <li
            key={entry.id}
            className={`sv-run-log__entry${entry.level === LogLevel.Warn ? ' sv-run-log__entry--warn' : ''}${entry.level === LogLevel.Error ? ' sv-run-log__entry--error' : ''}`}
          >
            <span className="sv-run-log__time">
              {LOG_TIME_FORMAT.format(new Date(entry.timestamp))}
            </span>
            <span className="sv-run-log__message">
              {entry.message}
              {/* #53: the sentence the live log shows, now also here. */}
              {explainKey !== null && (
                <span
                  className="sv-run-log__explain"
                  data-testid={`run-log-explain-${entry.code ?? ''}`}
                >
                  {t(explainKey)}
                </span>
              )}
            </span>
          </li>
        );
      }),
    [logs, t],
  );

  const runDate = run?.startedAt ? RUN_DATE_FORMAT.format(new Date(run.startedAt)) : '';

  return (
    <div className="sv-modal-backdrop" role="presentation" onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="sv-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('runLog.title')}
      >
        <div className="sv-modal__header">
          <div>
            <h3 className="sv-modal__title">
              {t('runLog.title')}: {jobName}
            </h3>
            {runDate && <p className="sv-modal__subtitle">{runDate}</p>}
          </div>
          <button
            ref={closeRef}
            type="button"
            className="sv-modal__close"
            onClick={onClose}
            aria-label={t('runLog.close')}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>

        <div className="sv-modal__body">
          {loading && <p className="sv-run-log__empty">{t('runLog.loading')}</p>}
          {error && <p className="sv-run-log__empty">{t('runLog.error')}</p>}
          {!loading && !error && run && logs.length === 0 && (
            <p className="sv-run-log__empty">{t('runLog.noLogs')}</p>
          )}
          {!loading && !error && run && logs.length > 0 && (
            <>
              <ul className="sv-run-log" aria-label={t('runLog.title')}>
                {rows}
              </ul>
              {hasMore && (
                <button
                  type="button"
                  className="sv-run-log__load-more"
                  onClick={handleLoadMore}
                  disabled={loadingMore}
                >
                  {loadingMore ? t('runLog.loading') : t('runLog.loadMore')}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
