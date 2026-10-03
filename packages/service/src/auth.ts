// ---------------------------------------------------------------------------
// SyncVault — Bearer Token Auth Plugin
// ---------------------------------------------------------------------------

import crypto, { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';

const AUTH_TOKEN_KEY = 'auth_token';

/**
 * Simple bearer-token auth plugin.
 *
 * - Checks for `Authorization: Bearer <token>` on /api/* routes.
 * - Token is stored in the settings DB (key: 'auth_token').
 * - If no token exists yet, auto-generates one on first start.
 * - Skips auth on /docs*, /ws, and root routes.
 */
function authPlugin(app: FastifyInstance): void {
  const repos = app.repos;

  // Auto-generate token if not present
  let token = repos.settings.get(AUTH_TOKEN_KEY);
  if (!token) {
    token = crypto.randomBytes(32).toString('hex');
    repos.settings.set(AUTH_TOKEN_KEY, token);
    app.log.info('Generated new auth token');
  }

  app.decorate('authToken', token);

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
    const provided = Buffer.from(parts[1] ?? '', 'utf8');
    const actual = Buffer.from(currentToken, 'utf8');
    if (provided.length !== actual.length || !timingSafeEqual(provided, actual)) {
      return reply.status(401).send({ error: 'Invalid token' });
    }
  });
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
