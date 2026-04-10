// ---------------------------------------------------------------------------
// SyncVault — Settings Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';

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

      // Prevent overwriting auth_token via settings API
      const entries = parsed.data;
      if ('auth_token' in entries) {
        return reply.status(400).send({
          error: 'Cannot update auth_token through this endpoint',
        });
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
    { config: { rateLimit: { max: 5, timeWindow: 60_000 } } },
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
