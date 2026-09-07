// ---------------------------------------------------------------------------
// SyncVault — Settings Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { RATE_LIMIT_TEST_CONNECTION_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const SENSITIVE_KEYS = new Set([
  'auth_token',
  'smtp_pass',
  'ai_anthropic_key',
  'ai_openai_key',
  'ai_mistral_key',
  'ai_gemini_key',
  'ai_custom_key',
  // The AI Bot licence. It is credential-shaped — it is what `/api/ai/status`
  // reports `licensed` from — and it was the one such value outside this set:
  // `GET /api/settings` returned it verbatim, and the generic PUT could write
  // it around `POST /api/ai/license`, the endpoint that validates the
  // checksum. The same shape as the H2 finding below.
  'ai_license_key',
]);

// Keys that must be set via their dedicated endpoint. The generic PUT /settings
// cannot be used for these because the dedicated routes apply strict validation
// (e.g. path normalization, keytar storage, SMTP verification) that the
// generic handler skips.
//
// H2 (audit v0.4.2): derive from SENSITIVE_KEYS so that adding a new sensitive
// key automatically closes the generic back-door. The previous hand-maintained
// list forgot `smtp_pass` and `ai_mistral_key`, allowing a caller to
// `PUT /api/settings { ai_mistral_key: "sk-..." }` which bypassed the keytar
// migration and left the raw key in SQLite while `PATCH /api/ai/settings`
// still reported the provider as unconfigured.
const FORBIDDEN_GENERIC_SETTINGS_KEYS = new Set<string>([
  ...SENSITIVE_KEYS,
  'file_path_allowed_roots', // PUT /api/settings/allowed-roots (path-policy-routes)
]);

const UpdateSettingsBodySchema = z.record(z.string(), z.string());

const TestFtpBodySchema = z.object({
  host: z.string().min(1),
  port: z.number().int().positive(),
  username: z.string().min(1),
  password: z.string(),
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
    const settings = repos.settings.getAll();

    // Redact sensitive values
    const redacted: Record<string, string> = {};
    for (const key of Object.keys(settings)) {
      const value = settings[key];
      if (SENSITIVE_KEYS.has(key)) {
        redacted[key] = '***';
      } else if (value !== undefined) {
        redacted[key] = value;
      }
    }

    return reply.send({ data: redacted });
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
        if (FORBIDDEN_GENERIC_SETTINGS_KEYS.has(key)) {
          return reply.status(400).send({
            error: `Key "${key}" cannot be set via the generic endpoint; use its dedicated route.`,
          });
        }
      }

      for (const [key, value] of Object.entries(entries)) {
        repos.settings.set(key, value);
      }

      const settings = repos.settings.getAll();

      // Redact sensitive values in response
      const redacted: Record<string, string> = {};
      for (const key of Object.keys(settings)) {
        const value = settings[key];
        if (SENSITIVE_KEYS.has(key)) {
          redacted[key] = '***';
        } else if (value !== undefined) {
          redacted[key] = value;
        }
      }

      return reply.send({ data: redacted });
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
        const message = err instanceof Error ? err.message : String(err);
        return reply.status(422).send({ data: { success: false, error: message } });
      }
    },
  );
}
