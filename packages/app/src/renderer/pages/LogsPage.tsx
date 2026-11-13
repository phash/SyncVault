// ---------------------------------------------------------------------------
// SyncVault — Logs Page (Redesigned)
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run, Workflow } from '@syncvault/core';
import { RunStatus, averageBytesPerSecond } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useNavigation } from '../context/NavigationContext.js';
import { useServiceUnavailableMessage } from '../hooks/useServiceUnavailableMessage.js';
import { useRunListRefresh } from '../hooks/useEventRefresh.js';
import { useNewestLoad } from '../hooks/useNewestLoad.js';
import { useRetryLoadOnConnect } from '../hooks/useRetryLoadOnConnect.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { RunLogModal } from '../components/RunLogModal.js';
// UI-03: shared singleton formatters.
import { formatBytes, formatDate, formatRunDuration } from '../utils/format.js';
import { scrollBehavior } from '../utils/reduced-motion.js';
import { buildRunsCsv, csvSeparatorFor } from './runs-csv.js';
import { localDayEnd, localDayStart } from '../utils/local-day.js';
import { stepLogCodeKey } from '../components/step-log-codes.js';
import {
  runStatusI18nKey as statusI18nKey,
  runStatusIcon as statusIcon,
} from '../utils/run-status.js';

const PAGE_SIZE = 20;
// Backend GET /api/runs only supports limit/offset (clamped to
// MAX_PAGE_LIMIT = 200). Date/status/job filters are therefore applied
// client-side over this window — see FETCH_LIMIT + the "latest N" notice.
const FETCH_LIMIT = 200;

/**
 * Review 2026-11-12 #62: the status filter value for "warnings and errors" —
 * the Dashboard's "Probleme heute" card opens the Verlauf with it.
 */
const PROBLEMS_FILTER = 'problems';

/** A status filter from navigation params: a RunStatus, 'problems' or none. */
function statusFromParam(value: string | undefined): string {
  if (value === undefined) return '';
  if (value === PROBLEMS_FILTER) return value;
  return (Object.values(RunStatus) as string[]).includes(value) ? value : '';
}

/** A `YYYY-MM-DD` day from navigation params, else none. */
function dayFromParam(value: string | undefined): string {
  return value !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

interface RunFilters {
  jobId: string;
  status: string;
  from: string;
  to: string;
}

/**
 * Client-side filtering — the backend only supports limit/offset (see
 * FETCH_LIMIT); the "latest N" notice makes the bound explicit.
 */
function filterRuns(runs: Run[], f: RunFilters): Run[] {
  let filtered = runs;
  if (f.jobId) filtered = filtered.filter((r) => r.jobId === f.jobId);
  if (f.status === PROBLEMS_FILTER) {
    filtered = filtered.filter(
      (r) => r.status === RunStatus.Error || r.status === RunStatus.Warning,
    );
  } else if (f.status) {
    filtered = filtered.filter((r) => String(r.status) === f.status);
  }
  // #86: the user's local day, not a UTC one (see utils/local-day.ts).
  const fromTs = f.from ? localDayStart(f.from) : Number.NaN;
  if (!Number.isNaN(fromTs)) filtered = filtered.filter((r) => r.startedAt >= fromTs);
  const toTs = f.to ? localDayEnd(f.to) : Number.NaN;
  if (!Number.isNaN(toTs)) filtered = filtered.filter((r) => r.startedAt < toTs);
  return filtered;
}

function statusColorClass(status: RunStatus): string {
  switch (status) {
    case RunStatus.Running:
      return 'sv-status--running';
    case RunStatus.Success:
      return 'sv-status--success';
    case RunStatus.Warning:
      return 'sv-status--warning';
    case RunStatus.Error:
      return 'sv-status--error';
    case RunStatus.Skipped:
      return 'sv-status--skipped';
    case RunStatus.Paused:
      return 'sv-status--paused';
    default:
      return '';
  }
}

/** How long a run took; a run that has not ended shows a dash (#166). */
function renderDuration(run: Run): string {
  if (run.finishedAt === null || run.finishedAt === undefined) return '\u2014';
  return formatRunDuration(run.finishedAt - run.startedAt);
}

/** Average speed of a finished run; a running run and old rows show a dash. */
function renderAvgSpeed(run: Run): string {
  if (run.finishedAt === null || run.finishedAt === undefined) return '\u2014';
  // A run that moved no bytes measured no speed: "0 B/s" would read as a
  // crawl. A dash, like a run without bytes.
  if (run.throughputBytes === 0) return '\u2014';
  const avg = averageBytesPerSecond(run.throughputBytes ?? null, run.startedAt, run.finishedAt);
  return avg === null ? '\u2014' : `${formatBytes(avg)}/s`;
}

export function LogsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation();
  // Review 2026-11-12 #99: the words for "not reachable" depend on the mode.
  const unavailableMessage = useServiceUnavailableMessage();
  const api = useServiceApi();
  // Review 2026-11-12 #62/#166: the Dashboard opens the Verlauf on a filter or
  // on one run. Read once, when the page opens.
  const { params } = useNavigation();

  /** Review 2026-11-12 #131: the fetched rows; `runs` is them filtered. */
  const [allRuns, setAllRuns] = useState<Run[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // FUNC-S-56: true when the unfiltered fetch hit the FETCH_LIMIT cap, so the
  // client-side filters could be excluding older runs that fell off the
  // window. We surface a notice rather than silently lying about completeness.
  const [truncated, setTruncated] = useState(false);

  const [filterJobId, setFilterJobId] = useState<string>('');
  const [filterStatus, setFilterStatus] = useState<string>(() => statusFromParam(params['status']));
  const [filterFrom, setFilterFrom] = useState<string>(() => dayFromParam(params['from']));
  const [filterTo, setFilterTo] = useState<string>('');

  const [page, setPage] = useState(0);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  /** Review 2026-11-12 #166: the run the Dashboard opened the Verlauf on. */
  const deepLinkRunRef = useRef<string | null>(params['runId'] ?? null);
  /** The run whose details were just selected, to scroll them into view. */
  const scrollToDetailRef = useRef(false);
  const detailRef = useRef<HTMLDivElement>(null);
  /** #145: the user opened the details — the focus follows them there. */
  const focusDetailRef = useRef(false);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const [logModalRunId, setLogModalRunId] = useState<string | null>(null);
  const [logModalJobName, setLogModalJobName] = useState('');

  /** True once a load succeeded — later loads never show the full-page spinner. */
  const loadedRef = useRef(false);

  // #131: the rows are filtered here, so a filter change refetches nothing.
  const runs = useMemo(
    () =>
      filterRuns(allRuns, {
        jobId: filterJobId,
        status: filterStatus,
        from: filterFrom,
        to: filterTo,
      }),
    [allRuns, filterJobId, filterStatus, filterFrom, filterTo],
  );
  /** The filters as of the last render, for a background load's page clamp. */
  const filtersRef = useRef<RunFilters>({ jobId: '', status: '', from: '', to: '' });
  useEffect(() => {
    filtersRef.current = {
      jobId: filterJobId,
      status: filterStatus,
      from: filterFrom,
      to: filterTo,
    };
  });

  /**
   * FUNC-S-50: only the newest load may land (`isCurrent`, useNewestLoad).
   * The event refresh and Apply both trigger loadData(), so without it a slow
   * earlier fetch could clobber newer results. A filter change loads nothing
   * (#131): the rows are filtered on the client.
   *
   * @param background  true for an event-driven refresh: keeps the current
   *   page (clamped) instead of jumping back to page 0 (APP-14).
   */
  const loadData = useNewestLoad(
    useCallback(
      /** Resolves false when the load failed (the event refresh retries it). */
      async (isCurrent: () => boolean, background = false): Promise<boolean> => {
        // APP-14: the full-page spinner only before the first successful load —
        // replacing the page on every job event unmounted the table and the
        // filter controls, dropping focus mid-interaction.
        if (!loadedRef.current) setLoading(true);
        try {
          const [fetchedJobs, fetchedRuns, fetchedWorkflows] = await Promise.all([
            api.fetchJobs(),
            api.fetchRuns({ limit: FETCH_LIMIT }),
            api.fetchWorkflows(),
          ]);

          // Bail if a newer load superseded this one while we were awaiting.
          if (!isCurrent()) return true;

          setJobs(fetchedJobs);
          setWorkflows(fetchedWorkflows);
          setTruncated(fetchedRuns.length >= FETCH_LIMIT);

          setAllRuns(fetchedRuns);
          if (background) {
            const filtered = filterRuns(fetchedRuns, filtersRef.current);
            const lastPage = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
            setPage((p) => Math.min(p, lastPage));
          } else {
            setPage(0);
          }
          setError(null);
          loadedRef.current = true;
          return true;
        } catch {
          if (!isCurrent()) return true;
          // A failed background refresh keeps the last good data visible.
          if (!loadedRef.current || !background) setError(t('common.serviceUnavailable'));
          return false;
        } finally {
          if (isCurrent()) setLoading(false);
        }
      },
      [api, t],
    ),
  );

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // A first load that failed because the service was not up yet is repeated
  // as soon as the service is connected — no click on "Retry" needed.
  useRetryLoadOnConnect(loadedRef, () => void loadData());

  // Refresh when a run starts or ends (APP-12: subscribed, so batched events
  // all count). #58: one reload for the events of one moment, retried when it
  // fails.
  const refreshInBackground = useCallback(() => loadData(true), [loadData]);
  useRunListRefresh(refreshInBackground);

  const totalPages = Math.max(1, Math.ceil(runs.length / PAGE_SIZE));
  const paginatedRuns = useMemo(
    () => runs.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
    [runs, page],
  );

  // #166: the run the Dashboard named is selected, on its page, once the
  // rows are in. A run outside the loaded window is ignored.
  useEffect(() => {
    const target = deepLinkRunRef.current;
    if (target === null || loading) return;
    deepLinkRunRef.current = null;
    const index = runs.findIndex((r) => r.id === target);
    if (index < 0) return;
    setPage(Math.floor(index / PAGE_SIZE));
    setSelectedRunId(target);
    scrollToDetailRef.current = true;
  }, [runs, loading]);

  // #166: the details render below the table and its pagination; a selection
  // brings them into view (a jump under reduced motion).
  useEffect(() => {
    if (!scrollToDetailRef.current || selectedRunId === null) return;
    scrollToDetailRef.current = false;
    detailRef.current?.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() });
    // #145: a click or Enter on the run name lands on its details; a deep
    // link or a background reload never moves the focus.
    if (focusDetailRef.current) {
      focusDetailRef.current = false;
      detailHeadingRef.current?.focus({ preventScroll: true });
    }
  }, [selectedRunId]);

  const selectRun = useCallback((id: string | null): void => {
    scrollToDetailRef.current = id !== null;
    focusDetailRef.current = id !== null;
    setSelectedRunId(id);
  }, []);

  // APP-15: id → name for jobs AND workflows (Sicherungen); runs of a
  // workflow used to show their raw id / "Unbekannt".
  const nameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const wf of workflows) map.set(wf.id, wf.name);
    for (const job of jobs) map.set(job.id, job.name);
    return map;
  }, [jobs, workflows]);

  const selectedRun = useMemo(
    () => (selectedRunId ? (runs.find((r) => r.id === selectedRunId) ?? null) : null),
    [runs, selectedRunId],
  );

  const selectedReasonKey = stepLogCodeKey(selectedRun?.errorCode);

  const handleExportCsv = useCallback(() => {
    // Review 2026-11-12 #120: readable in Excel (see runs-csv.ts).
    const csv = buildRunsCsv(runs, nameMap, t, csvSeparatorFor(i18n.language));
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `syncvault-runs-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }, [runs, nameMap, t, i18n.language]);

  const hasFilter = Boolean(filterJobId || filterStatus || filterFrom || filterTo);

  const handleResetFilters = useCallback(() => {
    setFilterJobId('');
    setFilterStatus('');
    setFilterFrom('');
    setFilterTo('');
    setPage(0);
  }, []);

  if (loading) {
    return (
      <section className="sv-page sv-page--logs" aria-busy="true" data-testid="page-logs">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('logs.loading')}
          </p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="sv-page sv-page--logs" data-testid="page-logs">
        <ErrorState
          message={unavailableMessage(error)}
          onRetry={() => void loadData()}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  return (
    <section className="sv-page sv-page--logs" data-testid="page-logs">
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title">{t('logs.title')}</h2>
          <p className="sv-page__subtitle">{t('logs.subtitle', { count: runs.length })}</p>
        </div>
        <button
          type="button"
          className="sv-btn sv-btn--secondary"
          onClick={handleExportCsv}
          disabled={runs.length === 0}
        >
          {t('logs.exportCsv')}
        </button>
      </div>

      {/* ── Filter bar ────────────────────────────────────────── */}
      <div className="sv-filter-bar" role="search" aria-label={t('logs.runHistory')}>
        <div className="sv-form-group">
          <label htmlFor="filter-job" className="sv-label">
            {t('logs.filterByJob')}
          </label>
          <select
            id="filter-job"
            className="sv-select"
            value={filterJobId}
            onChange={(e) => {
              setFilterJobId(e.target.value);
              setPage(0);
            }}
          >
            <option value="">{t('logs.allJobs')}</option>
            {jobs.map((j) => (
              <option key={j.id} value={j.id}>
                {j.name}
              </option>
            ))}
            {workflows.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </div>

        <div className="sv-form-group">
          <label htmlFor="filter-status" className="sv-label">
            {t('logs.filterByStatus')}
          </label>
          <select
            id="filter-status"
            className="sv-select"
            value={filterStatus}
            onChange={(e) => {
              setFilterStatus(e.target.value);
              setPage(0);
            }}
          >
            <option value="">{t('logs.allStatuses')}</option>
            <option value={PROBLEMS_FILTER}>{t('logs.problemsFilter')}</option>
            {Object.values(RunStatus).map((s) => (
              <option key={s} value={s}>
                {t(`jobs.${statusI18nKey(s)}`)}
              </option>
            ))}
          </select>
        </div>

        <div className="sv-form-group">
          <label htmlFor="filter-from" className="sv-label">
            {t('logs.from')}
          </label>
          <input
            id="filter-from"
            type="date"
            className="sv-input"
            value={filterFrom}
            onChange={(e) => {
              setFilterFrom(e.target.value);
              setPage(0);
            }}
          />
        </div>

        <div className="sv-form-group">
          <label htmlFor="filter-to" className="sv-label">
            {t('logs.to')}
          </label>
          <input
            id="filter-to"
            type="date"
            className="sv-input"
            value={filterTo}
            onChange={(e) => {
              setFilterTo(e.target.value);
              setPage(0);
            }}
          />
        </div>

        <div className="sv-filter-bar__actions">
          {/* Review 2026-11-12 #134: the filters apply at once; this button
              reloads and keeps the page the user is on. */}
          <button
            type="button"
            className="sv-btn sv-btn--secondary"
            onClick={() => void loadData(true)}
          >
            {t('logs.refresh')}
          </button>
          <button type="button" className="sv-btn sv-btn--secondary" onClick={handleResetFilters}>
            {t('logs.reset')}
          </button>
        </div>
      </div>

      {/* FUNC-S-56: explicit notice when the list is a bounded window (the
          backend GET /api/runs has no server-side date/status filter — see
          FETCH_LIMIT). #86: also without a filter — the list used to end at
          page 10 of 10 with no word that older runs exist. */}
      {truncated && (
        <div
          className="sv-status-message sv-status-message--warning"
          role="status"
          data-testid="logs-latest-notice"
          style={{ marginBottom: 'var(--sv-space-3)' }}
        >
          <span aria-hidden="true">⚠</span>{' '}
          {hasFilter
            ? t('logs.latestNotice', { count: FETCH_LIMIT })
            : t('logs.latestNoticeAll', { count: FETCH_LIMIT })}
        </div>
      )}

      {/* ── Run History Table ─────────────────────────────────── */}
      {runs.length === 0 && hasFilter ? (
        // Review 2026-11-12 #163: the history is there; the filter left
        // nothing. "Keine Aufzeichnungen" read as a lost history.
        <EmptyState
          icon={'\uD83D\uDD0D'}
          title={t('emptyStates.noLogsFilteredTitle')}
          description={t('emptyStates.noLogsFilteredDescription')}
          actionLabel={t('emptyStates.noLogsFilteredAction')}
          onAction={handleResetFilters}
        />
      ) : runs.length === 0 ? (
        <EmptyState
          icon={'\uD83D\uDCDC'}
          title={t('emptyStates.noLogsTitle')}
          description={t('emptyStates.noLogsDescription')}
        />
      ) : (
        <div className="sv-section-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div className="sv-table-wrapper">
            <table className="sv-table sv-table--runs" aria-label={t('logs.runHistory')}>
              <thead>
                <tr>
                  <th className="sv-table__th">{t('logs.job')}</th>
                  <th className="sv-table__th">{t('logs.status')}</th>
                  <th className="sv-table__th">{t('logs.startedAt')}</th>
                  <th className="sv-table__th">{t('logs.finishedAt')}</th>
                  <th className="sv-table__th">{t('logs.duration')}</th>
                  <th className="sv-table__th">{t('logs.filesCopied')}</th>
                  <th className="sv-table__th">{t('logs.bytesTotal')}</th>
                  <th className="sv-table__th">{t('logs.colAvgSpeed')}</th>
                  <th className="sv-table__th" style={{ width: 48 }}>
                    {/* #145: a named column, not a blank header. */}
                    <span className="sv-sr-only">{t('runLog.title')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {paginatedRuns.map((run) => {
                  const runName = nameMap.get(run.jobId) ?? run.jobId;
                  const isSelected = run.id === selectedRunId;
                  return (
                    <tr
                      key={run.id}
                      className={`sv-table__row sv-table__row--clickable${isSelected ? ' sv-table__row--selected' : ''}`}
                      // A mouse click anywhere on the row still opens it; the
                      // keyboard and screen readers use the run-name button.
                      onClick={() => selectRun(isSelected ? null : run.id)}
                    >
                      <td className="sv-table__td">
                        {/* Review 2026-11-12 #145: a static table has no
                            selectable rows — aria-selected/expanded on a <tr>
                            were never announced. */}
                        <button
                          type="button"
                          className="sv-table__open-btn"
                          aria-expanded={isSelected}
                          aria-controls="sv-run-detail"
                          onClick={(e) => {
                            e.stopPropagation();
                            selectRun(isSelected ? null : run.id);
                          }}
                        >
                          {runName}
                        </button>
                      </td>
                      <td className="sv-table__td">
                        <span className={`sv-status ${statusColorClass(run.status)}`}>
                          <span className="sv-status__icon" aria-hidden="true">
                            {statusIcon(run.status)}
                          </span>
                          <span className="sv-status__text">
                            {t(`jobs.${statusI18nKey(run.status)}`)}
                          </span>
                        </span>
                      </td>
                      <td className="sv-table__td">
                        <time dateTime={new Date(run.startedAt).toISOString()}>
                          {formatDate(run.startedAt)}
                        </time>
                      </td>
                      <td className="sv-table__td">
                        <time
                          dateTime={
                            run.finishedAt ? new Date(run.finishedAt).toISOString() : undefined
                          }
                        >
                          {formatDate(run.finishedAt)}
                        </time>
                      </td>
                      <td className="sv-table__td" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {renderDuration(run)}
                      </td>
                      <td className="sv-table__td" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {run.filesCopied} / {run.filesScanned}
                      </td>
                      <td className="sv-table__td" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {formatBytes(run.bytesTotal)}
                      </td>
                      <td
                        className="sv-table__td"
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                        data-testid={`run-avg-${run.id}`}
                      >
                        {renderAvgSpeed(run)}
                      </td>
                      <td className="sv-table__td">
                        <button
                          type="button"
                          className="sv-log-icon-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setLogModalRunId(run.id);
                            setLogModalJobName(runName);
                          }}
                          // Review 2026-11-12 #86: whose log, from when.
                          aria-label={t('runLog.openFor', {
                            name: `${runName}, ${formatDate(run.startedAt)}`,
                          })}
                          title={t('runLog.openFor', {
                            name: `${runName}, ${formatDate(run.startedAt)}`,
                          })}
                        >
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 16 16"
                            fill="none"
                            aria-hidden="true"
                          >
                            <path
                              d="M3 2h7l3 3v9a1 1 0 01-1 1H3a1 1 0 01-1-1V3a1 1 0 011-1z"
                              stroke="currentColor"
                              strokeWidth="1.2"
                            />
                            <path
                              d="M5 7h6M5 9.5h6M5 12h4"
                              stroke="currentColor"
                              strokeWidth="1"
                              strokeLinecap="round"
                            />
                          </svg>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          <nav
            className="sv-pagination"
            aria-label={t('logs.page', { current: page + 1, total: totalPages })}
            style={{ borderTop: '1px solid var(--sv-border-subtle)' }}
          >
            <button
              type="button"
              className="sv-btn sv-btn--secondary sv-btn--sm"
              disabled={page === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              aria-label={t('logs.previous')}
            >
              {t('logs.previous')}
            </button>
            <span className="sv-pagination__info" aria-current="page">
              {t('logs.page', { current: page + 1, total: totalPages })}
            </span>
            <button
              type="button"
              className="sv-btn sv-btn--secondary sv-btn--sm"
              disabled={page >= totalPages - 1}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              aria-label={t('logs.next')}
            >
              {t('logs.next')}
            </button>
          </nav>
        </div>
      )}

      {/* ── Run Detail Panel ────────────────────────────────────── */}
      {selectedRun && (
        // Review 2026-11-12 #134/#145: a region named after the run (job and
        // start time, not its id) that holds the run's details — not log
        // entries. The heading takes the focus when the user opens it.
        <div
          ref={detailRef}
          id="sv-run-detail"
          role="region"
          className="sv-run-detail"
          aria-labelledby="sv-run-detail-title sv-run-detail-name"
        >
          <h3
            ref={detailHeadingRef}
            id="sv-run-detail-title"
            className="sv-run-detail__title"
            tabIndex={-1}
          >
            {t('logs.runDetails')}
          </h3>
          <span id="sv-run-detail-name" className="sv-sr-only">
            {`${nameMap.get(selectedRun.jobId) ?? selectedRun.jobId}, ${formatDate(selectedRun.startedAt)}`}
          </span>
          {/* Review 2026-11-12 #166: what the user asks first (result, time
              taken, files) leads; the run id is for support and goes last. */}
          <dl className="sv-detail-list">
            <div className="sv-detail-list__item">
              <dt>{t('logs.status')}</dt>
              <dd>
                <span className={`sv-status ${statusColorClass(selectedRun.status)}`}>
                  <span className="sv-status__icon" aria-hidden="true">
                    {statusIcon(selectedRun.status)}
                  </span>
                  <span className="sv-status__text">
                    {t(`jobs.${statusI18nKey(selectedRun.status)}`)}
                  </span>
                </span>
              </dd>
            </div>
            <div className="sv-detail-list__item">
              <dt>{t('logs.duration')}</dt>
              <dd>{renderDuration(selectedRun)}</dd>
            </div>
            <div className="sv-detail-list__item">
              <dt>{t('logs.filesScanned')}</dt>
              <dd>{selectedRun.filesScanned}</dd>
            </div>
            <div className="sv-detail-list__item">
              <dt>{t('logs.filesCopied')}</dt>
              <dd>{selectedRun.filesCopied}</dd>
            </div>
            <div className="sv-detail-list__item">
              <dt>{t('logs.filesDeleted')}</dt>
              <dd>{selectedRun.filesDeleted}</dd>
            </div>
            <div className="sv-detail-list__item">
              <dt>{t('logs.filesSkipped')}</dt>
              <dd>{selectedRun.filesSkipped}</dd>
            </div>
            <div className="sv-detail-list__item">
              <dt>{t('logs.bytesTotal')}</dt>
              <dd>{formatBytes(selectedRun.bytesTotal)}</dd>
            </div>
            {selectedRun.errorMessage && (
              // #166: "Fehler" with error styling only for a failed run; a
              // cancel, a skipped trigger or a warning carries a note.
              <div
                className={
                  selectedRun.status === RunStatus.Error
                    ? 'sv-detail-list__item sv-detail-list__item--error'
                    : 'sv-detail-list__item'
                }
              >
                <dt>
                  {selectedRun.status === RunStatus.Error
                    ? t('logs.errorMessage')
                    : t('logs.reason')}
                </dt>
                <dd>
                  {/* #53: the reason in the user's language when its code is
                      known; the stored diagnostic text stays below it. */}
                  {selectedReasonKey !== null && (
                    <span className="sv-run-detail__reason">{t(selectedReasonKey)}</span>
                  )}
                  <span
                    className={selectedReasonKey !== null ? 'sv-run-detail__diagnostic' : undefined}
                  >
                    {selectedRun.errorMessage}
                  </span>
                </dd>
              </div>
            )}
            <div className="sv-detail-list__item">
              <dt>{t('logs.runId')}</dt>
              <dd style={{ fontFamily: 'var(--sv-font-mono)', fontSize: 'var(--sv-font-size-sm)' }}>
                {selectedRun.id}
              </dd>
            </div>
          </dl>
          {/* #53: the panel claimed "no log entries" for every run; the log
              exists and opens here. */}
          <button
            type="button"
            className="sv-btn sv-btn--secondary sv-btn--sm"
            style={{ marginTop: 'var(--sv-space-4)' }}
            onClick={() => {
              setLogModalRunId(selectedRun.id);
              setLogModalJobName(nameMap.get(selectedRun.jobId) ?? selectedRun.jobId);
            }}
          >
            {t('logs.openRunLog')}
          </button>
        </div>
      )}

      {logModalRunId && (
        <RunLogModal
          key={logModalRunId}
          runId={logModalRunId}
          jobName={logModalJobName}
          onClose={() => setLogModalRunId(null)}
        />
      )}
    </section>
  );
}
