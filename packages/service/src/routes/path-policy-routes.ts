// ---------------------------------------------------------------------------
// SyncVault — Path Policy Routes (SEC-C2)
// GET /api/settings/allowed-roots  — retrieve the current allowlist
// PUT /api/settings/allowed-roots  — update the allowlist
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getDefaultAllowedRoots } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const UpdateAllowedRootsBodySchema = z.object({
  roots: z.array(z.string().min(1)).max(32, { message: 'At most 32 allowed roots are supported' }),
});

type UpdateAllowedRootsBody = z.infer<typeof UpdateAllowedRootsBodySchema>;

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function pathPolicyRoutes(app: FastifyInstance): void {
  const repos = app.repos;

  // ── GET /settings/allowed-roots ──────────────────────────────────────────
  app.get('/settings/allowed-roots', async (_request: FastifyRequest, reply: FastifyReply) => {
    const stored = repos.settings.get('file_path_allowed_roots');
    const roots: string[] = stored ? (JSON.parse(stored) as string[]) : getDefaultAllowedRoots();
    return reply.send({ data: roots });
  });

  // ── PUT /settings/allowed-roots ──────────────────────────────────────────
  app.put(
    '/settings/allowed-roots',
    async (request: FastifyRequest<{ Body: UpdateAllowedRootsBody }>, reply: FastifyReply) => {
      const parsed = UpdateAllowedRootsBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
      }

      repos.settings.set('file_path_allowed_roots', JSON.stringify(parsed.data.roots));

      return reply.status(204).send();
    },
  );
}
