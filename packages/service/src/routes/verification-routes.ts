// ---------------------------------------------------------------------------
// SyncVault — Verification Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { BackupVerifier, RunStatus } from '@syncvault/core';
import type { VerificationReport } from '@syncvault/core';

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
    async (request: FastifyRequest<{ Params: IdParams }>, reply: FastifyReply) => {
      const job = repos.jobs.findById(request.params.id);
      if (!job) {
        return reply.status(404).send({ error: 'Job not found' });
      }

      // Find the last successful run for this job
      const runs = repos.runs.findByJobId(request.params.id, { limit: 50, offset: 0 });
      const lastSuccess = runs.find(
        (r) => r.status === RunStatus.Success || r.status === RunStatus.Warning,
      );

      if (!lastSuccess) {
        return reply.status(404).send({ error: 'No successful run found for this job' });
      }

      // Resolve source and destination roots
      const sourceRoot = job.source.type === 'local' ? job.source.path : null;
      const destRoot = job.destination.type === 'local' ? job.destination.path : null;

      if (!sourceRoot || !destRoot) {
        return reply.status(400).send({ error: 'Verification only supports local-to-local jobs' });
      }

      // Run verification asynchronously and store the report
      const verifier = new BackupVerifier();

      try {
        const report = await verifier.verifyRun(lastSuccess.id, sourceRoot, destRoot);
        setVerificationReport(lastSuccess.id, report);

        return reply.status(200).send({ data: report });
      } catch (err: unknown) {
        // Do NOT interpolate err.message — the verifier walks the filesystem so
        // its errno messages embed absolute source/dest paths. Log full,
        // return generic + errno code.
        app.log.error({ err, jobId: request.params.id }, 'Verification failed');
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
