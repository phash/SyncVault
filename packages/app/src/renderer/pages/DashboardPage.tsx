// ---------------------------------------------------------------------------
// SyncVault — Dashboard Page
// ---------------------------------------------------------------------------
// Displays: stats cards, recent activity feed, quick-run favourite jobs.
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run } from '@syncvault/core';
import { RunStatus } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useWebSocket } from '../hooks/useWebSocket.js';
import { useNavigation } from '../context/NavigationContext.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Very small status-to-icon mapping (text, not colour alone — WCAG). */
function statusLabel(status: RunStatus): string {
  switch (status) {
    case RunStatus.Running:
      return '\u25B6 Running';
    case RunStatus.Success:
      return '\u2713 Success';
    case RunStatus.Warning:
      return '\u26A0 Warning';
    case RunStatus.Error:
      return '\u2717 Error';
    case RunStatus.Cancelled:
      return '\u2014 Cancelled';
    default:
      return status;
  }
}

function formatDate(ts: number | null): string {
  if (!ts) return '\u2014';
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ts));
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function DashboardPage(): React.JSX.Element {
  const { t } = useTranslation();
  const api = useServiceApi();
  const { isConnected, lastEvent } = useWebSocket();
  const { navigate } = useNavigation();

  // -- State ----------------------------------------------------------------

  const [jobs, setJobs] = useState<Job[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // -- Data fetching --------------------------------------------------------

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [fetchedJobs, fetchedRuns] = await Promise.all([
        api.fetchJobs(),
        api.fetchRuns({ limit: 10 }),
      ]);
      setJobs(fetchedJobs);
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

  // Refresh when a job finishes (via WebSocket)
  useEffect(() => {
    if (lastEvent?.type === 'job:finished') {
      void loadData();
    }
  }, [lastEvent, loadData]);

  // -- Derived stats --------------------------------------------------------

  const activeJobs = jobs.filter((j) => j.enabled).length;
  const lastRun = runs.length > 0 ? runs[0] : null;
  const errorsToday = runs.filter((r) => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return r.status === RunStatus.Error && r.startedAt >= today.getTime();
  }).length;
  const totalFilesSynced = runs.reduce((sum, r) => sum + r.filesCopied, 0);

  // -- Handlers -------------------------------------------------------------

  const handleQuickRun = useCallback(
    async (jobId: string) => {
      try {
        await api.runJob(jobId);
      } catch {
        // TODO: show toast notification via design system
      }
    },
    [api],
  );

  // -- Render ---------------------------------------------------------------

  if (loading) {
    return (
      <section className="sv-page sv-page--dashboard" aria-busy="true">
        <div aria-live="polite" role="status">
          <p className="sv-loading">
            <span className="sv-spinner" aria-hidden="true" />
            {t('dashboard.loading')}
          </p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="sv-page sv-page--dashboard">
        <ErrorState
          message={error}
          onRetry={() => void loadData()}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  return (
    <section className="sv-page sv-page--dashboard">
      <h2 className="sv-page__title">{t('dashboard.title')}</h2>

      {/* ── Stats Cards ─────────────────────────────────────────────── */}
      <div className="sv-stats-grid" role="list" aria-label={t('dashboard.title')}>
        <StatsCard label={t('dashboard.activeJobs')} value={String(activeJobs)} icon="\uD83D\uDCC1" />
        <StatsCard
          label={t('dashboard.lastRun')}
          value={lastRun ? formatDate(lastRun.startedAt) : t('dashboard.neverRun')}
          icon="\u23F1"
        />
        <StatsCard label={t('dashboard.errorsToday')} value={String(errorsToday)} icon="\u26A0" />
        <StatsCard label={t('dashboard.totalFilesSynced')} value={String(totalFilesSynced)} icon="\u2713" />
      </div>

      {/* ── Recent Activity ─────────────────────────────────────────── */}
      <section aria-label={t('dashboard.recentActivity')}>
        <h3 className="sv-section__title">{t('dashboard.recentActivity')}</h3>
        {/* aria-live for real-time updates via WebSocket */}
        <div aria-live="polite" aria-atomic="false">
          {runs.length === 0 ? (
            <p className="sv-empty">{t('dashboard.noActivity')}</p>
          ) : (
            <ul className="sv-activity-feed">
              {runs.map((run) => {
                const job = jobs.find((j) => j.id === run.jobId);
                return (
                  <li key={run.id} className="sv-activity-feed__item">
                    <span className="sv-activity-feed__status" aria-label={run.status}>
                      {statusLabel(run.status)}
                    </span>
                    <span className="sv-activity-feed__name">{job?.name ?? t('common.unknown')}</span>
                    <time className="sv-activity-feed__time" dateTime={new Date(run.startedAt).toISOString()}>
                      {formatDate(run.startedAt)}
                    </time>
                    <span className="sv-activity-feed__files">
                      {run.filesCopied} / {run.filesScanned}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {/* ── Quick-Run Favourites ────────────────────────────────────── */}
      <section aria-label={t('dashboard.quickRun')}>
        <h3 className="sv-section__title">{t('dashboard.quickRun')}</h3>
        {jobs.filter((j) => j.enabled).length === 0 ? (
          <p className="sv-empty">{t('dashboard.noFavorites')}</p>
        ) : (
          <div className="sv-quick-run-grid" role="list">
            {jobs
              .filter((j) => j.enabled)
              .map((job) => (
                <div key={job.id} className="sv-quick-run-card" role="listitem">
                  <span className="sv-quick-run-card__name">{job.name}</span>
                  {/* TODO: replace with <Button> from design system */}
                  <button
                    type="button"
                    className="sv-btn sv-btn--accent"
                    aria-label={`${t('dashboard.runNow')}: ${job.name}`}
                    onClick={() => void handleQuickRun(job.id)}
                  >
                    {t('dashboard.runNow')}
                  </button>
                </div>
              ))}
          </div>
        )}
      </section>

      {/* ── Connection indicator (subtle, for debugging) ────────────── */}
      <div className="sv-connection-status" aria-live="polite">
        {!isConnected && (
          <p className="sv-connection-status__text">{t('common.connectionLost')}</p>
        )}
      </div>

      {/* CTA when no jobs exist at all — onboarding for first-time users */}
      {jobs.length === 0 && (
        <EmptyState
          icon={'\uD83D\uDE80'}
          title={t('emptyStates.onboardingTitle')}
          description={t('emptyStates.onboardingDescription')}
          actionLabel={t('jobs.newJob')}
          onAction={() => navigate('job-editor')}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Stats Card (internal sub-component)
// ---------------------------------------------------------------------------

interface StatsCardProps {
  label: string;
  value: string;
  icon: string;
}

function StatsCard({ label, value, icon }: StatsCardProps): React.JSX.Element {
  return (
    // TODO: replace with <Card> from design system
    <div className="sv-stats-card" role="listitem">
      <span className="sv-stats-card__icon" aria-hidden="true">
        {icon}
      </span>
      <div className="sv-stats-card__content">
        <span className="sv-stats-card__value">{value}</span>
        <span className="sv-stats-card__label">{label}</span>
      </div>
    </div>
  );
}
