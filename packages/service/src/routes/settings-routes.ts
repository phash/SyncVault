// ---------------------------------------------------------------------------
// SyncVault — Settings Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { RATE_LIMIT_TEST_CONNECTION_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';
import {
  UNDO_AGE_LIMIT_KEY,
  UNDO_SIZE_LIMIT_KEY,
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

// Review 2026-11-12 #40: a CR/LF would end the FTP command and start a new
// one, and basic-ftp before 6.2.4 threw an uncaught exception on it.
const noLineBreak = (s: string): boolean => !/[\r\n]/.test(s);
const LINE_BREAK = { error: 'Line breaks are not allowed' };

const TestFtpBodySchema = z.object({
  host: z.string().min(1).refine(noLineBreak, LINE_BREAK),
  port: z.number().int().positive(),
  username: z.string().min(1).refine(noLineBreak, LINE_BREAK),
  password: z.string().refine(noLineBreak, LINE_BREAK),
  secure: z.boolean().default(false),
});

type UpdateSettingsBody = z.infer<typeof UpdateSettingsBodySchema>;
type TestFtpBody = z.infer<typeof TestFtpBodySchema>;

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

      for (const [key, value] of Object.entries(entries)) {
        repos.settings.set(key, value);
      }

      if (UNDO_AGE_LIMIT_KEY in entries || UNDO_SIZE_LIMIT_KEY in entries) {
        // Lowering a limit takes effect now; the sweep logs its own failures.
        void app.syncEngine.applyUndoRetention();
      }

      return reply.send({ data: redactSettings(repos.settings.getAll()) });
    },
  );

  // ── POST /settings/test-ftp ───────────────────────────────────────────
  app.post<{ Body: TestFtpBody }>(
    '/settings/test-ftp',
    {
      config: {
        rateLimit: { max: RATE_LIMIT_TEST_CONNECTION_MAX, timeWindow: RATE_LIMIT_WINDOW_MS },
      },
    },
    async (request: FastifyRequest<{ Body: TestFtpBody }>, reply: FastifyReply) => {
      const parsed = TestFtpBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
      }

      // Attempt to connect using the FTP adapter
      try {
        const { createAdapter } = await import('@syncvault/core');
        const adapter = await createAdapter('ftp', {
          host: parsed.data.host,
          port: parsed.data.port,
          user: parsed.data.username,
          password: parsed.data.password,
          secure: parsed.data.secure,
        });

        await adapter.connect?.();
        await adapter.disconnect?.();

        return reply.send({ data: { success: true } });
      } catch (err: unknown) {
        // SVC-24: the adapter's message names host:port and can echo the
        // server's banner. Log it, return a fixed message and the errno code.
        app.log.warn({ err }, 'FTP connection test failed');
        const code = (err as NodeJS.ErrnoException).code ?? 'CONNECTION_FAILED';
        return reply
          .status(422)
          .send({ data: { success: false, error: 'Connection failed', code } });
      }
    },
  );
}
