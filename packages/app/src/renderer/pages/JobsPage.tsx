// ---------------------------------------------------------------------------
// SyncVault — Jobs Page
// ---------------------------------------------------------------------------
// Displays: toolbar (search, filter, "New Job"), job table with keyboard
// navigation, sort-by-column, status icons, empty state.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run, Workflow } from '@syncvault/core';
import { JobType, RunStatus } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useNavigation } from '../context/NavigationContext.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { AiJobChatPanel } from '../components/AiJobChat/AiJobChatPanel.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type SortKey = 'name' | 'type' | 'status' | 'lastRun' | 'nextTrigger';
type SortDir = 'asc' | 'desc';

/** Unified display row — covers both Job and Workflow entries. */
interface DisplayJob {
  id: string;
  name: string;
  description: string;
  type: JobType | 'workflow';
  enabled: boolean;
  /** Only present for real Job rows */
  _job?: Job;
  /** Only present for Workflow rows */
  _workflow?: Workflow;
}

/** Map JobType enum (or 'workflow') to i18n key suffix. */
function jobTypeKey(type: JobType | 'workflow'): string {
  switch (type) {
    case JobType.Backup:
      return 'backup';
    case JobType.SyncOne:
      return 'syncOne';
    case JobType.SyncTwo:
      return 'syncTwo';
    case 'workflow':
      return 'workflow';
    default:
      return 'backup';
  }
}

function workflowToDisplay(w: Workflow): DisplayJob {
  return {
    id: w.id,
    name: w.name,
    description: w.description,
    type: 'workflow',
    enabled: w.enabled,
    _workflow: w,
  };
}

function jobToDisplay(j: Job): DisplayJob {
  return {
    id: j.id,
    name: j.name,
    description: j.description,
    type: j.type,
    enabled: j.enabled,
    _job: j,
  };
}

/** Status icon + text (accessibility: never colour alone). */
function statusIcon(status: string | undefined): string {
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
      return '\u25CB'; // idle/unknown
  }
}

function statusI18nKey(status: string | undefined): string {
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

function formatDate(ts: number | null | undefined): string {
  if (!ts) return '\u2014';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ts));
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type FilterMode = 'all' | 'active' | 'disabled';

export function JobsPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const { navigate } = useNavigation();

  // -- State ----------------------------------------------------------------

  const [jobs, setJobs] = useState<Job[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [focusedRow, setFocusedRow] = useState(0);
  const [showAiChat, setShowAiChat] = useState(false);

  const gridRef = useRef<HTMLTableElement>(null);

  // -- Data fetching --------------------------------------------------------

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [fetchedJobs, fetchedRuns, fetchedWorkflows] = await Promise.all([
        api.fetchJobs(),
        api.fetchRuns({ limit: 100 }),
        api.fetchWorkflows(),
      ]);
      setJobs(fetchedJobs);
      setWorkflows(fetchedWorkflows);
      setRuns(fetchedRuns);
    } catch {
      setError(t('common.serviceUnavailable'));
    } finally {
      setLoading(false);
    }
  }, [api, t]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // -- Derived: last run per job --------------------------------------------

  const lastRunByJob = useMemo(() => {
    const map = new Map<string, Run>();
    for (const run of runs) {
      const existing = map.get(run.jobId);
      if (!existing || run.startedAt > existing.startedAt) {
        map.set(run.jobId, run);
      }
    }
    return map;
  }, [runs]);

  // -- Filtering & sorting --------------------------------------------------

  const filteredJobs = useMemo(() => {
    const all: DisplayJob[] = [...jobs.map(jobToDisplay), ...workflows.map(workflowToDisplay)];

    let result = all;

    // Text search
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      result = result.filter(
        (j) => j.name.toLowerCase().includes(q) || j.description.toLowerCase().includes(q),
      );
    }

    // Filter mode
    if (filter === 'active') result = result.filter((j) => j.enabled);
    if (filter === 'disabled') result = result.filter((j) => !j.enabled);

    // Sort
    result.sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'type':
          cmp = String(a.type).localeCompare(String(b.type));
          break;
        case 'status': {
          const sA = lastRunByJob.get(a.id)?.status ?? '';
          const sB = lastRunByJob.get(b.id)?.status ?? '';
          cmp = sA.localeCompare(sB);
          break;
        }
        case 'lastRun': {
          const tA = lastRunByJob.get(a.id)?.startedAt ?? 0;
          const tB = lastRunByJob.get(b.id)?.startedAt ?? 0;
          cmp = tA - tB;
          break;
        }
        case 'nextTrigger':
          cmp = a.name.localeCompare(b.name);
          break;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });

    return result;
  }, [jobs, workflows, searchQuery, filter, sortKey, sortDir, lastRunByJob]);

  // -- Column sort handler --------------------------------------------------

  const handleSort = useCallback(
    (key: SortKey) => {
      if (sortKey === key) {
        setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
      } else {
        setSortKey(key);
        setSortDir('asc');
      }
    },
    [sortKey],
  );

  // -- Keyboard navigation (role="grid") ------------------------------------

  const handleGridKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const rowCount = filteredJobs.length;
      if (rowCount === 0) return;

      switch (e.key) {
        case 'ArrowDown':
          e.preventDefault();
          setFocusedRow((r) => Math.min(r + 1, rowCount - 1));
          break;
        case 'ArrowUp':
          e.preventDefault();
          setFocusedRow((r) => Math.max(r - 1, 0));
          break;
        case 'Home':
          e.preventDefault();
          setFocusedRow(0);
          break;
        case 'End':
          e.preventDefault();
          setFocusedRow(rowCount - 1);
          break;
        case ' ':
        case 'Spacebar': {
          e.preventDefault();
          const item = filteredJobs[focusedRow];
          if (item?._job) void api.runJob(item.id);
          else if (item?._workflow) void api.runWorkflow(item.id);
          break;
        }
        case 'Enter': {
          e.preventDefault();
          const item = filteredJobs[focusedRow];
          if (item?._workflow) navigate('job-editor', { workflowId: item.id });
          else if (item?._job) navigate('job-editor', { jobId: item.id });
          break;
        }
        case 'Delete': {
          e.preventDefault();
          const item = filteredJobs[focusedRow];
          if (item?._job) void handleDelete(item._job);
          else if (item?._workflow) void handleDeleteWorkflow(item._workflow);
          break;
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filteredJobs, focusedRow, api, navigate],
  );

  // Focus the active row when focusedRow changes
  useEffect(() => {
    if (!gridRef.current) return;
    const rows = gridRef.current.querySelectorAll<HTMLElement>('tbody tr[role="row"]');
    rows[focusedRow]?.focus();
  }, [focusedRow]);

  // -- Actions --------------------------------------------------------------

  const handleDelete = useCallback(
    async (job: Job) => {
      const confirmed = window.confirm(t('jobs.confirmDelete', { name: job.name }));
      if (!confirmed) return;
      try {
        await api.deleteJob(job.id);
        setJobs((prev) => prev.filter((j) => j.id !== job.id));
      } catch {
        // TODO: show toast via design system
      }
    },
    [api, t],
  );

  const handleDeleteWorkflow = useCallback(
    async (workflow: Workflow) => {
      const confirmed = window.confirm(t('jobs.confirmDelete', { name: workflow.name }));
      if (!confirmed) return;
      try {
        await api.deleteWorkflow(workflow.id);
        setWorkflows((prev) => prev.filter((w) => w.id !== workflow.id));
      } catch {
        // TODO: show toast via design system
      }
    },
    [api, t],
  );

  // -- Render: loading / error ----------------------------------------------

  if (loading) {
    return (
      <section className="sv-page sv-page--jobs" aria-busy="true" data-testid="page-jobs">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('jobs.loading')}
          </p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="sv-page sv-page--jobs" data-testid="page-jobs">
        <ErrorState
          message={error}
          onRetry={() => void loadData()}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  // -- Render: main content -------------------------------------------------

  const columnHeaders: { key: SortKey; label: string }[] = [
    { key: 'name', label: t('jobs.name') },
    { key: 'type', label: t('jobs.type') },
    { key: 'status', label: t('jobs.status') },
    { key: 'lastRun', label: t('jobs.lastRun') },
    { key: 'nextTrigger', label: t('jobs.nextTrigger') },
  ];

  return (
    <section className="sv-page sv-page--jobs" data-testid="page-jobs">
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title">{t('jobs.title')}</h2>
          <p className="sv-page__subtitle">{t('jobs.subtitle', { count: filteredJobs.length })}</p>
        </div>
        <button
          type="button"
          className="sv-btn sv-btn--primary"
          onClick={() => navigate('job-editor')}
        >
          + {t('jobs.newJob')}
        </button>
      </div>

      {/* ── Toolbar ──────────────────────────────────────────────────── */}
      <div className="sv-toolbar" role="toolbar" aria-label={t('jobs.title')}>
        <label className="sv-sr-only" htmlFor="job-search">
          {t('jobs.search')}
        </label>
        {/* TODO: replace with <Input> from design system */}
        <input
          id="job-search"
          type="search"
          className="sv-input sv-toolbar__search"
          placeholder={t('jobs.search')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          aria-label={t('jobs.search')}
        />

        {/* Filter buttons */}
        <div className="sv-toolbar__filters" role="radiogroup" aria-label={t('jobs.filterAll')}>
          {(['all', 'active', 'disabled'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`sv-btn sv-btn--filter ${filter === mode ? 'sv-btn--filter-active' : ''}`}
              role="radio"
              aria-checked={filter === mode}
              onClick={() => setFilter(mode)}
            >
              {t(`jobs.filter${mode.charAt(0).toUpperCase() + mode.slice(1)}`)}
            </button>
          ))}
        </div>
      </div>

      {/* ── Empty state ──────────────────────────────────────────────── */}
      {filteredJobs.length === 0 ? (
        <EmptyState
          icon={jobs.length === 0 ? '\uD83D\uDCC1' : '\uD83D\uDD0D'}
          title={jobs.length === 0 ? t('emptyStates.noJobsTitle') : t('emptyStates.noResultsTitle')}
          description={
            jobs.length === 0
              ? t('emptyStates.noJobsDescription')
              : t('emptyStates.noResultsDescription')
          }
          actionLabel={jobs.length === 0 ? t('jobs.newJob') : undefined}
          onAction={jobs.length === 0 ? (): void => navigate('job-editor') : undefined}
        />
      ) : (
        /* ── Job Table ─────────────────────────────────────────────── */
        <div className="sv-section-card" style={{ padding: 0, overflow: 'hidden' }}>
          <table
            ref={gridRef}
            className="sv-table sv-table--jobs"
            role="grid"
            aria-label={t('jobs.title')}
            aria-rowcount={filteredJobs.length}
            onKeyDown={handleGridKeyDown}
          >
            <thead>
              <tr role="row">
                {columnHeaders.map((col) => (
                  <th
                    key={col.key}
                    role="columnheader"
                    aria-sort={
                      sortKey === col.key
                        ? sortDir === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className="sv-table__th sv-table__th--sortable"
                    onClick={() => handleSort(col.key)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSort(col.key);
                      }
                    }}
                    tabIndex={0}
                  >
                    {col.label}
                    {sortKey === col.key && (
                      <span className="sv-table__sort-icon" aria-hidden="true">
                        {sortDir === 'asc' ? ' \u25B2' : ' \u25BC'}
                      </span>
                    )}
                  </th>
                ))}
                <th role="columnheader" className="sv-table__th">
                  {t('jobs.actions')}
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredJobs.map((job, idx) => {
                const lastRun = lastRunByJob.get(job.id);
                const isFocused = idx === focusedRow;
                const isWorkflow = job.type === 'workflow';
                return (
                  <tr
                    key={job.id}
                    role="row"
                    tabIndex={isFocused ? 0 : -1}
                    aria-rowindex={idx + 1}
                    className={`sv-table__row ${isFocused ? 'sv-table__row--focused' : ''}`}
                    onClick={() => setFocusedRow(idx)}
                  >
                    <td role="gridcell" className="sv-table__td">
                      {job.name}
                    </td>
                    <td role="gridcell" className="sv-table__td">
                      {t(`jobs.${jobTypeKey(job.type)}`)}
                    </td>
                    <td role="gridcell" className="sv-table__td">
                      <span
                        className="sv-status"
                        aria-label={t(`jobs.${statusI18nKey(lastRun?.status)}`)}
                      >
                        <span className="sv-status__icon" aria-hidden="true">
                          {statusIcon(lastRun?.status)}
                        </span>
                        <span className="sv-status__text">
                          {t(`jobs.${statusI18nKey(lastRun?.status)}`)}
                        </span>
                      </span>
                    </td>
                    <td role="gridcell" className="sv-table__td">
                      <time
                        dateTime={lastRun ? new Date(lastRun.startedAt).toISOString() : undefined}
                      >
                        {formatDate(lastRun?.startedAt)}
                      </time>
                    </td>
                    <td role="gridcell" className="sv-table__td">
                      {/* Next trigger calculation is a future feature */}
                      {'\u2014'}
                    </td>
                    <td role="gridcell" className="sv-table__td sv-table__td--actions">
                      <button
                        type="button"
                        className="sv-btn sv-btn--icon"
                        aria-label={`${t('jobs.run')}: ${job.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isWorkflow) void api.runWorkflow(job.id);
                          else void api.runJob(job.id);
                        }}
                        title={t('jobs.run')}
                      >
                        {'\u25B6'}
                      </button>
                      <button
                        type="button"
                        className="sv-btn sv-btn--icon"
                        aria-label={`${t('jobs.edit')}: ${job.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isWorkflow) {
                            navigate('job-editor', { workflowId: job.id });
                          } else {
                            navigate('job-editor', { jobId: job.id });
                          }
                        }}
                        title={t('jobs.edit')}
                      >
                        {'\u270E'}
                      </button>
                      <button
                        type="button"
                        className="sv-btn sv-btn--icon sv-btn--danger"
                        aria-label={`${t('jobs.delete')}: ${job.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (job._job) void handleDelete(job._job);
                          else if (job._workflow) void handleDeleteWorkflow(job._workflow);
                        }}
                        title={t('jobs.delete')}
                      >
                        {'\u2717'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* AI Job Assistant FAB */}
      <button
        type="button"
        className="sv-btn sv-btn--primary sv-jobs__ai-fab"
        onClick={() => setShowAiChat((v) => !v)}
        aria-label={t('ai.openAssistant')}
        aria-expanded={showAiChat}
        data-testid="ai-fab"
      >
        ✦ {t('ai.openAssistant')}
      </button>

      {/* AI Chat Panel */}
      {showAiChat && <AiJobChatPanel onClose={() => setShowAiChat(false)} />}
    </section>
  );
}
