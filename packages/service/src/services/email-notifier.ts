// ---------------------------------------------------------------------------
// SyncVault — job / workflow email notifications
// ---------------------------------------------------------------------------
// SVC-5 (review 2026-10-03): `sendJobCompleted` / `sendJobFailed` existed,
// were unit-tested, and had no caller. The settings page offered "email me
// when a backup finishes", stored the answer, and nothing ever read it — a
// user who relied on a failure mail to learn that the overnight backup broke
// never got one. This module is the missing caller.
// ---------------------------------------------------------------------------

import { RunStatus } from '@syncvault/core';
import type { Repositories } from '../server.js';
import type { SyncEngineService } from './sync-engine-service.js';
import { EmailService } from './email-service.js';
import { getFileLogger } from '../logger.js';

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/**
 * Subscribe to the engine's terminal events and send the matching mail when
 * notifications are enabled and SMTP is configured — failures and Warning
 * runs always, successes only in the `all` mode (see `EmailNotificationMode`).
 *
 * Never throws into the engine: a mail that cannot be sent is a warning in
 * the service log, not a reason to disturb the run that triggered it. The
 * enable flag and config are re-read per event, so toggling the setting takes
 * effect without a restart. Returns the pending sends so tests can await them.
 */
export function attachEmailNotifications(
  engine: SyncEngineService,
  repos: Repositories,
  emailService: EmailService = new EmailService(repos.settings),
): { pending: () => Promise<void> } {
  const inFlight = new Set<Promise<void>>();
  // Notifications switched on with no usable SMTP config is a silent
  // misconfiguration: the user believes they will hear about a failure and
  // never will. Said once (not per run — a file watcher would flood the log),
  // and again only after the config was complete in between.
  let warnedMissingConfig = false;

  const dispatch = (
    kind: string,
    context: Record<string, unknown>,
    send: () => Promise<void>,
    problem: boolean,
  ): void => {
    if (!emailService.isEnabled()) return;
    if (emailService.getConfig() === null) {
      if (!warnedMissingConfig) {
        warnedMissingConfig = true;
        getFileLogger().warn(
          'Email notifications are enabled but the SMTP configuration is incomplete — no notification mail can be sent',
          context,
        );
      }
      return;
    }
    warnedMissingConfig = false;
    if (!problem && emailService.getMode() !== 'all') return;
    const p = send()
      .catch((err: unknown) => {
        getFileLogger().warn(`Could not send ${kind} notification email`, { ...context, err });
      })
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
  };

  engine.on('job:finished', ({ jobId, runId, status }) => {
    // A cancelled run was stopped by the user (or by shutdown) — not news.
    if (status !== RunStatus.Success && status !== RunStatus.Warning) return;
    const job = repos.jobs.findById(jobId);
    const run = repos.runs.findById(runId);
    dispatch(
      'job-completed',
      { jobId, runId },
      () =>
        emailService.sendJobCompleted({
          jobId,
          jobName: job?.name ?? jobId,
          runId,
          status,
          reason: status === RunStatus.Warning ? (run?.errorMessage ?? undefined) : undefined,
          filesScanned: run?.filesScanned ?? 0,
          filesCopied: run?.filesCopied ?? 0,
          filesDeleted: run?.filesDeleted ?? 0,
          filesSkipped: run?.filesSkipped ?? 0,
          duration: run ? formatDuration((run.finishedAt ?? Date.now()) - run.startedAt) : '-',
        }),
      status === RunStatus.Warning,
    );
  });

  engine.on('job:error', ({ jobId, runId, error }) => {
    const job = repos.jobs.findById(jobId);
    dispatch(
      'job-failed',
      { jobId, runId },
      () =>
        emailService.sendJobFailed({
          jobId,
          jobName: job?.name ?? jobId,
          runId,
          error,
          timestamp: new Date().toISOString(),
        }),
      true,
    );
  });

  // Workflows (a Sicherung is one) send no `job:*` events, so no run is ever
  // mailed twice. The engine reports their end once their `runs` row is
  // final (0.10.4): status, statistics and the first error.
  engine.on('workflow:finished', ({ workflowId, runId, summary, cancelled, status }) => {
    if (cancelled || status === RunStatus.Cancelled) return;
    const workflow = repos.workflows.findById(workflowId);
    const name = workflow?.name ?? workflowId;
    const context = { workflowId, runId };
    if (status === RunStatus.Success || status === RunStatus.Warning) {
      const reason =
        status === RunStatus.Warning
          ? (repos.runs.findById(runId)?.errorMessage ?? undefined)
          : undefined;
      dispatch(
        'workflow-completed',
        context,
        () =>
          emailService.sendJobCompleted({
            jobId: workflowId,
            jobName: name,
            runId,
            status,
            reason,
            filesScanned: summary.filesScanned,
            filesCopied: summary.filesCopied,
            filesDeleted: 0,
            filesSkipped: summary.skipped,
            duration: formatDuration(summary.durationMs),
          }),
        status === RunStatus.Warning,
      );
    } else {
      // The cause from the run row — the words the Verlauf shows — plus the
      // pointer to the full run log, which since 0.10.4 really exists.
      const cause = repos.runs.findById(runId)?.errorMessage ?? `${summary.errors} error(s)`;
      dispatch(
        'workflow-failed',
        context,
        () =>
          emailService.sendJobFailed({
            jobId: workflowId,
            jobName: name,
            runId,
            error: `${cause} - see the run log in SyncVault`,
            timestamp: new Date().toISOString(),
          }),
        true,
      );
    }
  });

  return {
    pending: async (): Promise<void> => {
      await Promise.all([...inFlight]);
    },
  };
}
