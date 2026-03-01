// ---------------------------------------------------------------------------
// SyncVault — Dashboard Page (Redesigned)
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run } from '@syncvault/core';
import { RunStatus, TriggerType } from '@syncvault/core';
import { useServiceApi } from '../hooks/useServiceApi.js';
import { useWebSocket } from '../hooks/useWebSocket.js';
import { useNavigation } from '../context/NavigationContext.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { LogConsole } from '../components/LogConsole.js';
import { MiniPipelineView } from '../components/MiniPipelineView.js';
import { parseCron, describeSchedule } from '../utils/cron-utils.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statusLabel(status: RunStatus): { text: string; className: string } {
  switch (status) {
    case RunStatus.Running:
      return { text: 'Running', className: 'sv-activity-feed__status--running' };
    case RunStatus.Success:
      return { text: 'Success', className: 'sv-activity-feed__status--success' };
    case RunStatus.Warning:
      return { text: 'Warning', className: 'sv-activity-feed__status--warning' };
    case RunStatus.Error:
      return { text: 'Error', className: 'sv-activity-feed__status--error' };
    case RunStatus.Cancelled:
      return { text: 'Cancelled', className: 'sv-activity-feed__status--cancelled' };
    default:
      return { text: status, className: '' };
  }
}

function statusDotClass(status: RunStatus): string {
  switch (status) {
    case RunStatus.Running:
      return 'sv-status-dot--running';
    case RunStatus.Success:
      return 'sv-status-dot--success';
    case RunStatus.Warning:
      return 'sv-status-dot--warning';
    case RunStatus.Error:
      return 'sv-status-dot--error';
    default:
      return 'sv-status-dot--idle';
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
  const { isConnected, lastEvent, jobProgress } = useWebSocket();
  const { navigate } = useNavigation();

  const [jobs, setJobs] = useState<Job[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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

  useEffect(() => {
    if (lastEvent?.type === 'job:finished') {
      void loadData();
    }
  }, [lastEvent, loadData]);

  // Derived stats
  const activeJobs = jobs.filter((j) => j.enabled).length;
  const lastRun = runs.length > 0 ? runs[0] : null;
  const errorsToday = runs.filter((r) => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return r.status === RunStatus.Error && r.startedAt >= today.getTime();
  }).length;
  const totalFilesSynced = runs.reduce((sum, r) => sum + r.filesCopied, 0);

  const handleQuickRun = useCallback(
    async (jobId: string) => {
      try {
        await api.runJob(jobId);
      } catch {
        // TODO: toast notification
      }
    },
    [api],
  );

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
      {/* ── Page Header ───────────────────────────────────────── */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title">{t('dashboard.title')}</h2>
          <p className="sv-page__subtitle">{t('dashboard.subtitle')}</p>
        </div>
      </div>

      {/* Connection warning */}
      <div aria-live="polite">
        {!isConnected && (
          <div
            className="sv-status-message sv-status-message--warning"
            style={{ marginBottom: 'var(--sv-space-4)' }}
          >
            <span aria-hidden="true">⚠</span>
            {t('common.connectionLost')}
          </div>
        )}
      </div>

      {/* ── Running Jobs ──────────────────────────────────────── */}
      {jobProgress.size > 0 && (
        <div className="sv-section-card sv-section-card--running" aria-live="polite">
          <div className="sv-section-card__header">
            <h3 className="sv-section-card__title">
              <span
                className="sv-status-dot__indicator sv-status-dot--running"
                aria-hidden="true"
              />
              {t('dashboard.runningJobs')}
            </h3>
          </div>
          <ul className="sv-running-jobs" aria-label={t('dashboard.runningJobs')}>
            {Array.from(jobProgress.values()).map((progress) => {
              const job = runs
                .map((r) => jobs.find((j) => j.id === r.jobId))
                .find((j) => j !== undefined);
              const jobName = runs.find((r) => r.id === progress.runId)
                ? (jobs.find((j) => j.id === runs.find((r) => r.id === progress.runId)?.jobId)
                    ?.name ?? t('common.unknown'))
                : (job?.name ?? t('common.unknown'));
              const pct =
                progress.filesTotal > 0
                  ? Math.round((progress.filesCopied / progress.filesTotal) * 100)
                  : 0;
              const bytesMb = (progress.bytesCopied / (1024 * 1024)).toFixed(1);
              const totalMb = (progress.bytesTotal / (1024 * 1024)).toFixed(1);
              return (
                <li key={progress.runId} className="sv-running-job">
                  <div className="sv-running-job__header">
                    <span className="sv-running-job__name">{jobName}</span>
                    <span className="sv-running-job__pct">{pct}%</span>
                  </div>
                  <div
                    className="sv-running-job__bar"
                    role="progressbar"
                    aria-valuenow={pct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={`${jobName}: ${pct}%`}
                  >
                    <div className="sv-running-job__bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="sv-running-job__stats">
                    <span className="sv-running-job__files">
                      {progress.filesCopied} / {progress.filesTotal} {t('dashboard.runningFiles')}
                    </span>
                    <span className="sv-running-job__bytes">
                      {bytesMb} / {totalMb} MB
                    </span>
                  </div>
                  {progress.currentFile && (
                    <div className="sv-running-job__current" title={progress.currentFile}>
                      {progress.currentFile}
                    </div>
                  )}
                  {/* Mini pipeline visualization */}
                  {(() => {
                    const runForProgress = runs.find((r) => r.id === progress.runId);
                    const progressJobId = runForProgress?.jobId;
                    if (progressJobId) {
                      return <MiniPipelineView jobId={progressJobId} progress={progress} />;
                    }
                    return null;
                  })()}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {/* ── Stats Cards ────────────────────────────────────────── */}
      <div className="sv-stats-grid" role="list" aria-label={t('dashboard.stats')}>
        <StatsCard
          label={t('dashboard.activeJobs')}
          value={String(activeJobs)}
          iconColor="blue"
          icon={
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
              <rect
                x="2"
                y="2"
                width="7"
                height="7"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <rect
                x="11"
                y="2"
                width="7"
                height="7"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <rect
                x="2"
                y="11"
                width="7"
                height="7"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <rect
                x="11"
                y="11"
                width="7"
                height="7"
                rx="1.5"
                stroke="currentColor"
                strokeWidth="1.5"
              />
            </svg>
          }
        />
        <StatsCard
          label={t('dashboard.lastRun')}
          value={lastRun ? formatDate(lastRun.startedAt) : t('dashboard.neverRun')}
          iconColor="green"
          icon={
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
              <circle cx="10" cy="10" r="8" stroke="currentColor" strokeWidth="1.5" />
              <path d="M10 6v4l3 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          }
        />
        <StatsCard
          label={t('dashboard.errorsToday')}
          value={String(errorsToday)}
          iconColor="amber"
          icon={
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
              <path
                d="M10 3L18 17H2L10 3z"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
              <line
                x1="10"
                y1="9"
                x2="10"
                y2="13"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <circle cx="10" cy="15.5" r="0.75" fill="currentColor" />
            </svg>
          }
        />
        <StatsCard
          label={t('dashboard.totalFilesSynced')}
          value={String(totalFilesSynced)}
          iconColor="purple"
          icon={
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
              <path
                d="M4 14V8a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <path
                d="M8 6V4.5A1.5 1.5 0 0 1 9.5 3h1A1.5 1.5 0 0 1 12 4.5V6"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <path
                d="M7 12l2 2 4-4"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          }
        />
      </div>

      {/* ── Recent Activity ────────────────────────────────────── */}
      <div className="sv-section-card">
        <div className="sv-section-card__header">
          <h3 className="sv-section-card__title">{t('dashboard.recentActivity')}</h3>
        </div>
        <div aria-live="polite" aria-atomic="false">
          {runs.length === 0 ? (
            <p className="sv-empty">{t('dashboard.noActivity')}</p>
          ) : (
            <ul className="sv-activity-feed" aria-label={t('dashboard.recentActivity')}>
              {runs.map((run) => {
                const job = jobs.find((j) => j.id === run.jobId);
                const { text, className } = statusLabel(run.status);
                return (
                  <li key={run.id} className="sv-activity-feed__item">
                    <span
                      className={`sv-activity-feed__status ${className}`}
                      aria-label={run.status}
                    >
                      <span
                        className={`sv-status-dot__indicator ${statusDotClass(run.status)}`}
                        aria-hidden="true"
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          display: 'inline-block',
                          marginRight: 4,
                          flexShrink: 0,
                        }}
                      />
                      {text}
                    </span>
                    <span className="sv-activity-feed__name">
                      {job?.name ?? t('common.unknown')}
                    </span>
                    <time
                      className="sv-activity-feed__time"
                      dateTime={new Date(run.startedAt).toISOString()}
                    >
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
      </div>

      {/* ── Jobs ────────────────────────────────────────────── */}
      <div className="sv-section-card">
        <div className="sv-section-card__header">
          <h3 className="sv-section-card__title">{t('dashboard.jobs')}</h3>
          <button
            type="button"
            className="sv-btn sv-btn--sm sv-btn--secondary"
            onClick={() => navigate('jobs')}
          >
            {t('dashboard.allJobs')}
          </button>
        </div>
        {jobs.length === 0 ? (
          <EmptyState
            icon={'\uD83D\uDCC1'}
            title={t('emptyStates.noJobsTitle')}
            description={t('emptyStates.noJobsDescription')}
            actionLabel={t('jobs.newJob')}
            onAction={() => navigate('job-editor')}
          />
        ) : (
          <ul className="sv-dashboard-jobs" aria-label={t('dashboard.jobs')}>
            {jobs.map((job) => {
              const lastJobRun = runs.find((r) => r.jobId === job.id);
              const lastStatus = lastJobRun?.status;
              const dotClass = lastStatus ? statusDotClass(lastStatus) : 'sv-status-dot--idle';
              const isRunning = Array.from(jobProgress.values()).some((p) => {
                const run = runs.find((r) => r.id === p.runId);
                return run?.jobId === job.id;
              });

              // Schedule label from first schedule trigger
              const scheduleTrigger = job.triggers.find(
                (tr) => tr.type === TriggerType.Schedule && (tr as { cron?: string }).cron,
              );
              const cronStr = (scheduleTrigger as { cron?: string } | undefined)?.cron;
              const scheduleConfig = cronStr ? parseCron(cronStr) : null;
              const scheduleLabel = scheduleConfig
                ? describeSchedule(scheduleConfig, t)
                : (cronStr ?? '\u2014');

              return (
                <li key={job.id} className="sv-dashboard-job">
                  <span
                    className={`sv-status-dot__indicator ${dotClass}`}
                    aria-hidden="true"
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: '50%',
                      display: 'inline-block',
                      flexShrink: 0,
                    }}
                  />
                  <span className="sv-dashboard-job__name">{job.name}</span>
                  <span className="sv-dashboard-job__schedule">{scheduleLabel}</span>
                  <span className="sv-dashboard-job__last-run">
                    {formatDate(lastJobRun?.startedAt ?? null)}
                  </span>
                  <button
                    type="button"
                    className="sv-btn sv-btn--primary sv-btn--sm"
                    aria-label={`${t('dashboard.runNow')}: ${job.name}`}
                    onClick={() => void handleQuickRun(job.id)}
                    disabled={isRunning || !job.enabled}
                  >
                    {t('dashboard.runNow')}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* ── Log Console ──────────────────────────────────────── */}
      <LogConsole lastEvent={lastEvent} jobs={jobs} />

      {/* Onboarding CTA when no jobs exist */}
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
// Stats Card sub-component
// ---------------------------------------------------------------------------

interface StatsCardProps {
  label: string;
  value: string;
  icon: React.ReactNode;
  iconColor: 'blue' | 'green' | 'amber' | 'purple';
}

function StatsCard({ label, value, icon, iconColor }: StatsCardProps): React.JSX.Element {
  return (
    <div className="sv-stats-card" role="listitem">
      <div
        className={`sv-stats-card__icon-wrap sv-stats-card__icon-wrap--${iconColor}`}
        aria-hidden="true"
      >
        {icon}
      </div>
      <div className="sv-stats-card__content">
        <span className="sv-stats-card__value">{value}</span>
        <span className="sv-stats-card__label">{label}</span>
      </div>
    </div>
  );
}
