// ---------------------------------------------------------------------------
// SyncVault — Network share routes (WP10)
// GET    /api/network-shares      — registered shares, never a secret
// POST   /api/network-shares      — register `\\server\share` (+ user, password)
// PUT    /api/network-shares/:id  — change user / password
// DELETE /api/network-shares/:id  — unregister (refused while in use)
// ---------------------------------------------------------------------------
// Registering a share is the consent for its folders: its root goes into the
// allowlist in the same step (like `autoGrant` for a picked folder), always as
// the FULL list (CLAUDE.md allowlist rule (a) — a delta PUT would freeze the
// computed defaults away). Unregistering removes every allowlist root on the
// share. The password is protected with DPAPI for the engine's account before
// anything is stored; a share is never stored half (no root without a share,
// no share whose password failed to protect).
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  collectJobLocalPaths,
  collectWorkflowLocalPaths,
  isUncPathWithin,
  parseAllowedRootsFromSettings,
  NetworkShareConflictError,
  parseUncRoot,
  resolveAllowedRootsForSync,
  type NetworkShare,
} from '@syncvault/core';
import {
  MAX_PATH_LEN,
  RATE_LIMIT_NETWORK_SHARE_WRITE_MAX,
  RATE_LIMIT_WINDOW_MS,
} from '../constants.js';
import { SecretProtectionError } from '../network-share-secrets.js';
import { MAX_ALLOWED_ROOTS } from './path-policy-routes.js';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** Characters Windows refuses in an account name (plus control characters). */
// eslint-disable-next-line no-control-regex
const ACCOUNT_PART = /^[^\u0000-\u001f\\/"[\]:;|=,+*?<>]+$/;

/** `user`, `user@domain` or `DOMAIN\user`. */
const UsernameSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (u) => {
      const parts = u.split('\\');
      return parts.length <= 2 && parts.every((p) => p !== '' && ACCOUNT_PART.test(p));
    },
    { error: 'Invalid user name' },
  );

const PasswordSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((p) => !p.includes('\0'), { error: 'Invalid password' });

const CreateShareBodySchema = z
  .object({
    uncRoot: z.string().min(1).max(MAX_PATH_LEN),
    username: UsernameSchema.optional(),
    password: PasswordSchema.optional(),
  })
  .strict();

/** Omitted: keep. `null`: clear. The root never changes — unregister instead. */
const UpdateShareBodySchema = z
  .object({
    username: UsernameSchema.nullable().optional(),
    password: PasswordSchema.nullable().optional(),
  })
  .strict();

type CreateShareBody = z.infer<typeof CreateShareBodySchema>;
type UpdateShareBody = z.infer<typeof UpdateShareBodySchema>;
type IdParams = { id: string };

/** What a client sees of a share: never the blob, never timestamps it does not need. */
function toDto(share: NetworkShare): {
  id: string;
  uncRoot: string;
  username: string | null;
  hasPassword: boolean;
} {
  return {
    id: share.id,
    uncRoot: share.uncRoot,
    username: share.username,
    hasPassword: share.hasPassword,
  };
}

const WRITE_LIMIT = {
  config: {
    rateLimit: { max: RATE_LIMIT_NETWORK_SHARE_WRITE_MAX, timeWindow: RATE_LIMIT_WINDOW_MS },
  },
};

const passwordNeedsUsername = {
  error: 'A password needs a user name',
  code: 'password-needs-username',
};

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function networkShareRoutes(app: FastifyInstance): void {
  const { networkShares, settings } = app.repos;

  /** Turns a failed DPAPI step into a 500 that names the code, not the text. */
  const protectOrReply = async (
    password: string,
    reply: FastifyReply,
  ): Promise<string | undefined> => {
    try {
      return await app.networkShareSecrets.protect(password);
    } catch (err) {
      const code = err instanceof SecretProtectionError ? err.code : 'secret-protect-failed';
      app.log.error({ code }, 'Protecting a network share password failed');
      await reply.status(500).send({ error: 'The password could not be stored', code });
      return undefined;
    }
  };

  // ── GET /network-shares ──────────────────────────────────────────────────
  app.get('/network-shares', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({
      data: networkShares.findAll().map(toDto),
      // Windows only (DPAPI, SMB). The settings section says so elsewhere.
      supported: app.networkShareSecrets.supported,
    });
  });

  // ── POST /network-shares ─────────────────────────────────────────────────
  app.post(
    '/network-shares',
    WRITE_LIMIT,
    async (request: FastifyRequest<{ Body: CreateShareBody }>, reply: FastifyReply) => {
      const parsed = CreateShareBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
      }
      if (!app.networkShareSecrets.supported) {
        return reply.status(400).send({
          error:
            'Network shares are supported on Windows only — mount the share and use its folder',
          code: 'platform-unsupported',
        });
      }
      const { username, password } = parsed.data;
      const root = parseUncRoot(parsed.data.uncRoot);
      if (!root.ok) {
        return reply.status(400).send({
          error: 'Not a network share root (\\\\server\\share)',
          code: 'invalid-share-root',
          reason: root.reason,
        });
      }
      if (password !== undefined && username === undefined) {
        return reply.status(400).send(passwordNeedsUsername);
      }
      if (networkShares.findByRoot(root.value.root) !== null) {
        return reply
          .status(409)
          .send({ error: 'This share is registered already', code: 'share-exists' });
      }

      // The effective list, plus the share root unless an equal one is there.
      const current = resolveAllowedRootsForSync(settings.get('file_path_allowed_roots'));
      const listed = current.some(
        (r) => isUncPathWithin(r, root.value.root) && isUncPathWithin(root.value.root, r),
      );
      const nextRoots = listed ? current : [...current, root.value.root];
      if (nextRoots.length > MAX_ALLOWED_ROOTS) {
        return reply.status(409).send({
          error: 'The folder list is full',
          code: 'too-many-roots',
          max: MAX_ALLOWED_ROOTS,
        });
      }

      let secretBlob: string | undefined;
      if (password !== undefined) {
        secretBlob = await protectOrReply(password, reply);
        if (secretBlob === undefined) return reply;
      }

      let created: NetworkShare;
      try {
        created = app.db.transaction(() => {
          const share = networkShares.create({
            uncRoot: root.value.root,
            username: username ?? null,
            secretBlob: secretBlob ?? null,
          });
          settings.set('file_path_allowed_roots', JSON.stringify(nextRoots));
          return share;
        })();
      } catch (err) {
        if (err instanceof NetworkShareConflictError) {
          return reply
            .status(409)
            .send({ error: 'This share is registered already', code: 'share-exists' });
        }
        throw err;
      }
      request.log.info({ uncRoot: created.uncRoot, id: created.id }, 'Network share registered');
      return reply.status(201).send({ data: toDto(created) });
    },
  );

  // ── PUT /network-shares/:id ──────────────────────────────────────────────
  app.put(
    '/network-shares/:id',
    WRITE_LIMIT,
    async (
      request: FastifyRequest<{ Params: IdParams; Body: UpdateShareBody }>,
      reply: FastifyReply,
    ) => {
      const parsed = UpdateShareBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
      }
      const current = networkShares.findById(request.params.id);
      if (current === null) return reply.status(404).send({ error: 'Network share not found' });
      const { username, password } = parsed.data;

      const nextUser = username === undefined ? current.username : username;
      const nextHasPassword = password === undefined ? current.hasPassword : password !== null;
      if (nextHasPassword && nextUser === null) {
        return reply.status(400).send(passwordNeedsUsername);
      }

      let secretBlob: string | null | undefined;
      if (typeof password === 'string') {
        if (!app.networkShareSecrets.supported) {
          return reply.status(400).send({
            error: 'Network shares are supported on Windows only',
            code: 'platform-unsupported',
          });
        }
        secretBlob = await protectOrReply(password, reply);
        if (secretBlob === undefined) return reply;
      } else {
        secretBlob = password; // null clears, undefined keeps
      }

      const updated = networkShares.update(current.id, {
        ...(username === undefined ? {} : { username }),
        ...(secretBlob === undefined ? {} : { secretBlob }),
      });
      if (updated === null) return reply.status(404).send({ error: 'Network share not found' });
      request.log.info({ uncRoot: updated.uncRoot, id: updated.id }, 'Network share changed');
      return reply.send({ data: toDto(updated) });
    },
  );

  // ── DELETE /network-shares/:id ───────────────────────────────────────────
  app.delete(
    '/network-shares/:id',
    WRITE_LIMIT,
    async (request: FastifyRequest<{ Params: IdParams }>, reply: FastifyReply) => {
      const share = networkShares.findById(request.params.id);
      if (share === null) return reply.status(404).send({ error: 'Network share not found' });

      const onShare = (paths: string[]): boolean =>
        paths.some((p) => isUncPathWithin(p, share.uncRoot));
      const usedBy = [
        ...app.repos.jobs
          .findAll()
          .filter((job) => onShare(collectJobLocalPaths(job)))
          .map((job) => ({ id: job.id, name: job.name, kind: 'job' as const })),
        ...app.repos.workflows
          .findAll()
          .filter((workflow) => onShare(collectWorkflowLocalPaths(workflow)))
          .map((workflow) => ({ id: workflow.id, name: workflow.name, kind: 'workflow' as const })),
      ];
      if (usedBy.length > 0) {
        return reply.status(409).send({
          error: 'Jobs or Sicherungen still use this share',
          code: 'share-in-use',
          usedBy,
        });
      }

      app.db.transaction(() => {
        networkShares.delete(share.id);
        const stored = parseAllowedRootsFromSettings(settings.get('file_path_allowed_roots'));
        if (stored !== undefined) {
          const kept = stored.filter((r) => !isUncPathWithin(r, share.uncRoot));
          if (kept.length !== stored.length) {
            settings.set('file_path_allowed_roots', JSON.stringify(kept));
          }
        }
      })();
      request.log.info({ uncRoot: share.uncRoot, id: share.id }, 'Network share removed');
      return reply.status(204).send();
    },
  );
}
