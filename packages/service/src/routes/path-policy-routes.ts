// ---------------------------------------------------------------------------
// SyncVault — Path Policy Routes (SEC-C2)
// GET /api/settings/allowed-roots  — retrieve the current allowlist
// PUT /api/settings/allowed-roots  — update the allowlist
// ---------------------------------------------------------------------------

import path from 'node:path';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { resolveAllowedRootsForSync } from '@syncvault/core';
import { MAX_PATH_LEN } from '../constants.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const UpdateAllowedRootsBodySchema = z.object({
  roots: z
    .array(
      z
        .string()
        .min(1)
        .max(MAX_PATH_LEN, { message: `Path too long (max ${MAX_PATH_LEN} chars)` })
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
    // FILE-POLICY-H1 (v0.2.2): `resolveAllowedRootsForSync` returns the stored
    // allowlist when set, falls back to `getDefaultAllowedRoots()` otherwise.
    // Same helper is used by the sync engine — GET and the engine now return
    // the same answer, which was NOT the case before v0.2.2 (the UI hinted
    // defaults but the engine silently skipped the allowlist).
    const roots = resolveAllowedRootsForSync(repos.settings.get('file_path_allowed_roots'));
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
