// ---------------------------------------------------------------------------
// SyncVault — Photo-Sync Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { PhotoOrganizer } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const PlanBodySchema = z.object({
  sourceDir: z.string().min(1),
  pattern: z.string().min(1),
  destDir: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function photoRoutes(app: FastifyInstance): void {
  // ── POST /photo-sync/plan ─────────────────────────────────────────────────
  // Scans sourceDir and returns an OrganizePlan describing proposed moves,
  // duplicates, and files without EXIF date information.
  app.post('/photo-sync/plan', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = PlanBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
    }

    const { sourceDir, pattern, destDir } = parsed.data;
    const organizer = new PhotoOrganizer();

    try {
      const plan = await organizer.organize(sourceDir, pattern, destDir);
      return reply.status(200).send({ data: plan });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: `Photo scan failed: ${message}` });
    }
  });
}
