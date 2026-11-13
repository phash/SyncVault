import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { LogLevel, RunStatus } from '@syncvault/core';
import type { LogEntry } from '@syncvault/core';
import { runStatusIcon, runStatusLabelKey } from '../utils/run-status.js';
import { useDialogFocus } from './ui/useDialogFocus.js';
import { stepLogCodeKey } from './step-log-codes.js';
import { runLogLineText } from '../utils/run-log-line.js';
import { formatCount } from '../utils/format.js';
import { useEventRefresh } from '../hooks/useEventRefresh.js';
import type { ServiceEvent } from '../hooks/useWebSocket.js';

// Review 2026-11-12 #95: the host locale like every other date in the app
// (utils/format.ts), not a pinned de-DE. Built once — construction is the cost.
const LOG_TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
// Review 2026-11-12 #59: date AND time — two runs on one day looked the same.
const RUN_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** Review 2026-11-12 #87: the events that end a run (one each per kind of run). */
const RUN_END_EVENTS: ReadonlySet<ServiceEvent['type']> = new Set([
  'job:finished',
  'job:error',
  'job:paused',
  'workflow:finished',
]);

/** Review 2026-11-12 #59: the rows "Nur Warnungen und Fehler" keeps. */
const PROBLEM_LEVELS: readonly LogLevel[] = [LogLevel.Warn, LogLevel.Error];

interface RunMeta {
  id: string;
  startedAt?: number;
  status?: RunStatus;
  /** Rows of the current filter, when the service says. */
  total?: number;
  /** Warnings and errors of the whole run, when the service says. */
  problemCount?: number;
}

/** The fetch options for one page under the given filter. */
function pageOptions(
  offset: number,
  onlyProblems: boolean,
): { limit: number; offset: number; levels?: LogLevel[] } {
  return onlyProblems
    ? { limit: RUN_LOG_PAGE_SIZE, offset, levels: [...PROBLEM_LEVELS] }
    : { limit: RUN_LOG_PAGE_SIZE, offset };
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
  /** The filter was switched and its first page is on the way. */
  const [switching, setSwitching] = useState(false);
  /** #59: only the warnings and errors (a long run's problems sat at its end). */
  const [onlyProblems, setOnlyProblems] = useState(false);
  /** #129: the last "load more" failed — said in words, the button retries. */
  const [loadMoreError, setLoadMoreError] = useState(false);

  const fetchIdRef = useRef(0);
  /** An end event for this run arrived (also before the first page). */
  const endSeenRef = useRef(false);
  const refreshAfterEndRef = useRef<(() => Promise<boolean>) | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // #95: a real modal — Tab stays inside, Escape closes (once), and the focus
  // goes back to the button that opened it.
  useDialogFocus(dialogRef, { active: true, onEscape: onClose });
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  /**
   * Loads the first page under `problems`; a later load supersedes it (the
   * fetch id). With `autoSwitch`, a failed or warned run whose problems lie
   * beyond the first page opens on them instead (#59) — the user does not
   * page 30 times to find 4 error rows.
   */
  const loadFirstPage = useCallback(
    (problems: boolean, autoSwitch: boolean): void => {
      const fetchFirst = (filtered: boolean, mayAutoSwitch: boolean): void => {
        const fetchId = ++fetchIdRef.current;
        api
          .fetchRunDetails(runId, pageOptions(0, filtered))
          .then((data) => {
            if (fetchId !== fetchIdRef.current) return;
            if (
              mayAutoSwitch &&
              (data.status === RunStatus.Warning || data.status === RunStatus.Error) &&
              (data.problemCount ?? 0) > 0 &&
              (data.total ?? data.logs.length) > data.logs.length &&
              // Only when problems lie beyond this page: a run whose few
              // warnings are all here keeps the rows around them.
              data.logs.filter((l) => l.level === LogLevel.Warn || l.level === LogLevel.Error)
                .length < (data.problemCount ?? 0)
            ) {
              setOnlyProblems(true);
              fetchFirst(true, false);
              return;
            }
            setRun({
              id: data.id,
              startedAt: data.startedAt,
              status: data.status,
              total: data.total,
              problemCount: data.problemCount,
            });
            setLogs(data.logs);
            // Without a total, a full page implies there may be more rows.
            setHasMore(
              data.total !== undefined
                ? data.logs.length < data.total
                : data.logs.length === RUN_LOG_PAGE_SIZE,
            );
            setLoading(false);
            setSwitching(false);
            // The run ended while this page was in flight: it may have been
            // read before the end.
            if (data.status === RunStatus.Running && endSeenRef.current) {
              void refreshAfterEndRef.current?.();
            }
          })
          .catch(() => {
            if (fetchId === fetchIdRef.current) {
              setError(true);
              setLoading(false);
              setSwitching(false);
            }
          });
      };
      fetchFirst(problems, autoSwitch);
    },
    [api, runId],
  );

  // The modal is mounted with `key={runId}` at every call site, so switching
  // to a different run REMOUNTS it — the per-run state reset then falls out of
  // initial state for free. That lets this effect avoid the synchronous
  // setState-in-effect anti-pattern (react-hooks/set-state-in-effect), which
  // triggers a cascading re-render and a React dev-mode error.
  useEffect(() => {
    loadFirstPage(false, true);
  }, [loadFirstPage]);

  const handleToggleProblems = useCallback(
    (next: boolean): void => {
      setOnlyProblems(next);
      setLoadingMore(false);
      // The old list (and its "load more", whose offset belongs to it) goes
      // away until the new first page is in.
      setSwitching(true);
      setLogs([]);
      setHasMore(false);
      setError(false);
      setLoadMoreError(false);
      loadFirstPage(next, false);
    },
    [loadFirstPage],
  );

  const handleLoadMore = useCallback(() => {
    const fetchId = fetchIdRef.current;
    setLoadingMore(true);
    setLoadMoreError(false);
    const offset = logs.length;
    api
      .fetchRunDetails(runId, pageOptions(offset, onlyProblems))
      .then((data) => {
        if (fetchId !== fetchIdRef.current) return;
        setLogs((prev) => [...prev, ...data.logs]);
        const total = data.total ?? run?.total;
        setHasMore(
          total !== undefined
            ? offset + data.logs.length < total
            : data.logs.length === RUN_LOG_PAGE_SIZE,
        );
        setLoadingMore(false);
      })
      .catch(() => {
        if (fetchId !== fetchIdRef.current) return;
        setLoadingMore(false);
        setLoadMoreError(true);
      });
  }, [api, runId, logs.length, onlyProblems, run?.total]);

  /**
   * Review 2026-11-12 #87: a log opened on a running run was a snapshot — it
   * kept "Läuft" and "50 von 50" after the run ended with errors. When this
   * run ends, the first page (and the run's status, total and problem count)
   * is fetched again. Rows the user already loaded with "load more" stay;
   * only the figures are updated then. Its own fetch id: it must not drop an
   * in-flight "load more", and a filter switch meanwhile drops it.
   */
  const refreshFetchIdRef = useRef(0);
  const refreshAfterEnd = async (): Promise<boolean> => {
    const filterFetchId = fetchIdRef.current;
    const refreshId = ++refreshFetchIdRef.current;
    const keepRows = logs.length > RUN_LOG_PAGE_SIZE || loadingMore;
    try {
      const data = await api.fetchRunDetails(runId, pageOptions(0, onlyProblems));
      if (refreshId !== refreshFetchIdRef.current || filterFetchId !== fetchIdRef.current) {
        return true;
      }
      setRun({
        id: data.id,
        startedAt: data.startedAt,
        status: data.status,
        total: data.total,
        problemCount: data.problemCount,
      });
      if (keepRows) {
        setHasMore(data.total !== undefined ? logs.length < data.total : true);
      } else {
        setLogs(data.logs);
        setHasMore(
          data.total !== undefined
            ? data.logs.length < data.total
            : data.logs.length === RUN_LOG_PAGE_SIZE,
        );
      }
      setError(false);
      return true;
    } catch {
      return false;
    }
  };
  useEffect(() => {
    refreshAfterEndRef.current = refreshAfterEnd;
  });
  useEventRefresh(refreshAfterEnd, (event) => {
    const ended =
      RUN_END_EVENTS.has(event.type) &&
      'payload' in event &&
      'runId' in event.payload &&
      event.payload.runId === runId;
    // Remembered also before the first page is in: a page read before the
    // end would otherwise keep "Läuft" for good (see loadFirstPage).
    if (ended) endSeenRef.current = true;
    return ended && run?.status === RunStatus.Running;
  });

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
        // #58: a Sicherung's step / end line in the user's language; the
        // English diagnostic line stays reachable as the tooltip.
        const localized = runLogLineText(entry, t);
        return (
          <li
            key={entry.id}
            className={`sv-run-log__entry${entry.level === LogLevel.Warn ? ' sv-run-log__entry--warn' : ''}${entry.level === LogLevel.Error ? ' sv-run-log__entry--error' : ''}`}
          >
            <span className="sv-run-log__time">
              {LOG_TIME_FORMAT.format(new Date(entry.timestamp))}
            </span>
            <span className="sv-run-log__message">
              {/* #129: a problem row says what it is — glyph and word, never
                  colour alone; the word is for screen readers. */}
              {entry.level === LogLevel.Warn && (
                <>
                  <span className="sv-run-log__level" aria-hidden="true">
                    {'\u26A0 '}
                  </span>
                  <span className="sv-sr-only">{t('jobs.warning')}: </span>
                </>
              )}
              {entry.level === LogLevel.Error && (
                <>
                  <span className="sv-run-log__level" aria-hidden="true">
                    {'\u2717 '}
                  </span>
                  <span className="sv-sr-only">{t('jobs.error')}: </span>
                </>
              )}
              {localized === null ? entry.message : <span title={entry.message}>{localized}</span>}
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
            {(runDate || run?.status) && (
              <p className="sv-modal__subtitle">
                {runDate}
                {/* #59: how the run ended — glyph + word, never colour alone. */}
                {run?.status && (
                  <span className="sv-run-log__status">
                    {runDate && ' \u00B7 '}
                    <span aria-hidden="true">{runStatusIcon(run.status)} </span>
                    {t(runStatusLabelKey(run.status))}
                  </span>
                )}
              </p>
            )}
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
          {(loading || switching) && <p className="sv-run-log__empty">{t('runLog.loading')}</p>}
          {error && <p className="sv-run-log__empty">{t('runLog.error')}</p>}
          {/* Shown on a failed switch too: the user must be able to switch back. */}
          {!loading && run && (run.problemCount ?? 0) > 0 && (
            <label className="sv-run-log__filter">
              <input
                type="checkbox"
                checked={onlyProblems}
                onChange={(e) => handleToggleProblems(e.target.checked)}
              />{' '}
              {t('runLog.onlyProblems', { count: run.problemCount ?? 0 })}
            </label>
          )}
          {!loading &&
            !switching &&
            !error &&
            run &&
            run.total !== undefined &&
            logs.length > 0 && (
              <p className="sv-run-log__count" data-testid="run-log-count">
                {t('runLog.showing', {
                  shown: formatCount(logs.length),
                  total: formatCount(run.total),
                })}
              </p>
            )}
          {!loading && !switching && !error && run && logs.length === 0 && (
            <p className="sv-run-log__empty">{t('runLog.noLogs')}</p>
          )}
          {!loading && !switching && !error && run && logs.length > 0 && (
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
              {loadMoreError && (
                <p role="alert" className="sv-run-log__empty">
                  {t('runLog.error')}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
