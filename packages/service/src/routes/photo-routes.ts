// ---------------------------------------------------------------------------
// SyncVault — Photo-Sync Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PhotoOrganizer } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Body interface
// ---------------------------------------------------------------------------

interface PlanBody {
  sourceDir: string;
  pattern: string;
  destDir?: string;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function photoRoutes(app: FastifyInstance): void {
  // ── POST /photo-sync/plan ─────────────────────────────────────────────────
  // Scans sourceDir and returns an OrganizePlan describing proposed moves,
  // duplicates, and files without EXIF date information.
  app.post<{ Body: PlanBody }>(
    '/photo-sync/plan',
    async (request: FastifyRequest<{ Body: PlanBody }>, reply: FastifyReply) => {
      const { sourceDir, pattern, destDir } = request.body ?? {};

      if (!sourceDir || typeof sourceDir !== 'string') {
        return reply.status(400).send({ error: 'sourceDir is required' });
      }

      if (!pattern || typeof pattern !== 'string') {
        return reply.status(400).send({ error: 'pattern is required' });
      }

      const organizer = new PhotoOrganizer();

      try {
        const plan = await organizer.organize(sourceDir, pattern, destDir);
        return reply.status(200).send({ data: plan });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(500).send({ error: `Photo scan failed: ${message}` });
      }
    },
  );
}
