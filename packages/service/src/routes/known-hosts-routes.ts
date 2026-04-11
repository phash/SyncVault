// ---------------------------------------------------------------------------
// SyncVault — Known Hosts Routes (SEC-H1)
// REST endpoints to manage approved SFTP host key fingerprints (TOFU).
//
// GET    /api/known-hosts          — list all approved hosts
// POST   /api/known-hosts          — approve a host key fingerprint
// DELETE /api/known-hosts          — remove an approved host
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

// OpenSSH SHA256 fingerprint format: `SHA256:<base64-nopad>`.
// A SHA-256 digest is 32 bytes → 43 base64 chars without padding.
// This matches the output of `ssh-keygen -lf` / `ssh-keyscan | ssh-keygen -lf -`
// and the `formatSshFingerprint` helper in @syncvault/core.
const SSH_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;

const ApproveHostBodySchema = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  fingerprint: z
    .string()
    .regex(SSH_FINGERPRINT_RE, 'Fingerprint must be in OpenSSH SHA256:<base64-nopad> format'),
  keyType: z.string().min(1).max(64),
});

const RemoveHostBodySchema = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
});

type ApproveHostBody = z.infer<typeof ApproveHostBodySchema>;
type RemoveHostBody = z.infer<typeof RemoveHostBodySchema>;

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function knownHostsRoutes(app: FastifyInstance): void {
  const { knownHosts } = app.repos;

  // ── GET /known-hosts ──────────────────────────────────────────────────────
  app.get('/known-hosts', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ data: knownHosts.findAll() });
  });

  // ── POST /known-hosts — approve / update a host key ───────────────────────
  app.post(
    '/known-hosts',
    async (request: FastifyRequest<{ Body: ApproveHostBody }>, reply: FastifyReply) => {
      const parsed = ApproveHostBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
      }

      const { host, port, fingerprint, keyType } = parsed.data;

      // SEC-M5 (v0.2.2): audit-log fingerprint replacements.
      // CODE-C5 audit-logged host key transitions on the SFTP connect path,
      // but the explicit approval route used ON CONFLICT DO UPDATE silently
      // — so an attacker with a valid auth token could overwrite an already
      // approved production fingerprint without leaving any trace beyond
      // `approved_at`. Emit a warn event before the upsert whenever we
      // detect that the incoming fingerprint differs from the stored one.
      const existing = knownHosts.find(host, port);
      if (existing && existing.fingerprint !== fingerprint) {
        request.log.warn(
          {
            event: 'host_key_replaced_via_api',
            host,
            port,
            oldFingerprint: existing.fingerprint,
            newFingerprint: fingerprint,
            oldKeyType: existing.keyType,
            newKeyType: keyType,
          },
          `SFTP host key replaced via POST /known-hosts: ${host}:${port}`,
        );
      }

      knownHosts.approve(host, port, fingerprint, keyType);

      return reply.status(201).send({ data: 'approved' });
    },
  );

  // ── DELETE /known-hosts — remove an approved host ─────────────────────────
  app.delete(
    '/known-hosts',
    async (request: FastifyRequest<{ Body: RemoveHostBody }>, reply: FastifyReply) => {
      const parsed = RemoveHostBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Validation failed',
          details: parsed.error.issues,
        });
      }

      const { host, port } = parsed.data;
      knownHosts.remove(host, port);

      return reply.status(204).send();
    },
  );
}
