// ---------------------------------------------------------------------------
// SyncVault — Email Settings Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { EmailError } from '@syncvault/core';
import { EmailService } from '../services/email-service.js';
import { RATE_LIMIT_TEST_CONNECTION_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const UpdateEmailConfigSchema = z.object({
  smtp_host: z.string().min(1),
  smtp_port: z.number().int().min(1).max(65535),
  smtp_user: z.string().min(1),
  smtp_pass: z.string().min(1),
  // EMAIL-FROM-1: validate the From address at the boundary (it is handed to
  // nodemailer at send time, where a malformed value would otherwise surface
  // only on the next real job-completion email). Accept a bare address or the
  // "Display Name <addr@host>" form.
  smtp_from: z
    .string()
    .min(1)
    .refine(
      (v) => {
        const addr = v.includes('<') ? (v.match(/<([^>]+)>/)?.[1] ?? '') : v;
        return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr.trim());
      },
      { message: 'smtp_from must be a valid email address (optionally "Name <email>")' },
    ),
  notification_email: z.string().email(),
  smtp_secure: z.boolean().optional(),
});

type UpdateEmailConfigBody = z.infer<typeof UpdateEmailConfigSchema>;

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function emailRoutes(app: FastifyInstance): void {
  const emailService = new EmailService(app.repos.settings);

  // ── GET /settings/email ─────────────────────────────────────────────
  app.get('/settings/email', async (_request: FastifyRequest, reply: FastifyReply) => {
    const config = emailService.getConfigRedacted();
    return reply.send({ data: config });
  });

  // ── PUT /settings/email ─────────────────────────────────────────────
  app.put(
    '/settings/email',
    async (request: FastifyRequest<{ Body: UpdateEmailConfigBody }>, reply: FastifyReply) => {
      const parsed = UpdateEmailConfigSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
      }

      emailService.updateConfig(parsed.data);

      const config = emailService.getConfigRedacted();
      return reply.send({ data: config });
    },
  );

  // ── POST /settings/test-email ───────────────────────────────────────
  // Strict rate limit (matches POST /settings/test-ftp): each call opens a
  // real SMTP connection, so an unthrottled endpoint lets a token-holder
  // flood the configured relay and get the user's SMTP account throttled.
  app.post(
    '/settings/test-email',
    {
      config: {
        rateLimit: { max: RATE_LIMIT_TEST_CONNECTION_MAX, timeWindow: RATE_LIMIT_WINDOW_MS },
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        await emailService.sendTestEmail();
        return reply.send({ data: { success: true } });
      } catch (err: unknown) {
        if (err instanceof EmailError) {
          return reply.send({ data: { success: false, error: err.message } });
        }
        const message = err instanceof Error ? err.message : String(err);
        return reply.send({ data: { success: false, error: message } });
      }
    },
  );
}
