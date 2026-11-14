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
import type { Workflow } from '@syncvault/core';
import type { RunKind } from './email-strings.js';
import type { Repositories } from '../server.js';
import type { SyncEngineService } from './sync-engine-service.js';
import { EmailService } from './email-service.js';
import { getFileLogger } from '../logger.js';

/**
 * Review 2026-11-12 #130: a workflow that writes a backup — a `backup` step,
 * or the legacy `pack` + `destination` pair — is a Sicherung; any other
 * workflow is mailed as a "Workflow", as the app labels it.
 */
export function workflowMailKind(workflow: Pick<Workflow, 'steps'> | null): RunKind {
  if (workflow === null) return 'workflow';
  const types = new Set(workflow.steps.map((s) => s.type));
  return types.has('backup') || (types.has('pack') && types.has('destination'))
    ? 'workflow'
    : 'pipeline';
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
          // #39: the code the app tells in the user's language.
          reasonCode: status === RunStatus.Warning ? (run?.errorCode ?? undefined) : undefined,
          filesScanned: run?.filesScanned ?? 0,
          filesCopied: run?.filesCopied ?? 0,
          filesDeleted: run?.filesDeleted ?? 0,
          filesSkipped: run?.filesSkipped ?? 0,
          durationMs: run ? (run.finishedAt ?? Date.now()) - run.startedAt : null,
          finishedAt: run?.finishedAt ?? Date.now(),
        }),
      status === RunStatus.Warning,
    );
  });

  engine.on('job:error', ({ jobId, runId, error }) => {
    const job = repos.jobs.findById(jobId);
    // #39: the run row is final before the event; its code names the cause
    // in the user's language.
    const errorCode = repos.runs.findById(runId)?.errorCode ?? undefined;
    dispatch(
      'job-failed',
      { jobId, runId },
      () =>
        emailService.sendJobFailed({
          jobId,
          jobName: job?.name ?? jobId,
          runId,
          error,
          ...(errorCode === undefined ? {} : { errorCode }),
          finishedAt: Date.now(),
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
    const kind = workflowMailKind(workflow);
    const context = { workflowId, runId };
    if (status === RunStatus.Success || status === RunStatus.Warning) {
      const row = status === RunStatus.Warning ? repos.runs.findById(runId) : null;
      const reason = row?.errorMessage ?? undefined;
      const reasonCode = row?.errorCode ?? undefined;
      dispatch(
        'workflow-completed',
        context,
        () =>
          emailService.sendJobCompleted({
            kind,
            jobId: workflowId,
            jobName: name,
            runId,
            status,
            reason,
            reasonCode,
            filesScanned: summary.filesScanned,
            filesCopied: summary.filesCopied,
            // A workflow summary counts no deletions: no row, not a false 0
            // (review 2026-11-12 #63).
            filesSkipped: summary.skipped,
            durationMs: summary.durationMs,
            finishedAt: Date.now(),
          }),
        status === RunStatus.Warning,
      );
    } else {
      // The cause from the run row — the words the Verlauf shows. The mail
      // itself points to the Verlauf, in the UI language (#63).
      // #39: the code beside it is told in the mail's language; without any
      // message the mail counts the errors in that language.
      const failedRow = repos.runs.findById(runId);
      const cause = failedRow?.errorMessage ?? '';
      const errorCode = failedRow?.errorCode ?? undefined;
      dispatch(
        'workflow-failed',
        context,
        () =>
          emailService.sendJobFailed({
            kind,
            jobId: workflowId,
            jobName: name,
            runId,
            error: cause,
            ...(errorCode === undefined ? {} : { errorCode }),
            errorCount: summary.errors,
            finishedAt: Date.now(),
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
