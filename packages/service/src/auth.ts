// ---------------------------------------------------------------------------
// SyncVault — Bearer Token Auth Plugin
// ---------------------------------------------------------------------------

import crypto, { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import { isUserSid } from './windows-acl.js';
import { challengeMac, macFromHash, sha256Hex } from './auth-mac.js';

const AUTH_TOKEN_KEY = 'auth_token';
/** Paired client tokens, as `{ id, name, hash, createdAt }[]` — never the token. */
const AUTH_CLIENTS_KEY = 'auth_clients';
/** The challenge id that stands for the master token (the CLI, the embedded app). */
const MASTER_CLIENT_ID = 'master';

interface PairedClient {
  id: string;
  name: string;
  /** SHA-256 of the client token, hex. */
  hash: string;
  createdAt: string;
  /**
   * The Windows account the client was paired for (L-2). Pairing the same
   * account again revokes its earlier client instead of leaving a second
   * valid token nobody holds.
   */
  userSid?: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Which credential authenticated this request; null on public routes. */
    authKind: 'master' | 'client' | null;
  }
}

// Review 2026-11-12 #20: the HMAC helpers live in auth-mac.ts (no server deps).
export { challengeMac };

function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Which credential `provided` is: the master token, a paired client's token,
 * or neither. One implementation for the REST hook AND the WebSocket, so the
 * two can never disagree about who is authenticated. Null when no master
 * token is stored (fail closed).
 */
export type TokenIdentity = { kind: 'master' } | { kind: 'client'; clientId: string };

export function authenticateToken(
  repos: FastifyInstance['repos'],
  provided: string,
): TokenIdentity | null {
  const master = repos.settings.get(AUTH_TOKEN_KEY);
  if (!master || provided === '') return null;
  if (safeEqualHex(provided, master)) return { kind: 'master' };
  const providedHash = sha256Hex(provided);
  let matched: string | null = null;
  // Every entry compared, each in constant time — the list is short.
  for (const client of readClients(repos)) {
    if (safeEqualHex(providedHash, client.hash)) matched = client.id;
  }
  return matched === null ? null : { kind: 'client', clientId: matched };
}

/**
 * Review 2026-11-12 #1, fix run 5: a paired client controls the WHOLE
 * service. As LocalSystem that is SYSTEM on the machine, so while the service
 * runs as LocalSystem a client token is no credential at all — on REST and on
 * /ws — not only a new pairing is refused. Only the master token works (it
 * can still revoke clients); the app answers `harden-first` with "Dienst
 * härten".
 */
export function clientTokensSuspended(serviceAccount: string | undefined): boolean {
  return serviceAccount === 'localsystem';
}

/** Body of the 401 a client token gets while {@link clientTokensSuspended}. */
export const HARDEN_FIRST_REFUSAL = {
  error: 'Harden the service first (syncvault service reconfigure)',
  code: 'harden-first',
} as const;

/** Called with the id of a client the moment it is revoked. */
const revokeListeners = new Set<(clientId: string) => void>();

/** Subscribe to client revocations; returns the unsubscribe. */
export function onClientRevoked(listener: (clientId: string) => void): () => void {
  revokeListeners.add(listener);
  return () => revokeListeners.delete(listener);
}

function readClients(repos: FastifyInstance['repos']): PairedClient[] {
  const raw = repos.settings.get(AUTH_CLIENTS_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isPairedClient) : [];
  } catch {
    return [];
  }
}

function isPairedClient(value: unknown): value is PairedClient {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['id'] === 'string' &&
    typeof v['name'] === 'string' &&
    typeof v['hash'] === 'string' &&
    typeof v['createdAt'] === 'string' &&
    (v['userSid'] === undefined || typeof v['userSid'] === 'string')
  );
}

/**
 * Simple bearer-token auth plugin.
 *
 * - Checks for `Authorization: Bearer <token>` on /api/* routes.
 * - Token is stored in the settings DB (key: 'auth_token').
 * - If no token exists yet, auto-generates one on first start.
 * - Skips auth on /docs*, /ws, and root routes.
 */
export interface AuthPluginOptions {
  /** The Windows account the service runs as (service mode only). */
  serviceAccount?: 'localsystem' | 'virtual' | 'other';
}

function authPlugin(app: FastifyInstance, options: AuthPluginOptions): void {
  const repos = app.repos;

  // Auto-generate token if not present
  let token = repos.settings.get(AUTH_TOKEN_KEY);
  if (!token) {
    token = crypto.randomBytes(32).toString('hex');
    repos.settings.set(AUTH_TOKEN_KEY, token);
    app.log.info('Generated new auth token');
  }

  app.decorate('authToken', token);
  app.decorateRequest('authKind', null);

  // Add onRequest hook only for /api/* routes
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    // Skip auth for non-API routes (/health, /ws with its own token check).
    if (!isApiRequest(request)) {
      return;
    }

    const authHeader = request.headers.authorization;
    if (!authHeader) {
      return reply.status(401).send({ error: 'Missing Authorization header' });
    }

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') {
      return reply.status(401).send({ error: 'Invalid Authorization header format' });
    }

    const currentToken = repos.settings.get(AUTH_TOKEN_KEY);
    // Defense-in-depth: if the token row is missing/empty (DB corruption, a
    // manual wipe, a migration bug) the comparison below would otherwise pit
    // two zero-length buffers against each other and timingSafeEqual would
    // ACCEPT an empty bearer token. Fail closed instead of open.
    if (!currentToken) {
      return reply.status(503).send({ error: 'Service not ready' });
    }
    const identity = authenticateToken(repos, parts[1] ?? '');
    if (identity === null) return reply.status(401).send({ error: 'Invalid token' });
    if (identity.kind === 'client' && clientTokensSuspended(options.serviceAccount)) {
      return reply.status(401).send(HARDEN_FIRST_REFUSAL);
    }
    request.authKind = identity.kind;
  });

  // ── Pairing (SVC-6, review 2026-10-03) ───────────────────────────────────
  // Only the MASTER token may mint, list or revoke client tokens: in service
  // mode that is whoever can read the service database — an administrator,
  // through the elevated `syncvault service pair`.
  const requireMaster = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (request.authKind !== 'master') {
      await reply.status(403).send({ error: 'Only the service owner token may manage clients' });
    }
  };

  app.post<{ Body: { name?: unknown; userSid?: unknown } }>(
    '/api/auth/clients',
    { preHandler: requireMaster },
    async (request, reply) => {
      // Review 2026-11-12 #1: a client controls the WHOLE service. As
      // LocalSystem that is SYSTEM on the machine (an allowlisted
      // C:\Users\<Admin> suffices), so pairing waits for "Dienst härten".
      // Revoking stays allowed.
      if (clientTokensSuspended(options.serviceAccount)) {
        return reply.status(409).send(HARDEN_FIRST_REFUSAL);
      }
      const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
      if (name === '' || name.length > 64) {
        return reply.status(400).send({ error: 'name must be 1-64 characters' });
      }
      const rawSid = request.body?.userSid;
      if (rawSid !== undefined && (typeof rawSid !== 'string' || !isUserSid(rawSid))) {
        return reply.status(400).send({ error: 'userSid must be a user account SID' });
      }
      const userSid = typeof rawSid === 'string' ? rawSid : undefined;
      const token = crypto.randomBytes(32).toString('hex');
      const client: PairedClient = {
        id: crypto.randomUUID(),
        name,
        hash: sha256Hex(token),
        createdAt: new Date().toISOString(),
        ...(userSid === undefined ? {} : { userSid }),
      };
      // L-2: one client per paired account. The earlier one's hand-over file
      // is replaced by this pairing, so its token is held by nobody — revoke
      // it (and its open sockets). Clients from before `userSid` existed were
      // named after the SID by the CLI's default.
      const existing = readClients(repos);
      const superseded =
        userSid === undefined
          ? []
          : existing.filter(
              (c) => c.userSid === userSid || (c.userSid === undefined && c.name === userSid),
            );
      const kept = existing.filter((c) => !superseded.includes(c));
      repos.settings.set(AUTH_CLIENTS_KEY, JSON.stringify([...kept, client]));
      for (const old of superseded) {
        for (const revoke of revokeListeners) revoke(old.id);
      }
      // The only time the token itself ever leaves the service.
      return reply.status(201).send({ data: { id: client.id, token } });
    },
  );

  app.get('/api/auth/clients', { preHandler: requireMaster }, () => ({
    data: readClients(repos).map(({ id, name, createdAt }) => ({ id, name, createdAt })),
  }));

  app.delete<{ Params: { id: string } }>(
    '/api/auth/clients/:id',
    { preHandler: requireMaster },
    async (request, reply) => {
      const clients = readClients(repos);
      const remaining = clients.filter((c) => c.id !== request.params.id);
      if (remaining.length === clients.length) {
        return reply.status(404).send({ error: 'Unknown client' });
      }
      repos.settings.set(AUTH_CLIENTS_KEY, JSON.stringify(remaining));
      // A revoked client must lose its OPEN connections too, not only future
      // requests — its WebSocket would otherwise keep streaming job events.
      for (const revoke of revokeListeners) revoke(request.params.id);
      return reply.status(204).send();
    },
  );

  // Public on purpose: it is how a client decides whether to trust the
  // listener at all. It reveals nothing a squatter could use — an HMAC over
  // the client's own random nonce — and is rate limited PER CLIENT (H-3):
  // keyed by IP alone, any local process could 429 every paired user's
  // verification, and the app then withholds its token.
  app.get<{ Querystring: { client?: string; nonce?: string } }>(
    '/auth/challenge',
    {
      config: {
        rateLimit: {
          max: CHALLENGE_RATE_MAX,
          timeWindow: 60_000,
          keyGenerator: (request: FastifyRequest) =>
            challengeRateKey(
              (request.query as { client?: unknown }).client,
              request.ip,
              (id) => id === MASTER_CLIENT_ID || readClients(repos).some((c) => c.id === id),
            ),
        },
      },
    },
    async (request, reply) => {
      const nonce = request.query.nonce ?? '';
      if (!/^[0-9a-f]{32,128}$/i.test(nonce)) {
        return reply.status(400).send({ error: 'nonce must be 32-128 hex characters' });
      }
      const clientId = request.query.client ?? '';
      let hash: string | undefined;
      if (clientId === MASTER_CLIENT_ID) {
        const master = repos.settings.get(AUTH_TOKEN_KEY);
        hash = master ? sha256Hex(master) : undefined;
      } else {
        hash = readClients(repos).find((c) => c.id === clientId)?.hash;
      }
      if (hash === undefined) return reply.status(404).send({ error: 'Unknown client' });
      return { mac: macFromHash(hash, nonce) };
    },
  );
}

/**
 * Challenges per client and minute. The app re-verifies after every lost
 * connection and at least every 15 s; 60 leaves room for reconnect storms.
 */
export const CHALLENGE_RATE_MAX = 60;

/**
 * The rate-limit bucket of an identity challenge (H-3). A KNOWN client id —
 * `master` or a paired client — gets its own bucket, so flooding one id does
 * not lock out the others. Unknown ids share one bucket per IP: keying by
 * whatever id was sent would let a flood rotate random ids and mint itself a
 * fresh bucket per request. Paired ids are random UUIDs only their user
 * holds; the public `master` bucket can still be flooded, which costs the
 * administrator's CLI a retry, never a paired user.
 */
export function challengeRateKey(
  client: unknown,
  ip: string,
  isKnown: (id: string) => boolean,
): string {
  if (typeof client === 'string' && client !== '' && client.length <= 64 && isKnown(client)) {
    return `challenge:${ip}:${client}`;
  }
  return `challenge-unknown:${ip}`;
}

/**
 * Whether `request` targets the token-protected `/api` surface.
 *
 * Decided on the route the router actually MATCHED, never on the raw URL.
 * The router decodes the path before matching, so a raw-prefix test let
 * `/%61pi/jobs` skip auth and still reach `GET /api/jobs` (SEC-1, review
 * 2026-10-03) — full API access without a token, as SYSTEM in service mode.
 * Routing happens before `onRequest`, so `routeOptions.url` is the matched
 * pattern here. For a request that matched nothing, the DECODED path decides;
 * one that cannot be decoded is treated as protected.
 */
export function isApiRequest(request: FastifyRequest): boolean {
  const route = request.routeOptions.url;
  if (route !== undefined) return route === '/api' || route.startsWith('/api/');
  const rawPath = request.url.split('?', 1)[0] ?? '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  const path = decoded.replace(/\/+/g, '/').toLowerCase();
  return path === '/api' || path.startsWith('/api/');
}

export default fp(authPlugin, {
  name: 'syncvault-auth',
});
