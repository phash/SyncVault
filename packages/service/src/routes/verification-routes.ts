// ---------------------------------------------------------------------------
// SyncVault — Verification Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  BackupVerifier,
  RunStatus,
  resolveAllowedRootsForSync,
  resolveSafePath,
} from '@syncvault/core';
import type { Run, VerificationReport } from '@syncvault/core';
import { RATE_LIMIT_VERIFY_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';
import { logRouteError } from '../logger.js';

// ---------------------------------------------------------------------------
// In-memory verification report store
// ---------------------------------------------------------------------------
//
// REL-06: bounded LRU so a long-running service that verifies daily cannot
// grow this Map without limit. Reports are intentionally in-memory only (they
// do not survive a restart); persistence to a `verification_reports` table is
// a tracked follow-up. The cap keeps memory bounded in the meantime.

const verificationReports = new Map<string, VerificationReport>();
const MAX_VERIFICATION_REPORTS = 500;

function setVerificationReport(runId: string, report: VerificationReport): void {
  // Move-to-end semantics: delete then re-insert so recency is the Map order.
  verificationReports.delete(runId);
  verificationReports.set(runId, report);
  while (verificationReports.size > MAX_VERIFICATION_REPORTS) {
    const oldest = verificationReports.keys().next().value;
    if (oldest === undefined) break;
    verificationReports.delete(oldest);
  }
}

// ---------------------------------------------------------------------------
// Param interfaces
// ---------------------------------------------------------------------------

interface IdParams {
  id: string;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function verificationRoutes(app: FastifyInstance): void {
  const repos = app.repos;

  // ── POST /jobs/:id/verify ──────────────────────────────────────────────
  // Triggers verification for the last successful run of a job.
  app.post<{ Params: IdParams }>(
    '/jobs/:id/verify',
    // SVC-23: the verifier hashes every file on both sides, synchronously in
    // the request. Without a limit of its own a token holder could keep the
    // disk saturated under the global 100/min.
    { config: { rateLimit: { max: RATE_LIMIT_VERIFY_MAX, timeWindow: RATE_LIMIT_WINDOW_MS } } },
    async (request: FastifyRequest<{ Params: IdParams }>, reply: FastifyReply) => {
      const job = repos.jobs.findById(request.params.id);
      if (!job) {
        return reply.status(404).send({ error: 'Job not found' });
      }

      // SVC-23: ask for the newest Success and the newest Warning run
      // directly. The previous "newest 50 runs, then filter" missed a success
      // hiding behind 50 skipped runs — routine for a watcher-triggered job —
      // and answered a false 404.
      const candidates = [
        repos.runs.findLatestByJobIdAndStatus(request.params.id, RunStatus.Success),
        repos.runs.findLatestByJobIdAndStatus(request.params.id, RunStatus.Warning),
      ].filter((r): r is Run => r !== null);
      const lastSuccess = candidates.sort((a, b) => b.startedAt - a.startedAt)[0];

      if (!lastSuccess) {
        return reply.status(404).send({ error: 'No successful run found for this job' });
      }

      // Resolve source and destination roots
      const sourceRoot = job.source.type === 'local' ? job.source.path : null;
      const destRoot = job.destination.type === 'local' ? job.destination.path : null;

      if (!sourceRoot || !destRoot) {
        return reply.status(400).send({ error: 'Verification only supports local-to-local jobs' });
      }

      // SEC-18: the verifier reads every file under both roots — the same
      // runtime allowlist check the sync engine applies before a run, and the
      // canonical paths it returns are what the verifier is handed (A-1).
      let safeSource: string;
      let safeDest: string;
      try {
        const allowedRoots = resolveAllowedRootsForSync(
          repos.settings.get('file_path_allowed_roots'),
        );
        safeSource = resolveSafePath(sourceRoot, { allowedRoots });
        safeDest = resolveSafePath(destRoot, { allowedRoots });
      } catch (err) {
        app.log.warn({ err, jobId: job.id }, 'Verification roots rejected by path policy');
        return reply.status(403).send({ error: 'Path not allowed', code: 'PATH_POLICY' });
      }

      // Run verification asynchronously and store the report
      const verifier = new BackupVerifier();

      try {
        // CORE-24: verify what the job actually syncs — same filters as the
        // scanner, destination-only files too for SyncTwo — and stop at the
        // next file boundary when the client goes away.
        const abort = new AbortController();
        reply.raw.once('close', () => {
          if (!reply.raw.writableFinished) abort.abort();
        });
        const report = await verifier.verifyRun(lastSuccess.id, safeSource, safeDest, {
          filters: {
            includePatterns: job.filters.include,
            excludePatterns: job.filters.exclude,
            minSize: job.filters.minSize,
            maxSize: job.filters.maxSize,
            includeHidden: job.filters.includeHidden,
          },
          jobType: job.type,
          signal: abort.signal,
        });
        setVerificationReport(lastSuccess.id, report);

        return reply.status(200).send({ data: report });
      } catch (err: unknown) {
        // Do NOT interpolate err.message — the verifier walks the filesystem so
        // its errno messages embed absolute source/dest paths. Log full,
        // return generic + errno code.
        logRouteError(app.log, 'Verification failed', { err, jobId: request.params.id });
        const code = (err as NodeJS.ErrnoException).code;
        return reply.status(500).send({ error: 'Verification failed', code });
      }
    },
  );

  // ── GET /runs/:id/verification ────────────────────────────────────────
  // Returns the verification report for a given run.
  app.get<{ Params: IdParams }>(
    '/runs/:id/verification',
    async (request: FastifyRequest<{ Params: IdParams }>, reply: FastifyReply) => {
      const run = repos.runs.findById(request.params.id);
      if (!run) {
        return reply.status(404).send({ error: 'Run not found' });
      }

      const report = verificationReports.get(request.params.id);
      if (!report) {
        return reply.status(404).send({ error: 'No verification report found for this run' });
      }

      return reply.send({ data: report });
    },
  );
}

/**
 * Exposed for testing: clear the in-memory verification reports.
 */
export function clearVerificationReports(): void {
  verificationReports.clear();
}

/**
 * Exposed for testing: store a verification report.
 */
export function storeVerificationReport(runId: string, report: VerificationReport): void {
  setVerificationReport(runId, report);
}
