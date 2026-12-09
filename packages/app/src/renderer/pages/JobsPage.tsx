// ---------------------------------------------------------------------------
// SyncVault — Jobs Page (Card Grid)
// ---------------------------------------------------------------------------
// Displays: toolbar (search, filter, "New Job"), job card grid with
// live workflow monitoring, empty state, AI assistant panel.
// ---------------------------------------------------------------------------

import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Job, Run, SyncProgress, Workflow } from '@syncvault/core';
import { RunStatus } from '@syncvault/core';
import { ServiceApiError, useServiceApi } from '../hooks/useServiceApi.js';
import { useServiceUnavailableMessage } from '../hooks/useServiceUnavailableMessage.js';
import { useNavigation } from '../context/NavigationContext.js';
import { currentRunForWorkflow } from '../hooks/useWorkflowProgress.js';
import { useServiceEvents, useWebSocket } from '../hooks/useWebSocket.js';
import { noteAnnouncedRun, pruneAnnouncedRuns } from './announced-runs.js';
import { useRunListRefresh } from '../hooks/useEventRefresh.js';
import { useNewestLoad } from '../hooks/useNewestLoad.js';
import { useRetryLoadOnConnect } from '../hooks/useRetryLoadOnConnect.js';
import { Toast } from '../components/ui/Toast.js';
import { EmptyState } from '../components/ui/EmptyState.js';
import { ErrorState } from '../components/ui/ErrorState.js';
import { JobCard } from '../components/JobCard.js';
import type { DisplayJob } from '../components/JobCard.js';
import type { BackupHistoryApi } from '../components/BackupHistoryList.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { RunLogModal } from '../components/RunLogModal.js';
import { PageSkeleton } from '../components/PageSkeleton.js';
import { parseCron, getNextCronDate } from '../utils/cron-utils.js';
import type { Frequency } from '../utils/cron-utils.js';
import { findRunById, lastRunOf } from '../utils/run-utils.js';
import { reuseUnchanged } from '../utils/reuse-unchanged.js';
import { jobTypeLabelKey } from '../utils/job-type-label.js';
import { scrollBehavior } from '../utils/reduced-motion.js';
import { START_SEEN_FALLBACK_MS, runStartErrorKey } from '../utils/run-start-error.js';
import { apiErrorKey } from '../utils/api-error-key.js';
import { isSimpleBackup } from './simple-job-mapping.js';
import { getScheduleCron, findScheduleTrigger } from '../utils/trigger-utils.js';
import type { TFunction } from 'i18next';

// Lazy-loaded — only fetched when the user opens the AI chat panel
const AiJobChatPanel = lazy(() =>
  import('../components/AiJobChat/AiJobChatPanel.js').then((m) => ({
    default: m.AiJobChatPanel,
  })),
);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type SortKey = 'name' | 'type' | 'status' | 'lastRun' | 'schedule';

export { START_SEEN_FALLBACK_MS };

/**
 * Review 2026-11-12 #132: "Status" ascending lists what needs attention first.
 * A job that never ran sorts last.
 */
const STATUS_SORT_RANK: Readonly<Record<RunStatus, number>> = {
  [RunStatus.Error]: 0,
  [RunStatus.Warning]: 1,
  [RunStatus.Running]: 2,
  [RunStatus.Paused]: 3,
  [RunStatus.Cancelled]: 4,
  [RunStatus.Skipped]: 5,
  [RunStatus.Success]: 6,
};
const NEVER_RUN_RANK = 7;

function statusSortRank(run: Run | undefined): number {
  return run === undefined ? NEVER_RUN_RANK : STATUS_SORT_RANK[run.status];
}
type SortDir = 'asc' | 'desc';

/**
 * Review 2026-11-12 #99: one card object per job/workflow object — with the
 * rows a reload left unchanged (reuseUnchanged), the memoised card skips.
 */
const displayCache = new WeakMap<Job | Workflow, DisplayJob>();

function workflowToDisplay(w: Workflow): DisplayJob {
  let display = displayCache.get(w);
  if (display === undefined) {
    display = {
      id: w.id,
      name: w.name,
      description: w.description,
      type: 'workflow',
      enabled: w.enabled,
      _workflow: w,
    };
    displayCache.set(w, display);
  }
  return display;
}

function jobToDisplay(j: Job): DisplayJob {
  let display = displayCache.get(j);
  if (display === undefined) {
    display = {
      id: j.id,
      name: j.name,
      description: j.description,
      type: j.type,
      enabled: j.enabled,
      _job: j,
    };
    displayCache.set(j, display);
  }
  return display;
}

// ---------------------------------------------------------------------------
// Schedule grouping helpers
// ---------------------------------------------------------------------------

type ScheduleGroup = Frequency | 'manual';

const SCHEDULE_GROUP_ORDER: ScheduleGroup[] = [
  'secondly',
  'minutely',
  'hourly',
  'daily',
  'weekly',
  'monthly',
  'manual',
];

const FREQUENCY_RANK: Record<Frequency, number> = {
  secondly: 0,
  minutely: 1,
  hourly: 2,
  daily: 3,
  weekly: 4,
  monthly: 5,
};

function getScheduleGroup(triggers: Job['triggers']): ScheduleGroup {
  let bestGroup: ScheduleGroup = 'manual';
  let bestRank = Infinity;
  for (const tr of triggers) {
    const cron = getScheduleCron(tr);
    if (!cron) continue;
    const parsed = parseCron(cron);
    if (!parsed) continue;
    const rank = FREQUENCY_RANK[parsed.frequency];
    if (rank < bestRank) {
      bestRank = rank;
      bestGroup = parsed.frequency;
    }
  }
  return bestGroup;
}

function getScheduleGroupLabel(group: ScheduleGroup, t: TFunction): string {
  const key = `schedule.group${group.charAt(0).toUpperCase() + group.slice(1)}`;
  return t(key);
}

/** The service's answer to Stop / Pause for a run that already ended (409). */
function isNotRunning(err: unknown): boolean {
  return err instanceof ServiceApiError && err.code === 'JOB_NOT_RUNNING';
}

function getTriggersFromDisplay(dj: DisplayJob): Job['triggers'] {
  if (dj._workflow) return dj._workflow.triggers;
  if (dj._job) return dj._job.triggers;
  return [];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

type FilterMode = 'all' | 'active' | 'disabled';

export function JobsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation();
  // Review 2026-11-12 #99: the words for "not reachable" depend on the mode.
  const unavailableMessage = useServiceUnavailableMessage();
  const api = useServiceApi();
  // Review 2026-11-12 (2) #168: one stable object, so the cards stay memoized.
  const backupHistoryApi = useMemo<BackupHistoryApi>(
    (): BackupHistoryApi => ({
      listBackups: (id) => api.fetchWorkflowBackups(id),
      verifyBackup: (id, artifactId) => api.verifyWorkflowBackup(id, artifactId),
    }),
    [api],
  );
  const { navigate, params } = useNavigation();
  // v0.3.0: pull jobProgress from the WebSocket hook so every JobCard
  // gets live byte / speed / current-file updates, not just the
  // Dashboard card. Key is runId — we resolve to job via `runs` (or the
  // job:started announcement) when rendering. APP-18: workflow step progress
  // is tracked in the provider, so leaving the page does not lose it.
  const { jobProgress, workflowRuns } = useWebSocket();

  /**
   * APP-6: runId → jobId learned from `job:started`. `job:progress` carries
   * only the runId, and the run list is fetched asynchronously — without this
   * the card of a just-started job showed no running state until the refetch
   * landed (and before APP-6, the run list was never refetched at all).
   */
  const [announcedRuns, setAnnouncedRuns] = useState<ReadonlyMap<string, string>>(() => new Map());

  // -- State ----------------------------------------------------------------

  const [jobs, setJobs] = useState<Job[]>([]);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [latestRuns, setLatestRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  // 0.10.4: the dashboard's "Aktivierte Jobs" card opens this page filtered.
  const [filter, setFilter] = useState<FilterMode>(
    params['filter'] === 'active' ? 'active' : 'all',
  );
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [showAiChat, setShowAiChat] = useState(false);

  // Review 2026-11-12 #120: the editors come back here after a save with the
  // saved entity's id and name. Said once (politely), and the focus moves to
  // its card once the list is there — never again on a later refresh.
  const savedId = params['saved'];
  const [savedName, setSavedName] = useState<string | null>(() =>
    savedId ? (params['savedName'] ?? '') : null,
  );
  const savedFocusDoneRef = useRef(!savedId);
  const pageRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  // -- Confirm dialog state -------------------------------------------------

  const [confirmDialog, setConfirmDialog] = useState<{
    name: string;
    /**
     * A delete also deletes the restore copies (Undo entries) of the deleted
     * job or workflow — `SyncEngineService.deleteJob` / `deleteWorkflow`.
     * Since #46 a workflow writes them too (Review 2026-11-12 #38); a pure
     * Sicherung rarely has any, so its text says "any".
     */
    messageKey: 'jobs.confirmDelete' | 'jobs.confirmDeleteWorkflow' | 'jobs.confirmDeleteBackup';
    onConfirm: () => void;
  } | null>(null);
  const [errorDialog, setErrorDialog] = useState<string | null>(null);
  /** APP-7: a failed "start", shown until dismissed. */
  const [runError, setRunError] = useState<string | null>(null);
  /**
   * APP-7: ids whose start request is in flight (button disabled). #37: kept
   * until the card is seen running, or {@link START_SEEN_FALLBACK_MS}.
   */
  const [startingIds, setStartingIds] = useState<ReadonlySet<string>>(new Set());
  const startFallbackTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = startFallbackTimers.current;
    return (): void => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  /**
   * Review 2026-11-12 #46: ids whose Stop was sent and whose run has not ended
   * yet. The card says "being cancelled" and Stop is disabled meanwhile.
   */
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(new Set());
  /**
   * Review 2026-11-12 #84: ids whose Pause was accepted and whose run has not
   * paused yet (it pauses after the file in hand).
   */
  const [pausingIds, setPausingIds] = useState<ReadonlySet<string>>(new Set());
  /**
   * #84: Resume was refused because the job's folders changed since the
   * pause — the dialog offers to start the job fresh.
   */
  const [restartDialogJobId, setRestartDialogJobId] = useState<string | null>(null);
  /** #57: the run log opened from a card. */
  const [logModal, setLogModal] = useState<{ runId: string; jobName: string } | null>(null);

  // -- Data fetching --------------------------------------------------------

  /** True once a load succeeded — later loads are silent background refreshes. */
  const loadedRef = useRef(false);

  /** Resolves false when the load failed (the event refresh retries it). */
  const loadData = useNewestLoad(
    useCallback(
      async (isCurrent: () => boolean): Promise<boolean> => {
        // APP-14 pattern: the full-page spinner only on the first load; an
        // event-driven refresh must not unmount the grid (focus, expanded cards).
        if (!loadedRef.current) setLoading(true);
        try {
          const [fetchedJobs, fetchedRuns, fetchedWorkflows, fetchedLatest] = await Promise.all([
            api.fetchJobs(),
            api.fetchRuns({ limit: 100 }),
            api.fetchWorkflows(),
            api.fetchLatestRuns(),
          ]);
          // Superseded: the newer load's outcome is reported (useNewestLoad).
          if (!isCurrent()) return true;
          // #99: an unchanged row keeps its object, so its card skips the render.
          setJobs((prev) => reuseUnchanged(prev, fetchedJobs));
          setWorkflows((prev) => reuseUnchanged(prev, fetchedWorkflows));
          setRuns((prev) => reuseUnchanged(prev, fetchedRuns));
          // #118: forget the runs the list shows ended, keep the map bounded.
          setAnnouncedRuns((prev) => pruneAnnouncedRuns(prev, fetchedRuns));
          setLatestRuns((prev) => reuseUnchanged(prev, fetchedLatest));
          setError(null);
          loadedRef.current = true;
          return true;
        } catch {
          if (!isCurrent()) return true;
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

  // APP-6: the run list was fetched once on mount and never again, so a card
  // never showed a run starting, finishing or failing. Refresh on the same
  // events as the Dashboard.
  useServiceEvents((event) => {
    // Only run events: a progress frame must not even queue a state update.
    if (event.type.startsWith('job:') && event.type !== 'job:progress') {
      setAnnouncedRuns((prev) => noteAnnouncedRun(prev, event));
    }
  });
  // #58: one reload for the events of one moment, retried when it fails.
  useRunListRefresh(loadData);

  // -- Derived: last run per job --------------------------------------------

  const lastRunByJob = useMemo(() => {
    const map = new Map<string, Run>();
    // The per-owner latest run backs up the newest-100 window, which a busy
    // watcher job can push a nightly Sicherung's failed run out of (0.10.4).
    // `lastRunOf`: a newer skipped row never hides the real run (I-5).
    for (const run of [...runs, ...latestRuns]) {
      const last = lastRunOf(map.get(run.jobId), run);
      if (last) map.set(run.jobId, last);
    }
    return map;
  }, [runs, latestRuns]);

  // v0.3.0: jobId → live SyncProgress map, built from the WebSocket
  // jobProgress stream. jobProgress is keyed by runId; we resolve each
  // runId back to its jobId via `runs` so the JobCard render can look
  // up its live progress without an O(n) scan per card.
  const liveProgressByJob = useMemo(() => {
    const map = new Map<string, SyncProgress>();
    for (const progress of jobProgress.values()) {
      // #88: the per-owner latest run backs up the newest-100 window.
      const jobId =
        findRunById(progress.runId, runs, latestRuns)?.jobId ?? announcedRuns.get(progress.runId);
      if (jobId) map.set(jobId, progress);
    }
    return map;
  }, [jobProgress, runs, latestRuns, announcedRuns]);

  // #46: a card whose run ended is no longer "being cancelled". The same
  // test as JobCard's `isRunning`, so the two cannot disagree.
  useEffect(() => {
    setStoppingIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set(
        [...prev].filter(
          (id) =>
            liveProgressByJob.has(id) ||
            (currentRunForWorkflow(workflowRuns, id)?.isRunning ??
              lastRunByJob.get(id)?.status === RunStatus.Running),
        ),
      );
      return next.size === prev.size ? prev : next;
    });
    // #37: a start is no longer pending once its card is seen running.
    setStartingIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set(
        [...prev].filter(
          (id) =>
            !(
              liveProgressByJob.has(id) ||
              (currentRunForWorkflow(workflowRuns, id)?.isRunning ??
                lastRunByJob.get(id)?.status === RunStatus.Running)
            ),
        ),
      );
      return next.size === prev.size ? prev : next;
    });
    // #84: the same for a pending pause — a paused run is no longer running.
    setPausingIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set(
        [...prev].filter(
          (id) => liveProgressByJob.has(id) || lastRunByJob.get(id)?.status === RunStatus.Running,
        ),
      );
      return next.size === prev.size ? prev : next;
    });
  }, [liveProgressByJob, workflowRuns, lastRunByJob]);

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
        // Review 2026-11-12 #132: by the label the card shows, in the UI
        // language, and by meaning — not by English tokens.
        case 'type':
          cmp = t(jobTypeLabelKey(String(a.type)), String(a.type)).localeCompare(
            t(jobTypeLabelKey(String(b.type)), String(b.type)),
            i18n.language,
          );
          break;
        case 'status':
          cmp = statusSortRank(lastRunByJob.get(a.id)) - statusSortRank(lastRunByJob.get(b.id));
          break;
        case 'lastRun': {
          const tA = lastRunByJob.get(a.id)?.startedAt ?? 0;
          const tB = lastRunByJob.get(b.id)?.startedAt ?? 0;
          cmp = tA - tB;
          break;
        }
      }
      // Equal keys keep a stable, readable order: by name.
      if (cmp === 0 && sortKey !== 'name') cmp = a.name.localeCompare(b.name);
      return sortDir === 'asc' ? cmp : -cmp;
    });

    return result;
  }, [jobs, workflows, searchQuery, filter, sortKey, sortDir, lastRunByJob, t, i18n.language]);

  // -- Schedule grouping (for "Nach Zeit" sort) ------------------------------

  const groupedJobs = useMemo(() => {
    if (sortKey !== 'schedule') return null;

    const groups = new Map<ScheduleGroup, DisplayJob[]>();
    for (const job of filteredJobs) {
      const triggers = getTriggersFromDisplay(job);
      const group = getScheduleGroup(triggers);
      const arr = groups.get(group) ?? [];
      arr.push(job);
      groups.set(group, arr);
    }

    // Review 2026-11-12 #117: each job's next run once, all from one "now" —
    // the comparator used to parse both crons on every comparison, each with
    // its own clock. No schedule sorts last.
    const now = new Date();
    const nextRun = new Map<string, number>();
    for (const job of filteredJobs) {
      const sched = findScheduleTrigger(getTriggersFromDisplay(job));
      nextRun.set(
        job.id,
        sched ? (getNextCronDate(sched.cron, now)?.getTime() ?? Infinity) : Infinity,
      );
    }
    for (const [, jobsInGroup] of groups) {
      jobsInGroup.sort((a, b) => (nextRun.get(a.id) ?? Infinity) - (nextRun.get(b.id) ?? Infinity));
    }

    return SCHEDULE_GROUP_ORDER.filter((g) => groups.has(g)).map((g) => ({
      group: g,
      jobs: groups.get(g)!,
    }));
  }, [sortKey, filteredJobs]);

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

  const executeDeleteJob = useCallback(
    async (job: Job) => {
      try {
        await api.deleteJob(job.id);
        setJobs((prev) => prev.filter((j) => j.id !== job.id));
      } catch (err: unknown) {
        // #54: a sentence for the service's code, never its raw JSON body.
        setErrorDialog(
          t('jobs.deleteFailed', { name: job.name, error: t(apiErrorKey(err, 'delete')) }),
        );
      }
    },
    [api, t],
  );

  const handleDelete = useCallback(
    (job: Job) => {
      setConfirmDialog({
        name: job.name,
        messageKey: 'jobs.confirmDelete',
        onConfirm: () => {
          setConfirmDialog(null);
          void executeDeleteJob(job);
        },
      });
    },
    [executeDeleteJob],
  );

  const executeDeleteWorkflow = useCallback(
    async (workflow: Workflow) => {
      try {
        await api.deleteWorkflow(workflow.id);
        setWorkflows((prev) => prev.filter((w) => w.id !== workflow.id));
      } catch (err: unknown) {
        setErrorDialog(
          t('jobs.deleteFailed', { name: workflow.name, error: t(apiErrorKey(err, 'delete')) }),
        );
      }
    },
    [api, t],
  );

  const handleDeleteWorkflow = useCallback(
    (workflow: Workflow) => {
      setConfirmDialog({
        name: workflow.name,
        // Review 2026-11-12 #60: a Sicherung's archives stay in its folder,
        // no longer listed or pruned — the confirmation says so.
        messageKey: isSimpleBackup(workflow)
          ? 'jobs.confirmDeleteBackup'
          : 'jobs.confirmDeleteWorkflow',
        onConfirm: () => {
          setConfirmDialog(null);
          void executeDeleteWorkflow(workflow);
        },
      });
    },
    [executeDeleteWorkflow],
  );

  // -- Card action handlers -------------------------------------------------

  const dropStarting = useCallback((id: string): void => {
    setStartingIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const handleStart = useCallback(
    async (id: string, isWorkflow: boolean) => {
      setStartingIds((prev) => new Set(prev).add(id));
      const pending = startFallbackTimers.current.get(id);
      if (pending !== undefined) clearTimeout(pending);
      try {
        if (isWorkflow) await api.runWorkflow(id);
        else await api.runJob(id);
        // Review 2026-11-12 #37: still "starting" until the card is seen
        // running (pruned below) or the fallback passes — the Stop that
        // replaces Start must not catch the second click of a double click.
        startFallbackTimers.current.set(
          id,
          setTimeout(() => {
            startFallbackTimers.current.delete(id);
            dropStarting(id);
          }, START_SEEN_FALLBACK_MS),
        );
      } catch (err) {
        // APP-7: NOT silent — the user pressed "start" on a backup; without
        // a word they walk away believing it runs.
        setRunError(t(runStartErrorKey(err)));
        dropStarting(id);
      }
    },
    [api, t, dropStarting],
  );

  // APP-27 / review 2026-11-12 #10: the card's preview opens the read-only
  // Compare view, built by GET /api/jobs/:id/compare.
  const handlePreview = useCallback(
    (jobId: string) => navigate('compare-view', { jobId }),
    [navigate],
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

  const handlePause = useCallback(
    async (jobId: string) => {
      try {
        await api.pauseJob(jobId);
        // #84: the run pauses after the file in hand — say so meanwhile.
        setPausingIds((prev) => new Set(prev).add(jobId));
        void loadData();
      } catch (err: unknown) {
        // #43: the run already ended — the card was stale, not the click wrong.
        if (isNotRunning(err)) {
          void loadData();
          return;
        }
        setErrorDialog(t(apiErrorKey(err)));
        void loadData();
      }
    },
    [api, loadData, t],
  );

  const handleResume = useCallback(
    async (jobId: string) => {
      try {
        await api.resumeJob(jobId);
        void loadData();
      } catch (err: unknown) {
        // #84: the folders changed since the pause — the paused run cannot
        // continue, but a fresh start can. Offer it right there.
        if (err instanceof ServiceApiError && err.code === 'JOB_CONFIG_CHANGED') {
          setRestartDialogJobId(jobId);
        } else {
          setErrorDialog(t(apiErrorKey(err)));
        }
        void loadData();
      }
    },
    [api, loadData, t],
  );

  const handleShowLog = useCallback((runId: string, jobName: string) => {
    setLogModal({ runId, jobName });
  }, []);

  // FUNC-S-54: cancel a running job from the Jobs grid. Both jobs and
  // workflows go through the same `POST /jobs/:id/cancel` endpoint — NOT
  // because workflows run through the job runner (they do not; they run
  // through `WorkflowExecutor`) but because `SyncEngineService.cancelJob`
  // looks the id up in one `runningJobs` map that holds both kinds and
  // branches on the entry's `kind`. Until v0.9 workflows were never put in
  // that map, so this call threw "is not running" for every Sicherung while
  // the button was still shown — the comment that used to sit here asserted
  // the opposite and was the reason nobody looked. Reload afterwards so the
  // card status updates.
  const handleStop = useCallback(
    async (id: string, _isWorkflow: boolean) => {
      setStoppingIds((prev) => new Set(prev).add(id));
      try {
        await api.cancelJob(id);
        void loadData();
      } catch (err: unknown) {
        setStoppingIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
        // #43: the run already ended (e.g. while the connection was away):
        // the card was stale. Show what is true now instead of an error.
        if (isNotRunning(err)) {
          void loadData();
          return;
        }
        setErrorDialog(t(apiErrorKey(err)));
        void loadData();
      }
    },
    [api, loadData, t],
  );

  // Review 2026-11-12 #39: switch a job or Sicherung off (no automatic runs)
  // or on. Only `enabled` is sent; the service re-arms or drops its triggers.
  const handleToggleEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      try {
        if (workflows.some((w) => w.id === id)) {
          await api.updateWorkflow(id, { enabled });
        } else {
          await api.updateJob(id, { enabled });
        }
        // Round 3, T2: the folders the service cannot reach are listed for
        // switched-on entries only — one switched on now is checked now.
        if (enabled) void window.syncvault?.service?.recheckUnreachableFolders?.();
      } catch (err: unknown) {
        setErrorDialog(t(apiErrorKey(err)));
      }
      void loadData();
    },
    [api, workflows, loadData, t],
  );

  // Field feedback 2026-12 (WP6): the card's confirmed "keep N backups" fix.
  const handleLimitBackups = useCallback(
    async (id: string, patch: Pick<Workflow, 'steps' | 'edges'>) => {
      try {
        await api.updateWorkflow(id, patch);
      } catch (err: unknown) {
        setErrorDialog(t(apiErrorKey(err)));
      }
      void loadData();
    },
    [api, loadData, t],
  );

  // -- Find matching workflow run progress ----------------------------------

  // W2-16: the NEWEST run, not the first match. `workflowRuns` is keyed by run
  // id and keeps every run of the session, so scanning for the first match
  // returned the OLDEST — a finished run with `isRunning: false` — from the
  // second run onwards, and the card of a running Sicherung showed no progress
  // and no Stop button.
  const getRunProgress = useCallback(
    (jobId: string) => currentRunForWorkflow(workflowRuns, jobId),
    [workflowRuns],
  );

  // -- Render: loading / error ----------------------------------------------

  useEffect(() => {
    if (savedFocusDoneRef.current || loading || !savedId) return;
    savedFocusDoneRef.current = true;
    const card = [...(pageRef.current?.querySelectorAll<HTMLElement>('[data-job-id]') ?? [])].find(
      (el) => el.dataset['jobId'] === savedId,
    );
    if (!card) {
      // Hidden by a filter or not listed yet: the page title instead.
      titleRef.current?.focus();
      return;
    }
    card.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() });
    const toggle = card.querySelector<HTMLElement>('button.sv-job-card__toggle');
    (toggle ?? card).focus();
  }, [loading, savedId, filteredJobs]);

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
          message={unavailableMessage(error)}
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
    { key: 'schedule', label: t('schedule.sortBySchedule') },
  ];

  // -- Render: main content -------------------------------------------------

  const hasAnyJobs = jobs.length + workflows.length > 0;

  return (
    <section className="sv-page sv-page--jobs" data-testid="page-jobs" ref={pageRef}>
      {savedName !== null && (
        <div className="sv-page-toast" data-testid="jobs-saved">
          <Toast
            message={t('jobs.savedToast', { name: savedName })}
            type="success"
            politeness="polite"
            onClose={() => setSavedName(null)}
            closeLabel={t('common.close')}
          />
        </div>
      )}
      {runError !== null && (
        <div className="sv-page-toast" data-testid="jobs-run-error">
          <Toast
            message={runError}
            type="error"
            onClose={() => setRunError(null)}
            closeLabel={t('common.close')}
          />
        </div>
      )}
      {/* Page header */}
      <div className="sv-page-header">
        <div>
          <h2 className="sv-page__title" ref={titleRef} tabIndex={-1}>
            {t('jobs.title')}
          </h2>
          <p className="sv-page__subtitle">{t('jobs.subtitle', { count: filteredJobs.length })}</p>
        </div>
        <button
          type="button"
          className="sv-btn sv-btn--primary"
          data-testid="jobs-new-btn"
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
        <div className="sv-toolbar__sort" role="group" aria-label={t('jobs.sort')}>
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

      {/* Empty state — #93: "no jobs yet" only when there are neither jobs
          nor Sicherungen; otherwise the search or filter found nothing. */}
      {filteredJobs.length === 0 ? (
        <EmptyState
          icon={!hasAnyJobs ? '\uD83D\uDCC1' : '\uD83D\uDD0D'}
          title={!hasAnyJobs ? t('emptyStates.noJobsTitle') : t('emptyStates.noResultsTitle')}
          description={
            !hasAnyJobs
              ? t('emptyStates.noJobsDescription')
              : searchQuery.trim()
                ? t('emptyStates.noResultsDescription')
                : // Review 2026-11-12 #121: no search — the filter found nothing.
                  t('emptyStates.noJobsFilteredDescription', {
                    filter: t(filter === 'disabled' ? 'jobs.filterDisabled' : 'jobs.filterActive'),
                  })
          }
          actionLabel={!hasAnyJobs ? t('jobs.newJob') : t('emptyStates.noLogsFilteredAction')}
          onAction={
            !hasAnyJobs
              ? (): void => navigate('job-editor')
              : (): void => {
                  setSearchQuery('');
                  setFilter('all');
                }
          }
        />
      ) : sortKey === 'schedule' && groupedJobs ? (
        /* Grouped schedule view */
        <div className="sv-schedule-groups" role="list" aria-label={t('jobs.title')}>
          {groupedJobs.map(({ group, jobs: groupJobs }) => (
            <div key={group} className="sv-schedule-group" role="listitem">
              <div className="sv-schedule-group__header">
                <h3 className="sv-schedule-group__title">{getScheduleGroupLabel(group, t)}</h3>
                <span className="sv-schedule-group__count">
                  ({t('schedule.jobCount', { count: groupJobs.length })})
                </span>
              </div>
              <div className="sv-schedule-group__jobs">
                {groupJobs.map((job) => {
                  const lastRun = lastRunByJob.get(job.id);
                  const runProgress = getRunProgress(job.id);
                  const liveProgress = liveProgressByJob.get(job.id);
                  return (
                    <JobCard
                      key={job.id}
                      job={job}
                      lastRun={lastRun}
                      workflow={job._workflow}
                      backupHistoryApi={backupHistoryApi}
                      runProgress={runProgress}
                      liveProgress={liveProgress}
                      starting={startingIds.has(job.id)}
                      stopping={stoppingIds.has(job.id)}
                      pausing={pausingIds.has(job.id)}
                      onStart={handleStart}
                      onPreview={handlePreview}
                      onEdit={handleEdit}
                      onDelete={handleCardDelete}
                      onStop={handleStop}
                      onPause={handlePause}
                      onResume={handleResume}
                      onShowLog={handleShowLog}
                      onToggleEnabled={handleToggleEnabled}
                      onLimitBackups={handleLimitBackups}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : (
        /* Card Grid */
        <div className="sv-job-grid" role="list" aria-label={t('jobs.title')}>
          {filteredJobs.map((job) => {
            const lastRun = lastRunByJob.get(job.id);
            const runProgress = getRunProgress(job.id);
            const liveProgress = liveProgressByJob.get(job.id);
            return (
              <JobCard
                key={job.id}
                job={job}
                lastRun={lastRun}
                workflow={job._workflow}
                backupHistoryApi={backupHistoryApi}
                runProgress={runProgress}
                liveProgress={liveProgress}
                starting={startingIds.has(job.id)}
                stopping={stoppingIds.has(job.id)}
                pausing={pausingIds.has(job.id)}
                onStart={handleStart}
                onPreview={handlePreview}
                onEdit={handleEdit}
                onDelete={handleCardDelete}
                onStop={handleStop}
                onPause={handlePause}
                onResume={handleResume}
                onShowLog={handleShowLog}
                onToggleEnabled={handleToggleEnabled}
                onLimitBackups={handleLimitBackups}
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

      {/* AI Chat Panel — lazy chunk fetched only when first opened */}
      {showAiChat && (
        <Suspense fallback={<PageSkeleton />}>
          <AiJobChatPanel onClose={() => setShowAiChat(false)} />
        </Suspense>
      )}

      {/* Delete Confirm Dialog */}
      {confirmDialog && (
        <ConfirmDialog
          title={t('jobs.delete')}
          message={t(confirmDialog.messageKey, { name: confirmDialog.name })}
          confirmLabel={t('jobs.delete')}
          cancelLabel={t('common.cancel')}
          variant="danger"
          onConfirm={confirmDialog.onConfirm}
          onCancel={() => setConfirmDialog(null)}
        />
      )}

      {/* #84: Resume refused because the folders changed — start fresh? */}
      {restartDialogJobId !== null && (
        <ConfirmDialog
          title={t('jobs.paused')}
          message={t('jobs.errors.configChanged')}
          confirmLabel={t('jobs.cardRestart')}
          cancelLabel={t('common.cancel')}
          onConfirm={() => {
            const id = restartDialogJobId;
            setRestartDialogJobId(null);
            void handleStart(id, false).then(() => loadData());
          }}
          onCancel={() => setRestartDialogJobId(null)}
        />
      )}

      {/* #57: the run log of a card's last run. */}
      {logModal !== null && (
        <RunLogModal
          key={logModal.runId}
          runId={logModal.runId}
          jobName={logModal.jobName}
          onClose={() => setLogModal(null)}
        />
      )}

      {/* Error Dialog */}
      {errorDialog && (
        <ConfirmDialog
          title={t('common.error')}
          message={errorDialog}
          confirmLabel={t('common.close')}
          onConfirm={() => setErrorDialog(null)}
          onCancel={() => setErrorDialog(null)}
        />
      )}
    </section>
  );
}
