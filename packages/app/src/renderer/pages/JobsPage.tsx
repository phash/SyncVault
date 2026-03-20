// ---------------------------------------------------------------------------
// SyncVault — Jobs Page (Card Grid)
// ---------------------------------------------------------------------------
// Displays: toolbar (search, filter, "New Job"), job card grid with
// live workflow monitoring, empty state, AI assistant panel.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run, Workflow } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useNavigation } from '../context/NavigationContext.js';
import { useWorkflowProgress } from '../hooks/useWorkflowProgress.js';
import { useWebSocket } from '../hooks/useWebSocket.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { JobCard } from '../components/JobCard.js';
import type { DisplayJob } from '../components/JobCard.js';
import { AiJobChatPanel } from '../components/AiJobChat/AiJobChatPanel.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type SortKey = 'name' | 'type' | 'status' | 'lastRun';
type SortDir = 'asc' | 'desc';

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

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type FilterMode = 'all' | 'active' | 'disabled';

export function JobsPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const { navigate } = useNavigation();
  const { runs: workflowRuns, handleEvent } = useWorkflowProgress();
  const { lastEvent } = useWebSocket();

  // Wire WebSocket events into the workflow progress tracker
  useEffect(() => {
    if (lastEvent) handleEvent(lastEvent);
  }, [lastEvent, handleEvent]);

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
  const [showAiChat, setShowAiChat] = useState(false);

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
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });

    return result;
  }, [jobs, workflows, searchQuery, filter, sortKey, sortDir, lastRunByJob]);

  // -- Sort handler ---------------------------------------------------------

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

  // -- Actions --------------------------------------------------------------

  const handleDelete = useCallback(
    async (job: Job) => {
      const confirmed = window.confirm(t('jobs.confirmDelete', { name: job.name }));
      if (!confirmed) return;
      try {
        await api.deleteJob(job.id);
        setJobs((prev) => prev.filter((j) => j.id !== job.id));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        window.alert(t('jobs.deleteFailed', { name: job.name, error: msg }));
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
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        window.alert(t('jobs.deleteFailed', { name: workflow.name, error: msg }));
      }
    },
    [api, t],
  );

  // -- Card action handlers -------------------------------------------------

  const handleStart = useCallback(
    (id: string, isWorkflow: boolean) => {
      if (isWorkflow) void api.runWorkflow(id);
      else void api.runJob(id);
    },
    [api],
  );

  const handleEdit = useCallback(
    (id: string, isWorkflow: boolean) => {
      if (isWorkflow) navigate('job-editor', { workflowId: id });
      else navigate('job-editor', { jobId: id });
    },
    [navigate],
  );

  const handleCardDelete = useCallback(
    (id: string, isWorkflow: boolean) => {
      if (isWorkflow) {
        const wf = workflows.find((w) => w.id === id);
        if (wf) void handleDeleteWorkflow(wf);
      } else {
        const job = jobs.find((j) => j.id === id);
        if (job) void handleDelete(job);
      }
    },
    [jobs, workflows, handleDelete, handleDeleteWorkflow],
  );

  // -- Find matching workflow run progress ----------------------------------

  const getRunProgress = useCallback(
    (jobId: string) => {
      for (const [, run] of workflowRuns) {
        if (run.workflowId === jobId) return run;
      }
      return undefined;
    },
    [workflowRuns],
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

  // -- Sort buttons (compact) -----------------------------------------------

  const sortButtons: { key: SortKey; label: string }[] = [
    { key: 'name', label: t('jobs.name') },
    { key: 'type', label: t('jobs.type') },
    { key: 'status', label: t('jobs.status') },
    { key: 'lastRun', label: t('jobs.lastRun') },
  ];

  // -- Render: main content -------------------------------------------------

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

      {/* Toolbar */}
      <div className="sv-toolbar" role="toolbar" aria-label={t('jobs.title')}>
        <label className="sv-sr-only" htmlFor="job-search">
          {t('jobs.search')}
        </label>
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

        {/* Sort selector */}
        <div className="sv-toolbar__sort" role="group" aria-label={t('jobs.sort', 'Sortieren')}>
          {sortButtons.map((s) => (
            <button
              key={s.key}
              type="button"
              className={`sv-btn sv-btn--ghost sv-btn--sm ${sortKey === s.key ? 'sv-btn--filter-active' : ''}`}
              onClick={() => handleSort(s.key)}
              aria-pressed={sortKey === s.key}
            >
              {s.label}
              {sortKey === s.key && (
                <span aria-hidden="true">{sortDir === 'asc' ? ' \u25B2' : ' \u25BC'}</span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Empty state */}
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
        /* Card Grid */
        <div className="sv-job-grid" role="list" aria-label={t('jobs.title')}>
          {filteredJobs.map((job) => {
            const lastRun = lastRunByJob.get(job.id);
            const runProgress = getRunProgress(job.id);
            return (
              <JobCard
                key={job.id}
                job={job}
                lastRun={lastRun}
                workflow={job._workflow}
                runProgress={runProgress}
                onStart={handleStart}
                onEdit={handleEdit}
                onDelete={handleCardDelete}
              />
            );
          })}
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
