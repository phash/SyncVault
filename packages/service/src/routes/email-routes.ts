// ---------------------------------------------------------------------------
// SyncVault — Email Settings Routes
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { EmailError } from '@syncvault/core';
import {
  EmailService,
  EMAIL_NOTIFICATION_MODES,
  SmtpSendError,
} from '../services/email-service.js';
import { RATE_LIMIT_TEST_CONNECTION_MAX, RATE_LIMIT_WINDOW_MS } from '../constants.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** `user@host.tld` — no whitespace, brackets, quotes or list separators. */
const SMTP_FROM_ADDR = String.raw`[^\s@<>()",;:\\\[\]]+@[^\s@<>()",;:\\\[\]]+\.[^\s@<>()",;:\\\[\]]+`;
const SMTP_FROM_BARE = new RegExp(`^${SMTP_FROM_ADDR}$`);
/**
 * `Display Name <user@host.tld>` or `"Name, Org" <user@host.tld>` — the name
 * carries no address syntax; only a quoted name may contain a comma.
 */
const SMTP_FROM_NAMED = new RegExp(
  String.raw`^(?:[^\s<>()",;:\\@\[\]][^<>()",;:\\@\[\]]*|"[^"<>();:\\@\[\]]+") <${SMTP_FROM_ADDR}>$`,
);

const UpdateEmailConfigSchema = z.object({
  smtp_host: z.string().min(1),
  smtp_port: z.number().int().min(1).max(65535),
  smtp_user: z.string().min(1),
  // Optional: omitted means "keep the stored password" — allowed only while
  // the server it is sent to stays the same (see the handler).
  smtp_pass: z.string().min(1).optional(),
  // EMAIL-FROM-1: validate the From address at the boundary (it is handed to
  // nodemailer at send time, where a malformed value would otherwise surface
  // only on the next real job-completion email). Accept a bare address or the
  // "Display Name <addr@host>" form.
  // Optional: defaults to `smtp_user` (EmailService.getConfig).
  // The WHOLE value is matched, display name included: it must name exactly
  // one mailbox. A display name with "@", quotes, comments, "," or ";" is
  // refused — nodemailer's addressparser read such text as extra addresses
  // (GHSA-8c8m-p3m8-cjg8, GHSA-m943-m63m-w62w, GHSA-85x2-q946-cp5h).
  smtp_from: z
    .string()
    .min(1)
    .refine((v) => SMTP_FROM_BARE.test(v) || SMTP_FROM_NAMED.test(v), {
      message: 'smtp_from must be a valid email address (optionally "Name <email>")',
    })
    .optional(),
  notification_email: z.string().email(),
  smtp_secure: z.boolean().optional(),
  /** Send job/workflow completion + failure notifications. */
  enabled: z.boolean().optional(),
  /** Which finished runs are mailed: problems only (default) or all. */
  mode: z.enum(EMAIL_NOTIFICATION_MODES).optional(),
});

type UpdateEmailConfigBody = z.infer<typeof UpdateEmailConfigSchema>;

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function emailRoutes(app: FastifyInstance): void {
  const emailService = new EmailService(app.repos.settings);

  // ── GET /settings/email ─────────────────────────────────────────────
  const redactedWithFlag = (): Record<string, unknown> | null => {
    const config = emailService.getConfigRedacted();
    return config === null
      ? null
      : { ...config, enabled: emailService.isEnabled(), mode: emailService.getMode() };
  };

  app.get('/settings/email', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ data: redactedWithFlag() });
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

      // SEC-11 (review 2026-10-03): the stored password may only be kept when
      // it is going to the same account on the same server. Otherwise
      // `PUT { smtp_host: 'my-server' }` followed by "send test email" hands
      // the user's SMTP password to whoever runs `my-server`. Changing host,
      // port or user therefore requires the password again.
      const { enabled, mode, smtp_pass, ...rest } = parsed.data;
      if (smtp_pass === undefined) {
        const s = app.repos.settings;
        const unchanged =
          s.get('smtp_pass') !== null &&
          s.get('smtp_host') === rest.smtp_host &&
          s.get('smtp_user') === rest.smtp_user &&
          s.get('smtp_port') === String(rest.smtp_port);
        if (!unchanged) {
          return reply.status(400).send({
            error: 'Enter the SMTP password again to change the server, port or account',
            code: 'SECRET_REQUIRED',
          });
        }
      }

      emailService.updateConfig(smtp_pass === undefined ? rest : { ...rest, smtp_pass });
      if (rest.smtp_from === undefined) app.repos.settings.delete('smtp_from');
      if (enabled !== undefined) emailService.setEnabled(enabled);
      if (mode !== undefined) emailService.setMode(mode);

      return reply.send({ data: redactedWithFlag() });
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
        if (err instanceof SmtpSendError && err.smtpCode) {
          return reply.send({ data: { success: false, error: err.message, code: err.smtpCode } });
        }
        if (err instanceof EmailError) {
          return reply.send({ data: { success: false, error: err.message } });
        }
        const message = err instanceof Error ? err.message : String(err);
        return reply.send({ data: { success: false, error: message } });
      }
    },
  );
}
