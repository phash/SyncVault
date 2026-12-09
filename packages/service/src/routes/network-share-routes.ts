// ---------------------------------------------------------------------------
// SyncVault — Network share routes (WP10)
// GET    /api/network-shares      — registered shares, never a secret
// POST   /api/network-shares      — register `\\server\share` with user + password
// PUT    /api/network-shares/:id  — change user / password (never clear them)
// DELETE /api/network-shares/:id  — unregister (refused while in use)
// POST   /api/network-shares/:id/test — connect, list, probe file (10b)
// POST   /api/network-shares/test     — the same for unsaved values (10b)
// ---------------------------------------------------------------------------
// Registering a share is the consent for its folders: its root goes into the
// allowlist in the same step (like `autoGrant` for a picked folder), always as
// the FULL list (CLAUDE.md allowlist rule (a) — a delta PUT would freeze the
// computed defaults away). Unregistering removes every allowlist root on the
// share. The password is protected with DPAPI for the engine's account before
// anything is stored; a share is never stored half (no root without a share,
// no share whose password failed to protect).
//
// 10c (owner decision): user name AND password are mandatory — at POST, in
// the unsaved test, and a PUT cannot clear them (400 `credentials-required`).
// Without them the service would log on to a client-named server as the
// COMPUTER account (machine-account NTLM; on a DC a relay into the domain).
// The server name is resolved too: a name pointing at this machine is
// `loopback-share`, one that does not resolve `share-unresolvable`.
// Review A5: a share already registered under another server name (same
// share name, a resolved address in common) is 409 `share-duplicate`; one
// whose server name does not resolve now is 409 `share-identity-unresolved`
// (round 2). The unsaved test refuses a registered root (409 `share-exists`).
// Review C4: the allowlist is read again inside the registration's
// transaction, after the password was protected.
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
  RATE_LIMIT_NETWORK_SHARE_TEST_MAX,
  RATE_LIMIT_NETWORK_SHARE_WRITE_MAX,
  RATE_LIMIT_WINDOW_MS,
} from '../constants.js';
import { SecretProtectionError, type ProtectedSecret } from '../network-share-secrets.js';
import { serviceSid } from '../windows-acl.js';
import { isThisMachineShare, type ServerVerdict } from '../network-share-self.js';
import { testShareAccess } from '../network-share-test.js';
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

/**
 * What a client sees of a share: never the blob, never timestamps it does not
 * need. Review A4 / D3+: `passwordForService` — the password was protected
 * for the hardened service account (`NT SERVICE\syncvault.exe`); false means
 * it must be entered again once the service runs as that account.
 */
function toDto(share: NetworkShare): {
  id: string;
  uncRoot: string;
  username: string | null;
  hasPassword: boolean;
  passwordForService: boolean;
} {
  return {
    id: share.id,
    uncRoot: share.uncRoot,
    username: share.username,
    hasPassword: share.hasPassword,
    passwordForService: share.hasPassword && share.secretScope === serviceSid(),
  };
}

const TEST_LIMIT = {
  config: {
    rateLimit: { max: RATE_LIMIT_NETWORK_SHARE_TEST_MAX, timeWindow: RATE_LIMIT_WINDOW_MS },
  },
};

/**
 * Security finding on 10a: a share on this machine would hand out folders the
 * OS denylist refuses (C:\Windows, other profiles) under their UNC spelling.
 */
const loopbackShare = {
  error: 'A share on this computer cannot be registered — use the local folder instead',
  code: 'loopback-share',
};

const platformUnsupported = {
  error: 'Network shares are supported on Windows only — mount the share and use its folder',
  code: 'platform-unsupported',
};

const WRITE_LIMIT = {
  config: {
    rateLimit: { max: RATE_LIMIT_NETWORK_SHARE_WRITE_MAX, timeWindow: RATE_LIMIT_WINDOW_MS },
  },
};

const credentialsRequired = {
  error:
    'A network share needs a user name and a password — without them Windows would log on as this computer',
  code: 'credentials-required',
};

const folderListFull = {
  error: 'The folder list is full',
  code: 'too-many-roots',
  max: MAX_ALLOWED_ROOTS,
};

/** Thrown inside the registration transaction when the list filled up meanwhile. */
class FolderListFullError extends Error {}

const shareUnresolvable = {
  error: 'The server name of this share could not be resolved',
  code: 'share-unresolvable',
};

/** True when a raw body leaves the user name or the password out (or empty). */
function lacksCredentials(body: unknown, fields: readonly ('username' | 'password')[]): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return fields.some((f) => record[f] === undefined || record[f] === '' || record[f] === null);
}

/** The reply for a server verdict other than `remote`, if any. */
function serverRefusal(verdict: ServerVerdict): { error: string; code: string } | undefined {
  if (verdict === 'this-machine') return loopbackShare;
  if (verdict === 'unresolvable') return shareUnresolvable;
  return undefined;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function networkShareRoutes(app: FastifyInstance): void {
  const { networkShares, settings } = app.repos;

  /** Turns a failed DPAPI step into a 500 that names the code, not the text. */
  const protectOrReply = async (
    password: string,
    reply: FastifyReply,
  ): Promise<ProtectedSecret | undefined> => {
    try {
      return await app.networkShareSecrets.protect(password);
    } catch (err) {
      const code = err instanceof SecretProtectionError ? err.code : 'secret-protect-failed';
      app.log.error({ code }, 'Protecting a network share password failed');
      await reply.status(500).send({ error: 'The password could not be stored', code });
      return undefined;
    }
  };

  /** The effective allowlist plus `uncRoot`, unless an equal root is listed. */
  const nextAllowedRoots = (uncRoot: string): string[] => {
    const current = resolveAllowedRootsForSync(settings.get('file_path_allowed_roots'));
    const listed = current.some((r) => isUncPathWithin(r, uncRoot) && isUncPathWithin(uncRoot, r));
    return listed ? current : [...current, uncRoot];
  };

  /**
   * Review A5: a registered share with the same share name on a server that
   * shares an address with `uncRoot`'s (`\\nas\s` / `\\192.168.1.5\s`) —
   * one share under two names, which the lexical overlap guard reads as two.
   * `unresolvable`: the new server name does not resolve. Review round 2
   * (A5-rest): a registered same-name share whose server name does not
   * resolve now may be this very share — `{ unresolved }` (fails closed).
   */
  const sameShareElsewhere = async (
    uncRoot: string,
  ): Promise<NetworkShare | 'unresolvable' | { unresolved: NetworkShare } | undefined> => {
    const parsed = parseUncRoot(uncRoot);
    if (!parsed.ok) return undefined;
    const candidates = networkShares.findAll().filter((s) => {
      const other = parseUncRoot(s.uncRoot);
      return (
        other.ok &&
        other.value.share.toLowerCase() === parsed.value.share.toLowerCase() &&
        other.value.server.toLowerCase() !== parsed.value.server.toLowerCase()
      );
    });
    if (candidates.length === 0) return undefined;
    const mine = await app.networkShareServerAddresses(uncRoot);
    if (mine === undefined) return 'unresolvable';
    let unresolved: NetworkShare | undefined;
    for (const candidate of candidates) {
      const theirs = await app.networkShareServerAddresses(candidate.uncRoot);
      if (theirs === undefined) unresolved ??= candidate;
      else if (theirs.some((a) => mine.includes(a))) return candidate;
    }
    return unresolved === undefined ? undefined : { unresolved };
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
      if (lacksCredentials(request.body, ['username', 'password'])) {
        return reply.status(400).send(credentialsRequired);
      }
      const parsed = CreateShareBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
      }
      if (!app.networkShareSecrets.supported) {
        return reply.status(400).send(platformUnsupported);
      }
      if (isThisMachineShare(parsed.data.uncRoot)) {
        return reply.status(400).send(loopbackShare);
      }
      const { username, password } = parsed.data;
      if (username === undefined || password === undefined) {
        return reply.status(400).send(credentialsRequired);
      }
      const root = parseUncRoot(parsed.data.uncRoot);
      if (!root.ok) {
        return reply.status(400).send({
          error: 'Not a network share root (\\\\server\\share)',
          code: 'invalid-share-root',
          reason: root.reason,
        });
      }
      const refusal = serverRefusal(await app.networkShareServerCheck(root.value.root));
      if (refusal !== undefined) return reply.status(400).send(refusal);
      if (networkShares.findByRoot(root.value.root) !== null) {
        return reply
          .status(409)
          .send({ error: 'This share is registered already', code: 'share-exists' });
      }
      const duplicate = await sameShareElsewhere(root.value.root);
      if (duplicate === 'unresolvable') return reply.status(400).send(shareUnresolvable);
      if (duplicate !== undefined && 'unresolved' in duplicate) {
        return reply.status(409).send({
          error:
            'A share with this name is registered under another server name that cannot be ' +
            'resolved right now, so SyncVault cannot tell whether it is the same share — try ' +
            'again when that server is reachable',
          code: 'share-identity-unresolved',
          existing: duplicate.unresolved.uncRoot,
        });
      }
      if (duplicate !== undefined) {
        return reply.status(409).send({
          error: 'This share is registered already under another server name',
          code: 'share-duplicate',
          existing: duplicate.uncRoot,
        });
      }

      if (nextAllowedRoots(root.value.root).length > MAX_ALLOWED_ROOTS) {
        return reply.status(409).send(folderListFull);
      }

      const secret = await protectOrReply(password, reply);
      if (secret === undefined) return reply;

      let created: NetworkShare;
      try {
        created = app.db.transaction(() => {
          // Review C4: the list is read again HERE — a folder granted while
          // the password was being protected (an await) must survive.
          const nextRoots = nextAllowedRoots(root.value.root);
          if (nextRoots.length > MAX_ALLOWED_ROOTS) throw new FolderListFullError();
          const share = networkShares.create({
            uncRoot: root.value.root,
            username,
            secretBlob: secret.blob,
            secretScope: secret.scope,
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
        if (err instanceof FolderListFullError) return reply.status(409).send(folderListFull);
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
      // `''` would fail the schema with a generic message: say what is wrong.
      const raw: unknown = request.body;
      if (
        typeof raw === 'object' &&
        raw !== null &&
        (['username', 'password'] as const).some((f) => (raw as Record<string, unknown>)[f] === '')
      ) {
        return reply.status(400).send(credentialsRequired);
      }
      const parsed = UpdateShareBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
      }
      const current = networkShares.findById(request.params.id);
      if (current === null) return reply.status(404).send({ error: 'Network share not found' });
      if (isThisMachineShare(current.uncRoot)) {
        return reply.status(400).send(loopbackShare);
      }
      const { username, password } = parsed.data;
      // 10c: a share keeps its credentials; a row without a password (older
      // build, restore) may only GET one.
      if (username === null || password === null) {
        return reply.status(400).send(credentialsRequired);
      }
      const nextUser = username ?? current.username;
      if (nextUser === null) return reply.status(400).send(credentialsRequired);

      let secret: ProtectedSecret | undefined;
      if (password !== undefined) {
        if (!app.networkShareSecrets.supported) {
          return reply.status(400).send(platformUnsupported);
        }
        const refusal = serverRefusal(await app.networkShareServerCheck(current.uncRoot));
        if (refusal !== undefined) return reply.status(400).send(refusal);
        secret = await protectOrReply(password, reply);
        if (secret === undefined) return reply;
      }

      const updated = networkShares.update(current.id, {
        ...(username === undefined ? {} : { username }),
        ...(secret === undefined ? {} : { secretBlob: secret.blob, secretScope: secret.scope }),
      });
      if (updated === null) return reply.status(404).send({ error: 'Network share not found' });
      request.log.info({ uncRoot: updated.uncRoot, id: updated.id }, 'Network share changed');
      return reply.send({ data: toDto(updated) });
    },
  );

  // ── POST /network-shares/:id/test ────────────────────────────────────────
  // In the engine process, so in service mode AS THE SERVICE ACCOUNT: the
  // question is whether a run will reach the share, not whether the
  // signed-in user can.
  app.post(
    '/network-shares/:id/test',
    TEST_LIMIT,
    async (request: FastifyRequest<{ Params: IdParams }>, reply: FastifyReply) => {
      const connector = app.networkShareConnector;
      if (!connector.supported) return reply.status(400).send(platformUnsupported);
      const share = networkShares.findById(request.params.id);
      if (share === null) return reply.status(404).send({ error: 'Network share not found' });
      if (isThisMachineShare(share.uncRoot)) return reply.status(400).send(loopbackShare);
      const answer = await testShareAccess(share.uncRoot, () =>
        connector.acquireForPaths([share.uncRoot]),
      );
      request.log.info({ uncRoot: share.uncRoot, result: answer.result }, 'Network share tested');
      return reply.send({ data: answer });
    },
  );

  // ── POST /network-shares/test ────────────────────────────────────────────
  // Unsaved values, so the dialog can test before it registers anything.
  app.post(
    '/network-shares/test',
    TEST_LIMIT,
    async (request: FastifyRequest<{ Body: CreateShareBody }>, reply: FastifyReply) => {
      if (lacksCredentials(request.body, ['username', 'password'])) {
        return reply.status(400).send(credentialsRequired);
      }
      const parsed = CreateShareBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
      }
      const connector = app.networkShareConnector;
      if (!connector.supported) return reply.status(400).send(platformUnsupported);
      if (isThisMachineShare(parsed.data.uncRoot)) return reply.status(400).send(loopbackShare);
      const root = parseUncRoot(parsed.data.uncRoot);
      if (!root.ok) {
        return reply.status(400).send({
          error: 'Not a network share root (\\\\server\\share)',
          code: 'invalid-share-root',
          reason: root.reason,
        });
      }
      const { username, password } = parsed.data;
      if (username === undefined || password === undefined) {
        return reply.status(400).send(credentialsRequired);
      }
      const uncRoot = root.value.root;
      // Review round 2, R2: a registered root is tested through its
      // registration (`/:id/test`) — the unsaved values would take over the
      // share's connection entry for a run holding it at the same time.
      if (networkShares.findByRoot(uncRoot) !== null) {
        return reply.status(409).send({
          error: 'This share is registered already — test it from its entry in the list',
          code: 'share-exists',
        });
      }
      const verdict = await app.networkShareServerCheck(uncRoot);
      if (verdict === 'this-machine') return reply.status(400).send(loopbackShare);
      if (verdict === 'unresolvable') {
        return reply.send({
          data: { result: 'unreachable', detail: shareUnresolvable.error },
        });
      }
      const answer = await testShareAccess(
        uncRoot,
        async () => (await connector.acquireCredentials({ uncRoot, username, password })).lease,
        undefined,
        { unsaved: true },
      );
      request.log.info({ uncRoot, result: answer.result }, 'Unsaved network share tested');
      return reply.send({ data: answer });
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
