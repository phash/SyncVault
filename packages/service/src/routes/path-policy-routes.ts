// ---------------------------------------------------------------------------
// SyncVault — Path Policy Routes (SEC-C2)
// GET /api/settings/allowed-roots  — retrieve the current allowlist
// PUT /api/settings/allowed-roots  — update the allowlist
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getDefaultAllowedRoots, parseAllowedRootsFromSettings } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const UpdateAllowedRootsBodySchema = z.object({
  roots: z
    .array(
      z
        .string()
        .min(1)
        .max(1024, { message: 'Path too long (max 1024 chars)' })
        .refine((p) => path.isAbsolute(p), {
          message: 'Path must be absolute',
        }),
    )
    .max(32, { message: 'Too many roots (max 32)' })
    .refine((arr) => new Set(arr).size === arr.length, {
      message: 'Duplicate paths are not allowed',
    }),
});

type UpdateAllowedRootsBody = z.infer<typeof UpdateAllowedRootsBodySchema>;

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function pathPolicyRoutes(app: FastifyInstance): void {
  const repos = app.repos;

  // ── GET /settings/allowed-roots ──────────────────────────────────────────
  app.get('/settings/allowed-roots', async (_request: FastifyRequest, reply: FastifyReply) => {
    // Safely parse the stored allowlist. A malformed / wrong-shape value must
    // not 500 the endpoint — fall back to the system defaults so the UI can
    // display a usable list and the user can overwrite it with a valid value.
    const roots =
      parseAllowedRootsFromSettings(repos.settings.get('file_path_allowed_roots')) ??
      getDefaultAllowedRoots();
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
