// ---------------------------------------------------------------------------
// SyncVault — Logs Page
// ---------------------------------------------------------------------------
// Displays: paginated run history, detail view with log entries,
// CSV export button, filters by job / status / date range.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run } from '@syncvault/core';
import { RunStatus } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PAGE_SIZE = 20;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statusIcon(status: RunStatus): string {
  switch (status) {
    case RunStatus.Running:
      return '\u25B6';
    case RunStatus.Success:
      return '\u2713';
    case RunStatus.Warning:
      return '\u26A0';
    case RunStatus.Error:
      return '\u2717';
    case RunStatus.Cancelled:
      return '\u2014';
    default:
      return '\u25CB';
  }
}

function statusI18nKey(status: RunStatus): string {
  switch (status) {
    case RunStatus.Running:
      return 'running';
    case RunStatus.Success:
      return 'success';
    case RunStatus.Warning:
      return 'warning';
    case RunStatus.Error:
      return 'error';
    case RunStatus.Cancelled:
      return 'cancelled';
    default:
      return 'idle';
  }
}

function formatDate(ts: number | null): string {
  if (!ts) return '\u2014';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ts));
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function LogsPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();

  // -- State ----------------------------------------------------------------

  const [runs, setRuns] = useState<Run[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [filterJobId, setFilterJobId] = useState<string>('');
  const [filterStatus, setFilterStatus] = useState<string>('');
  const [filterFrom, setFilterFrom] = useState<string>('');
  const [filterTo, setFilterTo] = useState<string>('');

  // Pagination
  const [page, setPage] = useState(0);

  // Detail view
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  // -- Data fetching --------------------------------------------------------

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [fetchedJobs, fetchedRuns] = await Promise.all([
        api.fetchJobs(),
        api.fetchRuns({
          jobId: filterJobId || undefined,
          status: filterStatus || undefined,
          from: filterFrom ? new Date(filterFrom).getTime() : undefined,
          to: filterTo ? new Date(filterTo).getTime() : undefined,
          limit: 200, // fetch a larger set; we paginate client-side
        }),
      ]);
      setJobs(fetchedJobs);
      setRuns(fetchedRuns);
      setPage(0);
    } catch {
      setError(t('common.serviceUnavailable'));
    } finally {
      setLoading(false);
    }
  }, [api, t, filterJobId, filterStatus, filterFrom, filterTo]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // -- Derived: pagination --------------------------------------------------

  const totalPages = Math.max(1, Math.ceil(runs.length / PAGE_SIZE));
  const paginatedRuns = useMemo(
    () => runs.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
    [runs, page],
  );

  // -- Derived: job lookup --------------------------------------------------

  const jobMap = useMemo(() => {
    const map = new Map<string, Job>();
    for (const job of jobs) {
      map.set(job.id, job);
    }
    return map;
  }, [jobs]);

  // -- Detail run -----------------------------------------------------------

  const selectedRun = useMemo(
    () => (selectedRunId ? runs.find((r) => r.id === selectedRunId) ?? null : null),
    [runs, selectedRunId],
  );

  // -- CSV export -----------------------------------------------------------

  const handleExportCsv = useCallback(() => {
    const headers = [
      'Run ID',
      'Job',
      'Status',
      'Started',
      'Finished',
      'Scanned',
      'Copied',
      'Deleted',
      'Skipped',
      'Bytes',
      'Error',
    ];
    const rows = runs.map((r) => [
      r.id,
      jobMap.get(r.jobId)?.name ?? r.jobId,
      r.status,
      formatDate(r.startedAt),
      formatDate(r.finishedAt),
      String(r.filesScanned),
      String(r.filesCopied),
      String(r.filesDeleted),
      String(r.filesSkipped),
      String(r.bytesTotal),
      r.errorMessage ?? '',
    ]);

    const csv = [headers, ...rows].map((row) => row.map((c) => `"${c.replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `syncvault-runs-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }, [runs, jobMap]);

  // -- Filter handlers ------------------------------------------------------

  const handleApplyFilters = useCallback(() => {
    void loadData();
  }, [loadData]);

  const handleResetFilters = useCallback(() => {
    setFilterJobId('');
    setFilterStatus('');
    setFilterFrom('');
    setFilterTo('');
  }, []);

  // -- Render: loading / error ----------------------------------------------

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
          message={error}
          onRetry={() => void loadData()}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  // -- Render: main content -------------------------------------------------

  return (
    <section className="sv-page sv-page--logs" data-testid="page-logs">
      <h2 className="sv-page__title">{t('logs.title')}</h2>

      {/* ── Filters ──────────────────────────────────────────────────── */}
      <div className="sv-filter-bar" role="search" aria-label={t('logs.runHistory')}>
        <div className="sv-form-group">
          <label htmlFor="filter-job" className="sv-label">
            {t('logs.filterByJob')}
          </label>
          {/* TODO: replace with <Select> from design system */}
          <select
            id="filter-job"
            className="sv-select"
            value={filterJobId}
            onChange={(e) => setFilterJobId(e.target.value)}
          >
            <option value="">{t('logs.allJobs')}</option>
            {jobs.map((j) => (
              <option key={j.id} value={j.id}>
                {j.name}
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
            onChange={(e) => setFilterStatus(e.target.value)}
          >
            <option value="">{t('logs.allStatuses')}</option>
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
            onChange={(e) => setFilterFrom(e.target.value)}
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
            onChange={(e) => setFilterTo(e.target.value)}
          />
        </div>

        <div className="sv-filter-bar__actions">
          <button type="button" className="sv-btn sv-btn--primary" onClick={handleApplyFilters}>
            {t('logs.apply')}
          </button>
          <button type="button" className="sv-btn sv-btn--secondary" onClick={handleResetFilters}>
            {t('logs.reset')}
          </button>
          <button type="button" className="sv-btn sv-btn--secondary" onClick={handleExportCsv}>
            {t('logs.exportCsv')}
          </button>
        </div>
      </div>

      {/* ── Run History Table ────────────────────────────────────────── */}
      {runs.length === 0 ? (
        <EmptyState
          icon={'\uD83D\uDCDC'}
          title={t('emptyStates.noLogsTitle')}
          description={t('emptyStates.noLogsDescription')}
        />
      ) : (
        <>
          <table className="sv-table sv-table--runs" aria-label={t('logs.runHistory')}>
            <thead>
              <tr>
                <th className="sv-table__th">{t('logs.job')}</th>
                <th className="sv-table__th">{t('logs.status')}</th>
                <th className="sv-table__th">{t('logs.startedAt')}</th>
                <th className="sv-table__th">{t('logs.finishedAt')}</th>
                <th className="sv-table__th">{t('logs.filesCopied')}</th>
                <th className="sv-table__th">{t('logs.bytesTotal')}</th>
              </tr>
            </thead>
            <tbody>
              {paginatedRuns.map((run) => {
                const job = jobMap.get(run.jobId);
                const isSelected = run.id === selectedRunId;
                return (
                  <tr
                    key={run.id}
                    className={`sv-table__row sv-table__row--clickable ${isSelected ? 'sv-table__row--selected' : ''}`}
                    onClick={() => setSelectedRunId(isSelected ? null : run.id)}
                    tabIndex={0}
                    role="row"
                    aria-selected={isSelected}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedRunId(isSelected ? null : run.id);
                      }
                    }}
                  >
                    <td className="sv-table__td">{job?.name ?? run.jobId}</td>
                    <td className="sv-table__td">
                      <span className="sv-status" aria-label={t(`jobs.${statusI18nKey(run.status)}`)}>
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
                      <time dateTime={run.finishedAt ? new Date(run.finishedAt).toISOString() : undefined}>
                        {formatDate(run.finishedAt)}
                      </time>
                    </td>
                    <td className="sv-table__td">
                      {run.filesCopied} / {run.filesScanned}
                    </td>
                    <td className="sv-table__td">{formatBytes(run.bytesTotal)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {/* ── Pagination ──────────────────────────────────────────── */}
          <nav className="sv-pagination" aria-label={t('logs.page', { current: page + 1, total: totalPages })}>
            <button
              type="button"
              className="sv-btn sv-btn--secondary"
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
              className="sv-btn sv-btn--secondary"
              disabled={page >= totalPages - 1}
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              aria-label={t('logs.next')}
            >
              {t('logs.next')}
            </button>
          </nav>
        </>
      )}

      {/* ── Run Detail Panel ─────────────────────────────────────────── */}
      {selectedRun && (
        <section
          className="sv-run-detail"
          aria-label={`${t('logs.logEntries')}: ${selectedRun.id}`}
        >
          <h3 className="sv-section__title">{t('logs.logEntries')}</h3>

          <dl className="sv-detail-list">
            <div className="sv-detail-list__item">
              <dt>{t('logs.runId')}</dt>
              <dd>{selectedRun.id}</dd>
            </div>
            <div className="sv-detail-list__item">
              <dt>{t('logs.status')}</dt>
              <dd>
                {statusIcon(selectedRun.status)}{' '}
                {t(`jobs.${statusI18nKey(selectedRun.status)}`)}
              </dd>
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
              <div className="sv-detail-list__item sv-detail-list__item--error">
                <dt>{t('logs.errorMessage')}</dt>
                <dd>{selectedRun.errorMessage}</dd>
              </div>
            )}
          </dl>

          {/* Log entries would be loaded on-demand in a future iteration */}
          <p className="sv-empty">{t('logs.noLogEntries')}</p>
        </section>
      )}
    </section>
  );
}
