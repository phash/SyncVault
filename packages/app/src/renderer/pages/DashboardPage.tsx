// ---------------------------------------------------------------------------
// SyncVault — Dashboard Page (Redesigned)
// ---------------------------------------------------------------------------

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run, Workflow } from '@syncvault/core';
import { RunStatus } from '@syncvault/core';
import { ServiceApiError, useServiceApi } from '../hooks/useServiceApi.js';
import { useServiceUnavailableMessage } from '../hooks/useServiceUnavailableMessage.js';
import { useWebSocket } from '../hooks/useWebSocket.js';
import { useRunListRefresh } from '../hooks/useEventRefresh.js';
import { useNewestLoad } from '../hooks/useNewestLoad.js';
import { useRetryLoadOnConnect } from '../hooks/useRetryLoadOnConnect.js';
import { useNavigation } from '../context/NavigationContext.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { Toast } from '../components/ui/Toast.js';
import { LogConsole } from '../components/LogConsole.js';
import {
  PreparingRunRow,
  RunningAnnouncer,
  SyncRunningRow,
  WorkflowRunningRow,
} from '../components/RunningJobRow.js';
import { currentRunForWorkflow } from '../hooks/useWorkflowProgress.js';
import { RunLogModal } from '../components/RunLogModal.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import {
  getNextCronDate,
  getMedianDuration,
  formatEstimatedDuration,
} from '../utils/cron-utils.js';
import { findLastRun, findRunById, lastRunOf } from '../utils/run-utils.js';
import { START_SEEN_FALLBACK_MS, runStartErrorKey } from '../utils/run-start-error.js';
import { apiErrorKey } from '../utils/api-error-key.js';
import { findScheduleTrigger } from '../utils/trigger-utils.js';
import { describeWhen } from '../utils/job-summary.js';
// UI-03: shared singleton formatters (formatBytes/formatDate).
import { formatDate, formatRelativeFromNow, formatTime } from '../utils/format.js';
import { scrollBehavior } from '../utils/reduced-motion.js';
import { runStatusIcon, runStatusLabelKey } from '../utils/run-status.js';
import { isSimpleBackup } from './simple-job-mapping.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Review 2026-11-12 #55: rows in "Letzte Aktivität"; the rest is in Verlauf. */
const RECENT_ACTIVITY_LIMIT = 8;

// K3 (audit v0.4.2): previously returned hardcoded English strings, so
// the activity feed ignored the user's language. Now returns the i18n key
// and the caller applies `t(...)`.
function statusLabel(status: RunStatus): { labelKey: string; className: string } {
  switch (status) {
    case RunStatus.Running:
      return { labelKey: 'jobs.running', className: 'sv-activity-feed__status--running' };
    case RunStatus.Success:
      return { labelKey: 'jobs.success', className: 'sv-activity-feed__status--success' };
    case RunStatus.Warning:
      return { labelKey: 'jobs.warning', className: 'sv-activity-feed__status--warning' };
    case RunStatus.Error:
      return { labelKey: 'jobs.error', className: 'sv-activity-feed__status--error' };
    case RunStatus.Cancelled:
      return { labelKey: 'jobs.cancelled', className: 'sv-activity-feed__status--cancelled' };
    case RunStatus.Skipped:
      return { labelKey: 'jobs.skipped', className: 'sv-activity-feed__status--skipped' };
    case RunStatus.Paused:
      return { labelKey: 'jobs.paused', className: 'sv-activity-feed__status--paused' };
    default:
      return { labelKey: 'common.unknown', className: '' };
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
    case RunStatus.Cancelled:
      // Review 2026-11-12 #61: a cancelled run looked like a job that never ran.
      return 'sv-status-dot--cancelled';
    case RunStatus.Skipped:
      return 'sv-status-dot--skipped';
    case RunStatus.Paused:
      return 'sv-status-dot--paused';
    default:
      return 'sv-status-dot--idle';
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/**
 * The settled run ids still needed: those whose row in `runs` still says
 * Running (a stale row until the next reload). An id whose row ended or is
 * gone matters no more — `pendingJobRuns` lists only Running rows. Returns
 * `prev` itself when nothing goes (Review 2026-11-12 #118).
 */
/** The local day as `YYYY-MM-DD`, as the Verlauf's date filter reads it. */
function localDayString(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function keepStillRunning(prev: ReadonlySet<string>, runs: readonly Run[]): ReadonlySet<string> {
  if (prev.size === 0) return prev;
  const running = new Set(runs.filter((r) => r.status === RunStatus.Running).map((r) => r.id));
  const keep = [...prev].filter((id) => running.has(id));
  return keep.length === prev.size ? prev : new Set(keep);
}

/**
 * Review 2026-11-12 #97: `next`, or the previous Set when it holds the same
 * members. Adjusted while rendering (no effect + setState).
 */
function useStableSet(next: ReadonlySet<string>): ReadonlySet<string> {
  const [kept, setKept] = useState(next);
  if (kept === next) return kept;
  if (kept.size === next.size && [...next].every((id) => kept.has(id))) return kept;
  setKept(next);
  return next;
}

export function DashboardPage(): React.JSX.Element {
  const { t, i18n } = useTranslation();
  // Review 2026-11-12 #99: the words for "not reachable" depend on the mode.
  const unavailableMessage = useServiceUnavailableMessage();
  const api = useServiceApi();
  const { isConnected, jobProgress, workflowRuns, subscribe } = useWebSocket();
  const { navigate } = useNavigation();

  const [jobs, setJobs] = useState<Job[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [logModalRunId, setLogModalRunId] = useState<string | null>(null);
  const [logModalJobName, setLogModalJobName] = useState('');

  /** Newest run per job / Sicherung, however old (0.10.4). */
  const [latestByOwner, setLatestByOwner] = useState<Map<string, Run>>(new Map());

  /** True once a load succeeded — later loads are silent background refreshes. */
  const loadedRef = useRef(false);

  /** Runs whose end or pause this page has seen (#41 — see pendingJobRuns). */
  const [settledRunIds, setSettledRunIds] = useState<ReadonlySet<string>>(() => new Set());

  /** Resolves false when the load failed (the event refresh retries it). */
  const loadData = useNewestLoad(
    useCallback(
      async (isCurrent: () => boolean): Promise<boolean> => {
        // APP-14: only the FIRST load shows the full-page spinner. A refresh
        // triggered by a WebSocket event used to replace the whole page with it,
        // unmounting the live log and dropping keyboard focus several times per
        // run.
        if (!loadedRef.current) setLoading(true);
        try {
          const [fetchedJobs, fetchedRuns, fetchedWorkflows, fetchedLatest] = await Promise.all([
            api.fetchJobs(),
            api.fetchRuns({ limit: 200 }),
            api.fetchWorkflows(),
            api.fetchLatestRuns(),
          ]);
          // Superseded: the newer load's outcome is reported (useNewestLoad).
          if (!isCurrent()) return true;
          setJobs(fetchedJobs);
          setRuns(fetchedRuns);
          // Review 2026-11-12 #118: a settled id is needed only while its row
          // still says Running; it grew by one per run for the whole session.
          setSettledRunIds((prev) => keepStillRunning(prev, fetchedRuns));
          setLatestByOwner(new Map(fetchedLatest.map((r) => [r.jobId, r])));
          setWorkflows(fetchedWorkflows);
          setError(null);
          loadedRef.current = true;
          return true;
        } catch {
          if (!isCurrent()) return true;
          // A failed background refresh keeps the last good data on screen; the
          // connection banner already tells the user the service is unreachable.
          if (!loadedRef.current) setError(t('common.serviceUnavailable'));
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

  // A1: refetch on job:started too, so the new run is in `runs` by the time
  // job:progress renders the running-jobs card. APP-12: subscribed, so two
  // events in one batch both count. #58: coalesced and retried.
  useRunListRefresh(loadData);

  // APP-15: id → name for jobs AND workflows. A Sicherung is a workflow, and
  // resolving run names against the job list alone showed it as "Unbekannt".
  const nameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const wf of workflows) map.set(wf.id, wf.name);
    for (const job of jobs) map.set(job.id, job.name);
    return map;
  }, [jobs, workflows]);

  // UI-02: set of jobIds with a currently-running run (resolved once from the
  // jobProgress stream) instead of an O(runs) scan per job row in the JSX.
  //
  // Review 2026-11-12 #41: a sync job sends its first progress sample only
  // after its first file — during the scans, hashing and the diff it was
  // missing here ("Läuft gerade: 0", start enabled) while the activity feed
  // already listed it as running. Its run row says it runs: such a run is
  // listed as "preparing" until its first sample arrives.
  //
  // The run list is reloaded only some time after the end of a run (250 ms,
  // later on a 429, not at all while the service is down). Until then its
  // row still says Running: a run whose end or pause this page has seen is
  // not "preparing", and with the link down nothing is — what the rows say
  // then is stale, and the reload after the reconnect brings back the runs
  // that really still run.
  useEffect(
    () =>
      subscribe((event) => {
        if (
          event.type === 'job:finished' ||
          event.type === 'job:error' ||
          event.type === 'job:paused'
        ) {
          const { runId } = event.payload;
          setSettledRunIds((prev) => (prev.has(runId) ? prev : new Set(prev).add(runId)));
        } else if (event.type === 'job:started' || event.type === 'job:resumed') {
          const { runId } = event.payload;
          setSettledRunIds((prev) => {
            if (!prev.has(runId)) return prev;
            const next = new Set(prev);
            next.delete(runId);
            return next;
          });
        }
      }),
    [subscribe],
  );
  const pendingJobRuns = useMemo(() => {
    if (!isConnected) return [];
    const jobIds = new Set(jobs.map((j) => j.id));
    return runs.filter(
      (r) =>
        r.status === RunStatus.Running &&
        jobIds.has(r.jobId) &&
        !jobProgress.has(r.id) &&
        !settledRunIds.has(r.id),
    );
  }, [isConnected, runs, jobs, jobProgress, settledRunIds]);

  const freshRunningJobIds = useMemo(() => {
    const ids = new Set<string>();
    for (const progress of jobProgress.values()) {
      // #88: also a run outside the newest-200 list.
      const run = findRunById(progress.runId, runs, latestByOwner.values());
      if (run) ids.add(run.jobId);
    }
    for (const run of pendingJobRuns) ids.add(run.jobId);
    return ids;
  }, [jobProgress, runs, latestByOwner, pendingJobRuns]);
  // #97: the same Set while the same jobs run — a progress frame must not
  // re-render the job list.
  const runningJobIds = useStableSet(freshRunningJobIds);

  // 0.10.4: a running Sicherung was invisible here — the section below was
  // built from plain-job `job:progress` only.
  const runningWorkflows = useMemo(
    () =>
      workflows.flatMap((wf) => {
        const run = currentRunForWorkflow(workflowRuns, wf.id);
        return run?.isRunning === true ? [{ wf, run }] : [];
      }),
    [workflows, workflowRuns],
  );
  // #42: the live tracker knows a Sicherung runs before its run row is in
  // the (REST) list — the row's dot and start button follow it.
  const runningWorkflowIds = useStableSet(
    useMemo(() => new Set(runningWorkflows.map(({ wf }) => wf.id)), [runningWorkflows]),
  );
  const runningCount = jobProgress.size + pendingJobRuns.length + runningWorkflows.length;
  // Rows that stalled report here so the section's live region can name them.
  const [attention, setAttention] = useState<Record<string, string>>({});
  const reportAttention = useCallback((id: string, name: string, needs: boolean): void => {
    setAttention((prev) => {
      if (needs) return prev[id] === name ? prev : { ...prev, [id]: name };
      if (!(id in prev)) return prev;
      const rest = { ...prev };
      delete rest[id];
      return rest;
    });
  }, []);

  // UI-10: derived stats are memoized so they don't recompute on every
  // WS-triggered re-render, and the today-midnight timestamp is hoisted out
  // of the per-run filter.
  //
  // Review 2026-11-12 #62: a Warning (file errors, withheld deletes) counts
  // as a problem — "Fehler heute: 0" read as an all-clear on such a night.
  // The copied files are today's, not a sum over the newest 200 rows that
  // shrank as heavy runs left the window. "Letzter Lauf" is the newest run
  // that ended (not a running or skipped row), named with its result.
  const { activeJobs, lastRun, problemsToday, copiedToday, today } = useMemo(() => {
    const todayMidnight = new Date();
    todayMidnight.setHours(0, 0, 0, 0);
    const todayTs = todayMidnight.getTime();
    const todayRuns = runs.filter((r) => r.startedAt >= todayTs);
    return {
      activeJobs: jobs.filter((j) => j.enabled).length + workflows.filter((w) => w.enabled).length,
      lastRun:
        runs.find((r) => r.status !== RunStatus.Running && r.status !== RunStatus.Skipped) ?? null,
      problemsToday: todayRuns.filter(
        (r) => r.status === RunStatus.Error || r.status === RunStatus.Warning,
      ).length,
      copiedToday: todayRuns.reduce((sum, r) => sum + r.filesCopied, 0),
      today: localDayString(todayMidnight),
    };
  }, [runs, jobs, workflows]);
  const numberFormat = useMemo(() => new Intl.NumberFormat(i18n.language), [i18n.language]);

  /**
   * Review 2026-11-12 #129: what each row of the job list shows that does not
   * change with a live frame — its last run, schedule label and (Sicherung)
   * badge. Every progress frame re-renders the page; this used to be
   * recomputed per row each time (workflowToSimpleForm, cron parse and
   * describe, a scan over the runs). The live parts stay in the JSX.
   */
  const listRows = useMemo(() => {
    // Review 2026-11-12 #155: the wording of the Jobs card. Only schedules
    // were read here: an automatic job showed '—' ("never runs") and a
    // schedule parseCron cannot describe showed raw cron syntax.
    const scheduleLabelOf = (triggers: Job['triggers']): string => describeWhen(triggers, t);
    const rows = new Map<
      string,
      { lastRun: Run | undefined; scheduleLabel: string; badge: string }
    >();
    for (const job of jobs) {
      rows.set(job.id, {
        lastRun: lastRunOf(findLastRun(runs, job.id), latestByOwner.get(job.id)),
        scheduleLabel: scheduleLabelOf(job.triggers),
        badge: '',
      });
    }
    for (const wf of workflows) {
      rows.set(wf.id, {
        // I-5: a skipped row a trigger wrote mid-run never stands in for the run.
        lastRun: lastRunOf(findLastRun(runs, wf.id), latestByOwner.get(wf.id)),
        scheduleLabel: scheduleLabelOf(wf.triggers),
        badge: isSimpleBackup(wf) ? t('simpleJob.tpl.backup') : t('jobs.workflow'),
      });
    }
    return rows;
  }, [jobs, workflows, runs, latestByOwner, t]);

  const nextScheduledJobs = useMemo(() => {
    const now = new Date();
    type NextJobEntry = {
      id: string;
      name: string;
      description: string;
      nextRun: Date;
      medianDuration: number | null;
    };

    const entries: NextJobEntry[] = [];

    for (const job of jobs) {
      if (!job.enabled) continue;
      const scheduleTrigger = findScheduleTrigger(job.triggers);
      if (!scheduleTrigger) continue;
      const nextRun = getNextCronDate(scheduleTrigger.cron, now);
      if (!nextRun) continue;
      const jobRuns = runs.filter((r) => r.jobId === job.id);
      entries.push({
        id: job.id,
        name: job.name,
        description: job.description,
        nextRun,
        medianDuration: getMedianDuration(jobRuns),
      });
    }

    for (const wf of workflows) {
      if (!wf.enabled) continue;
      const scheduleTrigger = findScheduleTrigger(wf.triggers);
      if (!scheduleTrigger) continue;
      const nextRun = getNextCronDate(scheduleTrigger.cron, now);
      if (!nextRun) continue;
      const wfRuns = runs.filter((r) => r.jobId === wf.id);
      entries.push({
        id: wf.id,
        name: wf.name,
        description: wf.description,
        nextRun,
        medianDuration: getMedianDuration(wfRuns),
      });
    }

    entries.sort((a, b) => a.nextRun.getTime() - b.nextRun.getTime());
    return entries.slice(0, 3);
  }, [jobs, workflows, runs]);

  // #55: the feed shows the newest few; the 200 fetched runs still feed the
  // stats, the next-run estimate and the last-run lookups. Unbounded, the
  // feed grew to ~9000 px and pushed the Start buttons out of view.
  const recentRuns = useMemo(() => runs.slice(0, RECENT_ACTIVITY_LIMIT), [runs]);

  /** A failed "run now", shown until the user dismisses it. */
  const [runError, setRunError] = useState<string | null>(null);

  // Review 2026-11-12 #37: a start in flight disables its "Starten" — a
  // double click sent two starts and answered the second with "läuft schon".
  // Kept after a successful start until the row is seen running, or
  // START_SEEN_FALLBACK_MS — on 127.0.0.1 the reply beats a double click's
  // second click, as on the Jobs page.
  const [startingIds, setStartingIds] = useState<ReadonlySet<string>>(new Set());
  const startingRef = useRef(new Set<string>());
  const startFallbackTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const dropStarting = useCallback((id: string): void => {
    const timer = startFallbackTimers.current.get(id);
    if (timer !== undefined) clearTimeout(timer);
    startFallbackTimers.current.delete(id);
    if (!startingRef.current.delete(id)) return;
    setStartingIds(new Set(startingRef.current));
  }, []);
  useEffect(() => {
    const timers = startFallbackTimers.current;
    return (): void => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  useEffect(() => {
    for (const id of [...startingRef.current]) {
      if (
        startFallbackTimers.current.has(id) &&
        (runningJobIds.has(id) || runningWorkflowIds.has(id))
      ) {
        dropStarting(id);
      }
    }
  }, [runningJobIds, runningWorkflowIds, dropStarting]);
  const handleQuickRun = useCallback(
    async (id: string, isWorkflow: boolean) => {
      if (startingRef.current.has(id)) return;
      startingRef.current.add(id);
      setStartingIds(new Set(startingRef.current));
      try {
        if (isWorkflow) {
          await api.runWorkflow(id);
        } else {
          await api.runJob(id);
        }
        startFallbackTimers.current.set(
          id,
          setTimeout(() => dropStarting(id), START_SEEN_FALLBACK_MS),
        );
      } catch (err) {
        // NOT silent. The user pressed "run now" on a backup job; if the call
        // failed there is no run, and without a word here they walk away
        // believing one is in progress. The design-system Toast existed for
        // this from the start and was never wired up — the TODO that used to
        // sit here outlived several releases.
        setRunError(t(runStartErrorKey(err)));
        dropStarting(id);
      }
    },
    [api, t, dropStarting],
  );

  /**
   * Review 2026-11-12 #61: a paused job's row offers "Fortsetzen" instead of
   * "Starten" — a start supersedes the paused run and drops its progress.
   */
  const handleQuickResume = useCallback(
    async (id: string) => {
      try {
        await api.resumeJob(id);
      } catch (err) {
        // The row offers no "Starten" while a run is paused: a refusal whose
        // answer is "start it anew" offers that start here, as on Jobs.
        if (
          err instanceof ServiceApiError &&
          (err.code === 'JOB_CONFIG_CHANGED' || err.code === 'NO_PAUSED_RUN')
        ) {
          setRestart({ id, message: t(apiErrorKey(err)) });
          return;
        }
        setRunError(t(apiErrorKey(err)));
      }
    },
    [api, t],
  );
  /** A refused resume whose remedy is a fresh start, waiting for the yes. */
  const [restart, setRestart] = useState<{ id: string; message: string } | null>(null);

  /**
   * Review 2026-11-12 #56: runs whose Stop was sent from the running section.
   * Keyed by RUN id, so the next run of the same job starts without it.
   */
  const [stoppingRuns, setStoppingRuns] = useState<ReadonlySet<string>>(new Set());

  const handleStop = useCallback(
    async (ownerId: string, runId: string) => {
      setStoppingRuns((prev) => new Set(prev).add(runId));
      try {
        await api.cancelJob(ownerId);
      } catch (err) {
        setStoppingRuns((prev) => {
          const next = new Set(prev);
          next.delete(runId);
          return next;
        });
        // The run already ended: that is what the user wanted.
        if (err instanceof ServiceApiError && err.code === 'JOB_NOT_RUNNING') return;
        setRunError(t(apiErrorKey(err)));
      }
    },
    [api, t],
  );

  const openLogForJob = useCallback(
    (jobId: string): void => {
      const lastRun = lastRunOf(findLastRun(runs, jobId), latestByOwner.get(jobId));
      if (lastRun) {
        setLogModalRunId(lastRun.id);
        setLogModalJobName(nameMap.get(jobId) ?? '');
      }
    },
    [runs, latestByOwner, nameMap],
  );

  const openLogForRun = useCallback(
    (runId: string): void => {
      const run = findRunById(runId, runs, latestByOwner.values());
      setLogModalRunId(runId);
      setLogModalJobName(run ? (nameMap.get(run.jobId) ?? '') : '');
    },
    [runs, latestByOwner, nameMap],
  );

  // Review 2026-11-12 #97: every live frame (10 Hz) re-rendered the whole
  // page. The job list and the activity feed are built only when their own
  // inputs change — the running sets above are stable by content — so a
  // frame re-renders the running section alone. (React skips a memoised
  // element when it is the same object.)
  const jobListSection = useMemo(
    () => (
      <>
        {/* ── Jobs & Workflows ────────────────────────────────── */}
        {/* Review 2026-11-12 #55: above the activity feed, so the Start buttons
      sit near the running section and the start-error toast. */}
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
          {jobs.length === 0 && workflows.length === 0 ? (
            // The welcome at the top of the page carries the one CTA.
            <p className="sv-help-text" data-testid="dashboard-no-jobs">
              {t('emptyStates.noJobsDescription')}
            </p>
          ) : (
            <ul className="sv-dashboard-jobs" aria-label={t('dashboard.jobs')}>
              {jobs.map((job) => {
                const row = listRows.get(job.id);
                const lastJobRun = row?.lastRun;
                const lastStatus = lastJobRun?.status;
                const dotClass = lastStatus ? statusDotClass(lastStatus) : 'sv-status-dot--idle';
                const isRunning = runningJobIds.has(job.id);
                const rowStatus = isRunning ? RunStatus.Running : lastStatus;
                const isPaused = !isRunning && lastStatus === RunStatus.Paused;

                const scheduleLabel = row?.scheduleLabel ?? '\u2014';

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
                    <span className="sv-dashboard-job__name" title={job.name}>
                      {job.name}
                    </span>
                    <span className="sv-dashboard-job__schedule">{scheduleLabel}</span>
                    <span className="sv-dashboard-job__last-run">
                      {rowStatus !== undefined && <RowStatus status={rowStatus} />}
                      {formatDate(lastJobRun?.startedAt ?? null)}
                    </span>
                    {isPaused ? (
                      <button
                        type="button"
                        className="sv-btn sv-btn--primary sv-btn--sm"
                        aria-label={`${t('jobs.cardResume')}: ${job.name}`}
                        onClick={() => void handleQuickResume(job.id)}
                      >
                        {t('jobs.cardResume')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="sv-btn sv-btn--primary sv-btn--sm"
                        aria-label={`${t('dashboard.runNow')}: ${job.name}`}
                        onClick={() => void handleQuickRun(job.id, false)}
                        // #39: switched off means "no automatic runs"; a start by
                        // hand stays possible, as on the Jobs page.
                        disabled={isRunning || startingIds.has(job.id)}
                        aria-busy={startingIds.has(job.id) || undefined}
                      >
                        {t('dashboard.runNow')}
                      </button>
                    )}
                    {lastJobRun && (
                      <button
                        type="button"
                        className="sv-log-icon-btn"
                        onClick={() => openLogForJob(job.id)}
                        // Review 2026-11-12 #86: whose log, not one name for all.
                        aria-label={t('runLog.openFor', { name: job.name })}
                        title={t('runLog.openFor', { name: job.name })}
                      >
                        <svg
                          width="16"
                          height="16"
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
                    )}
                  </li>
                );
              })}
              {workflows.map((wf) => {
                // 0.10.4: a Sicherung has run rows now — `run.jobId` is its id.
                // Before, this row was hard-wired to "idle" and "—", whatever
                // its last run had done. The per-owner latest run backs up the
                // 200-run window a busy watcher job can push it out of. A
                // skipped row a trigger wrote mid-run never stands in for the
                // run (I-5), so a failure stays red and `wfRunning` stays true
                // until the run really ends.
                const row = listRows.get(wf.id);
                const lastWfRun = row?.lastRun;
                const wfRunning =
                  runningWorkflowIds.has(wf.id) || lastWfRun?.status === RunStatus.Running;
                const dotClass = wfRunning
                  ? statusDotClass(RunStatus.Running)
                  : lastWfRun
                    ? statusDotClass(lastWfRun.status)
                    : 'sv-status-dot--idle';

                const scheduleLabel = row?.scheduleLabel ?? '\u2014';

                return (
                  <li key={wf.id} className="sv-dashboard-job">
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
                    <span className="sv-dashboard-job__name" title={wf.name}>
                      {wf.name}
                      <span className="sv-dashboard-job__badge">{row?.badge}</span>
                    </span>
                    <span className="sv-dashboard-job__schedule">{scheduleLabel}</span>
                    <span className="sv-dashboard-job__last-run">
                      {wfRunning ? (
                        <RowStatus status={RunStatus.Running} />
                      ) : (
                        lastWfRun && <RowStatus status={lastWfRun.status} />
                      )}
                      {formatDate(lastWfRun?.startedAt ?? null)}
                    </span>
                    <button
                      type="button"
                      className="sv-btn sv-btn--primary sv-btn--sm"
                      aria-label={`${t('dashboard.runNow')}: ${wf.name}`}
                      onClick={() => void handleQuickRun(wf.id, true)}
                      disabled={wfRunning || startingIds.has(wf.id)}
                      aria-busy={startingIds.has(wf.id) || undefined}
                    >
                      {t('dashboard.runNow')}
                    </button>
                    {lastWfRun && (
                      <button
                        type="button"
                        className="sv-log-icon-btn"
                        onClick={() => openLogForJob(wf.id)}
                        aria-label={t('runLog.openFor', { name: wf.name })}
                        title={t('runLog.openFor', { name: wf.name })}
                      >
                        <svg
                          width="16"
                          height="16"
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
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </>
    ),
    [
      t,
      navigate,
      jobs,
      workflows,
      listRows,
      runningJobIds,
      runningWorkflowIds,
      startingIds,
      handleQuickRun,
      handleQuickResume,
      openLogForJob,
    ],
  );
  const activitySection = useMemo(
    () => (
      <>
        {/* ── Recent Activity ────────────────────────────────────── */}
        <div className="sv-section-card">
          <div className="sv-section-card__header">
            <h3 className="sv-section-card__title">{t('dashboard.recentActivity')}</h3>
            {runs.length > RECENT_ACTIVITY_LIMIT && (
              <button
                type="button"
                className="sv-btn sv-btn--sm sv-btn--secondary"
                onClick={() => navigate('logs')}
                data-testid="dashboard-full-history"
              >
                {t('dashboard.fullHistory')}
              </button>
            )}
          </div>
          <div aria-live="polite" aria-atomic="false">
            {runs.length === 0 ? (
              <p className="sv-empty">{t('dashboard.noActivity')}</p>
            ) : (
              <ul className="sv-activity-feed" aria-label={t('dashboard.recentActivity')}>
                {recentRuns.map((run) => {
                  const runName = nameMap.get(run.jobId) ?? t('common.unknown');
                  const { labelKey, className } = statusLabel(run.status);
                  const text = t(labelKey);
                  return (
                    // Review 2026-11-12 #67: the row is a list item holding two
                    // sibling buttons. As role="button" with the log button inside
                    // it, the row's Enter/Space handler swallowed the log button's
                    // keys and sent the user to the Verlauf instead of the log.
                    <li key={run.id} className="sv-activity-feed__item">
                      <button
                        type="button"
                        className="sv-activity-feed__open"
                        // #166: the Verlauf opens on this run, not on page 1.
                        onClick={() => navigate('logs', { runId: run.id })}
                        // Review 2026-11-12 #86: with the date — ten nights of one
                        // job used to sound the same.
                        aria-label={`${runName} — ${text} — ${formatDate(run.startedAt)}`}
                      >
                        <span
                          className={`sv-activity-feed__status ${className}`}
                          aria-hidden="true"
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
                        <span className="sv-activity-feed__name" title={runName}>
                          {runName}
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
                      </button>
                      <button
                        type="button"
                        className="sv-log-icon-btn"
                        onClick={() => openLogForRun(run.id)}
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
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </>
    ),
    [t, navigate, runs, recentRuns, nameMap, openLogForRun],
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
          message={unavailableMessage(error)}
          onRetry={() => void loadData()}
          retryLabel={t('common.retry')}
        />
      </section>
    );
  }

  return (
    <section className="sv-page sv-page--dashboard" data-testid="page-dashboard">
      {/* A failed "run now" is announced, never swallowed. `Toast` renders
          role="alert" + aria-live="assertive", so a screen reader hears it
          without the focus moving. */}
      {runError !== null && (
        <div className="sv-page-toast" data-testid="dashboard-run-error">
          <Toast
            message={runError}
            type="error"
            onClose={() => setRunError(null)}
            closeLabel={t('common.close')}
          />
        </div>
      )}
      {restart !== null && (
        <ConfirmDialog
          title={t('jobs.paused')}
          message={restart.message}
          confirmLabel={t('jobs.cardRestart')}
          cancelLabel={t('common.cancel')}
          onConfirm={() => {
            const { id } = restart;
            setRestart(null);
            void handleQuickRun(id, false);
          }}
          onCancel={() => setRestart(null)}
        />
      )}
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
      {runningCount > 0 && (
        <div id="sv-running-section" className="sv-section-card sv-section-card--running">
          <div className="sv-section-card__header">
            <h3 className="sv-section-card__title">
              <span
                className="sv-status-dot__indicator sv-status-dot--running"
                aria-hidden="true"
              />
              {t('dashboard.runningJobs')}
            </h3>
          </div>
          <RunningAnnouncer count={runningCount} stalledNames={Object.values(attention)} />
          <table className="sv-running-table">
            <caption className="sv-sr-only">{t('dashboard.runningJobs')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('dashboard.colJob')}</th>
                <th scope="col">{t('dashboard.colPhase')}</th>
                <th scope="col">{t('dashboard.colNow')}</th>
                <th scope="col">{t('dashboard.colAvg')}</th>
                <th scope="col">{t('dashboard.colProgress')}</th>
                <th scope="col">
                  <span className="sv-sr-only">{t('dashboard.colActions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {Array.from(jobProgress.values()).map((progress) => {
                const run = findRunById(progress.runId, runs, latestByOwner.values());
                const name = (run && nameMap.get(run.jobId)) ?? t('common.unknown');
                return (
                  <SyncRunningRow
                    key={progress.runId}
                    name={name}
                    progress={progress}
                    onAttention={reportAttention}
                    // #56: until the run row is loaded the job is unknown —
                    // the button stays disabled rather than guess.
                    onStop={run ? (): void => void handleStop(run.jobId, run.id) : undefined}
                    stopping={stoppingRuns.has(progress.runId)}
                  />
                );
              })}
              {pendingJobRuns.map((run) => (
                <PreparingRunRow
                  key={run.id}
                  id={run.id}
                  name={nameMap.get(run.jobId) ?? t('common.unknown')}
                  onStop={() => void handleStop(run.jobId, run.id)}
                  stopping={stoppingRuns.has(run.id)}
                />
              ))}
              {runningWorkflows.map(({ wf, run }) => {
                const row = runs.find((r) => r.id === run.runId);
                return (
                  <WorkflowRunningRow
                    key={run.runId}
                    workflow={wf}
                    run={run}
                    // Ø from the run row's start, like the job card; the
                    // tracker's own clock only starts when the renderer joined.
                    startedAt={row?.startedAt ?? run.startedAt}
                    onAttention={reportAttention}
                    // #46: Stop accepted, the run ends at the next unit boundary.
                    cancelling={row?.status === RunStatus.Cancelled || stoppingRuns.has(run.runId)}
                    onStop={() => void handleStop(wf.id, run.runId)}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Onboarding CTA when no jobs or workflows exist — at the top, and the
          only "Neuer Job" button on an empty install (review 2026-11-12 #99:
          it sat under the log console, below a second empty state with the
          same button). */}
      {jobs.length === 0 && workflows.length === 0 && (
        <EmptyState
          icon={'\uD83D\uDE80'}
          title={t('emptyStates.onboardingTitle')}
          description={t('emptyStates.onboardingDescription')}
          actionLabel={t('jobs.newJob')}
          onAction={() => navigate('job-editor')}
        />
      )}

      {/* ── Stats Cards ────────────────────────────────────────── */}
      <div className="sv-stats-grid" role="list" aria-label={t('dashboard.stats')}>
        <StatsCard
          label={t('dashboard.enabledJobs')}
          value={String(activeJobs)}
          iconColor="blue"
          onClick={() => navigate('jobs', { filter: 'active' })}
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
          label={t('dashboard.runningNow')}
          value={String(runningCount)}
          iconColor="purple"
          onClick={() => {
            if (runningCount > 0) {
              document
                .getElementById('sv-running-section')
                ?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'start' });
            } else {
              navigate('jobs');
            }
          }}
          icon={
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <circle cx="10" cy="10" r="7.25" stroke="currentColor" strokeWidth="1.5" />
              <path d="M8.5 7v6l4.5-3-4.5-3z" fill="currentColor" />
            </svg>
          }
        />
        <StatsCard
          label={t('dashboard.lastRun')}
          value={lastRun ? formatDate(lastRun.startedAt) : t('dashboard.neverRun')}
          detail={
            lastRun ? (
              <>
                <RowStatus status={lastRun.status} />
                {/* Review 2026-11-12 #147: cut off with an ellipsis, the full
                    name as a tooltip. */}
                <span
                  className="sv-stats-card__detail-text"
                  title={nameMap.get(lastRun.jobId) ?? t('common.unknown')}
                >
                  {nameMap.get(lastRun.jobId) ?? t('common.unknown')}
                </span>
              </>
            ) : undefined
          }
          onClick={lastRun ? (): void => openLogForRun(lastRun.id) : undefined}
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
          value={numberFormat.format(problemsToday)}
          iconColor="amber"
          onClick={() => navigate('logs', { status: 'problems', from: today })}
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
          label={t('dashboard.copiedToday')}
          value={numberFormat.format(copiedToday)}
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

      {/* ── Next Scheduled Jobs ──────────────────────────────── */}
      {nextScheduledJobs.length > 0 && (
        <div className="sv-section-card">
          <div className="sv-section-card__header">
            <h3 className="sv-section-card__title">{t('nextJobs.title')}</h3>
          </div>
          <div className="sv-next-jobs">
            {nextScheduledJobs.map((entry) => {
              // #129: the shared formatter, not a new one per entry and render.
              const timeStr = formatTime(entry.nextRun);
              // #95: the whole phrase in the UI language ("in 1 Tag", not
              // "in 1 Tage"; not "in 5 Min" in English).
              const relativeStr = formatRelativeFromNow(
                entry.nextRun.getTime() - Date.now(),
                i18n.language,
              );

              const durationStr =
                entry.medianDuration !== null
                  ? t('nextJobs.estimatedDuration', {
                      duration: formatEstimatedDuration(entry.medianDuration),
                    })
                  : t('nextJobs.noEstimate');

              return (
                <div key={entry.id} className="sv-next-job-card">
                  <span className="sv-next-job-card__name" title={entry.name}>
                    {entry.name}
                  </span>
                  {entry.description && (
                    <span className="sv-next-job-card__desc" title={entry.description}>
                      {entry.description}
                    </span>
                  )}
                  <div className="sv-next-job-card__meta">
                    <span className="sv-next-job-card__time">
                      {timeStr} ({relativeStr})
                    </span>
                    <span className="sv-next-job-card__duration">{durationStr}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {jobListSection}

      {activitySection}

      {/* ── Log Console ──────────────────────────────────────── */}
      <LogConsole names={nameMap} />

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

// ---------------------------------------------------------------------------
// Row status sub-component
// ---------------------------------------------------------------------------

/**
 * Review 2026-11-12 #61: the last result in words beside the dot, which is
 * colour only (and hidden from screen readers).
 */
function RowStatus({ status }: { status: RunStatus }): React.JSX.Element {
  const { t } = useTranslation();
  return (
    <span className={`sv-dashboard-job__status sv-dashboard-job__status--${status}`}>
      <span aria-hidden="true">{runStatusIcon(status)}</span>
      <span>{t(runStatusLabelKey(status))}</span>
    </span>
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
  /** 0.10.4: a card that leads somewhere is a real button (keyboard, focus ring). */
  onClick?: () => void;
  /** A second, smaller line under the label (#62: the last run's job and result). */
  detail?: React.ReactNode;
}

function StatsCard({
  label,
  value,
  icon,
  iconColor,
  onClick,
  detail,
}: StatsCardProps): React.JSX.Element {
  const body = (
    <>
      <div
        className={`sv-stats-card__icon-wrap sv-stats-card__icon-wrap--${iconColor}`}
        aria-hidden="true"
      >
        {icon}
      </div>
      <div className="sv-stats-card__content">
        <span className="sv-stats-card__value">{value}</span>
        <span className="sv-stats-card__label">{label}</span>
        {detail !== undefined && <span className="sv-stats-card__detail">{detail}</span>}
      </div>
    </>
  );
  return (
    <div className="sv-stats-card" role="listitem">
      {onClick ? (
        <button type="button" className="sv-stats-card__button" onClick={onClick}>
          {body}
        </button>
      ) : (
        body
      )}
    </div>
  );
}
