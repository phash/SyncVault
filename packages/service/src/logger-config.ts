// ---------------------------------------------------------------------------
// SyncVault — shared Pino logger configuration (CODE-C1)
// ---------------------------------------------------------------------------
// Centralizes the Pino `redact` paths and the `req` serializer so that any
// caller of `createServer({ logger: ... })` ends up with the same secret
// scrubbing behaviour regardless of whether they pass `true`, an object,
// or nothing at all.
//
// Before this file existed, the redact config lived only in `start.ts`
// (the dev/external entry point). A caller passing `logger: true` through
// the factory would have received an unredacted default Pino logger, which
// is a silent secret-leak footgun. The shared `withRedactDefaults()` helper
// fixes that by merging the defaults into whatever logger option is passed.
//
// Callers that genuinely want a different redact config can still override
// by passing `logger: { redact: { ... } }` explicitly — the merge respects
// a caller-supplied `redact` and does NOT clobber it.
// ---------------------------------------------------------------------------

import type { FastifyRequest, FastifyServerOptions } from 'fastify';

/**
 * Pino redact paths applied to every SyncVault log record. Covers request
 * headers, request body credential fields, query-string tokens, and
 * response-body token fields (some routes return the auth token on create).
 *
 * Adding a new credential field? Add it here so every logger across the
 * monorepo picks it up at the next boot — not just the dev entry point.
 */
export const LOGGER_REDACT_PATHS: readonly string[] = [
  // Request headers
  'req.headers.authorization',
  'req.headers.cookie',
  // Request body — API keys and credentials
  'req.body.password',
  'req.body.smtp_pass',
  'req.body.smtpPass',
  'req.body.apiKey',
  'req.body.key',
  'req.body.anthropicKey',
  'req.body.openaiKey',
  'req.body.geminiKey',
  'req.body.customKey',
  'req.body.mistralKey',
  'req.body.privateKey',
  'req.body.passphrase',
  'req.body.ftpPassword',
  'req.body.sftpPassword',
  // Job source/destination credentials (FTP/SFTP location fields).
  // Pino fast-redact does NOT recurse; every nested path must be listed.
  // H1 (v0.4.2 audit): before these paths existed, a single POST /api/jobs
  // with an SFTP destination wrote the raw privateKey into app-*.log.
  'req.body.source.password',
  'req.body.source.privateKey',
  'req.body.source.passphrase',
  'req.body.destination.password',
  'req.body.destination.privateKey',
  'req.body.destination.passphrase',
  // Query string — defense-in-depth over the URL serializer below
  'req.query.token',
  // Response body — some routes return the token on create
  'res.body.token',
  'res.body.authToken',
  // Response body — job CRUD returns source/destination verbatim.
  // Single-object responses (GET /jobs/:id, POST /jobs, PUT /jobs/:id).
  'res.body.data.source.password',
  'res.body.data.source.privateKey',
  'res.body.data.source.passphrase',
  'res.body.data.destination.password',
  'res.body.data.destination.privateKey',
  'res.body.data.destination.passphrase',
  // Array responses (GET /jobs). fast-redact `[*]` = array index wildcard.
  'res.body.data[*].source.password',
  'res.body.data[*].source.privateKey',
  'res.body.data[*].source.passphrase',
  'res.body.data[*].destination.password',
  'res.body.data[*].destination.privateKey',
  'res.body.data[*].destination.passphrase',
];

/**
 * Full Pino redact config — `paths` + censor + `remove: false` to preserve
 * the log record shape for parsing by external log aggregators.
 */
export const LOGGER_REDACT_CONFIG = {
  paths: [...LOGGER_REDACT_PATHS],
  censor: '[REDACTED]',
  remove: false,
} as const;

/**
 * Replace the value of every `token` query parameter in a raw request URL.
 * The WebSocket upgrade carries the bearer token as `?token=`, so any code
 * path that logs `request.url` must go through this first.
 */
export function scrubTokenFromUrl(url: string): string {
  return url.replace(/([?&])token=[^&]*/g, '$1token=[REDACTED]');
}

/**
 * `req` serializer that strips `?token=...` from the URL before logging.
 * Defense-in-depth: the `req.query.token` redact path handles parsed query
 * state, but Fastify's default `req` serializer logs the raw URL string too.
 */
export function loggerReqSerializer(request: FastifyRequest): Record<string, unknown> {
  const scrubbed = scrubTokenFromUrl(request.url);
  return {
    method: request.method,
    url: scrubbed,
    hostname: request.hostname,
    remoteAddress: request.ip,
    remotePort: request.socket.remotePort,
  };
}

/**
 * Merge the shared redact defaults and `req` serializer into a caller-supplied
 * Fastify logger option. Handles the three variants:
 *
 * - `undefined` / `true` → returns a new object with `level: 'info'`, the
 *   serializer, and the redact config.
 * - `false` → returned unchanged; callers that explicitly disable logging
 *   have made a deliberate choice (e.g. test helpers) and we respect it.
 * - plain object → returned with the serializer and redact defaults merged
 *   in. A caller-supplied `redact` wins over the defaults (explicit override);
 *   a caller-supplied `serializers.req` also wins.
 */
export function withRedactDefaults(
  logger: FastifyServerOptions['logger'],
): FastifyServerOptions['logger'] {
  if (logger === false) return false;

  const base = logger === undefined || logger === true ? { level: 'info' } : { ...logger };

  // Narrow the type so we can extend the object safely.
  const merged = base as Record<string, unknown>;

  // Merge serializers — caller's req serializer wins if provided
  const existingSerializers = (merged['serializers'] as Record<string, unknown> | undefined) ?? {};
  merged['serializers'] = {
    req: loggerReqSerializer,
    ...existingSerializers,
  };

  // Caller-provided redact wins, otherwise apply the defaults
  if (merged['redact'] === undefined) {
    merged['redact'] = { ...LOGGER_REDACT_CONFIG };
  }

  return merged;
}
