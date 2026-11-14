// ---------------------------------------------------------------------------
// SyncVault — Settings Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  HISTORY_RETENTION_DAYS_KEY,
  UNDO_AGE_LIMIT_KEY,
  UNDO_SIZE_LIMIT_KEY,
  isValidHistoryRetentionValue,
  isValidUndoRetentionValue,
} from '@syncvault/core';
import { isForbiddenForGenericPut, redactSettings } from '../settings-keys.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

// Which keys are secrets, and which the generic PUT may write, is decided in
// one place — see settings-keys.ts (H2 audit finding: a second hand-written
// list drifts, and the key it forgets is a back door).

const UpdateSettingsBodySchema = z.record(z.string(), z.string());

type UpdateSettingsBody = z.infer<typeof UpdateSettingsBodySchema>;

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function settingsRoutes(app: FastifyInstance): void {
  const repos = app.repos;

  // ── GET /settings ─────────────────────────────────────────────────────
  app.get('/settings', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ data: redactSettings(repos.settings.getAll()) });
  });

  // ── PUT /settings ─────────────────────────────────────────────────────
  app.put(
    '/settings',
    async (request: FastifyRequest<{ Body: UpdateSettingsBody }>, reply: FastifyReply) => {
      const parsed = UpdateSettingsBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
      }

      // Prevent overwriting keys that must go through dedicated endpoints.
      const entries = parsed.data;
      for (const key of Object.keys(entries)) {
        if (isForbiddenForGenericPut(key)) {
          return reply.status(400).send({
            error: `Key "${key}" cannot be set via the generic endpoint; use its dedicated route.`,
          });
        }
      }

      // Review 2026-11-12 #13: the Undo page's retention is applied by the
      // engine; a value it could not apply is refused, not stored.
      for (const [key, value] of Object.entries(entries)) {
        if (
          (key === UNDO_AGE_LIMIT_KEY || key === UNDO_SIZE_LIMIT_KEY) &&
          !isValidUndoRetentionValue(key, value)
        ) {
          return reply.status(400).send({
            error: `Invalid value for "${key}"`,
            code: 'invalid-undo-retention',
          });
        }
      }

      // Review 2026-11-12 #37: whole days from 0 (keep for ever) to 3650.
      const historyDays = entries[HISTORY_RETENTION_DAYS_KEY];
      if (historyDays !== undefined && !isValidHistoryRetentionValue(historyDays)) {
        return reply.status(400).send({
          error: `Invalid value for "${HISTORY_RETENTION_DAYS_KEY}"`,
          code: 'invalid-history-retention',
        });
      }

      for (const [key, value] of Object.entries(entries)) {
        repos.settings.set(key, value);
      }

      if (historyDays !== undefined) {
        // A shorter history takes effect now; the prune logs its own failures.
        void app.syncEngine.pruneHistory();
      }

      if (UNDO_AGE_LIMIT_KEY in entries || UNDO_SIZE_LIMIT_KEY in entries) {
        // Lowering a limit takes effect now; the sweep logs its own failures.
        void app.syncEngine.applyUndoRetention();
      }

      return reply.send({ data: redactSettings(repos.settings.getAll()) });
    },
  );
}
