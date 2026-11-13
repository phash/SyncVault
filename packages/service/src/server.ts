// ---------------------------------------------------------------------------
// SyncVault — Fastify Server Factory
// ---------------------------------------------------------------------------

import path from 'node:path';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { scrubTokenFromUrl, withRedactDefaults } from './logger-config.js';
import { RATE_LIMIT_GLOBAL_MAX, RATE_LIMIT_WINDOW_MS, SERVICE_BASE_URL } from './constants.js';
import {
  createDatabase,
  JobRepository,
  RunRepository,
  LogRepository,
  UndoRepository,
  SettingsRepository,
  WorkflowRepository,
  KnownHostsRepository,
  BackupArtifactRepository,
} from '@syncvault/core';
import type { Database, DamagedRowInfo } from '@syncvault/core';
import { SyncEngineService } from './services/sync-engine-service.js';
import { migrateLegacyEmailSettings } from './settings-keys.js';
import { attachEmailNotifications } from './services/email-notifier.js';
import { initFileLogger, getFileLogger } from './logger.js';
import authPlugin, { authenticateToken, type TokenIdentity } from './auth.js';
import jobRoutes from './routes/job-routes.js';
import runRoutes from './routes/run-routes.js';
import settingsRoutes from './routes/settings-routes.js';
import emailRoutes from './routes/email-routes.js';
import verificationRoutes from './routes/verification-routes.js';
import mobileRoutes from './routes/mobile-routes.js';
import photoRoutes from './routes/photo-routes.js';
import companionRoutes from './routes/companion-routes.js';
import relayRoutes from './routes/relay-routes.js';
import wsRoutes from './routes/ws-routes.js';
import workflowRoutes from './routes/workflow-routes.js';
import aiRoutes, { migrateAiKeysToKeytar } from './routes/ai-routes.js';
import pathPolicyRoutes from './routes/path-policy-routes.js';
import knownHostsRoutes from './routes/known-hosts-routes.js';
import backupRoutes from './routes/backup-routes.js';
import backupStagingRoutes from './routes/backup-staging-routes.js';

// ---------------------------------------------------------------------------
// Repositories type
// ---------------------------------------------------------------------------

export interface Repositories {
  jobs: JobRepository;
  runs: RunRepository;
  logs: LogRepository;
  undo: UndoRepository;
  settings: SettingsRepository;
  workflows: WorkflowRepository;
  knownHosts: KnownHostsRepository;
  /** Ledger of Sicherung artifacts — the only authority the workflow
   *  `retention` step consults before deleting a backup. */
  backupArtifacts: BackupArtifactRepository;
}

// ---------------------------------------------------------------------------
// Fastify type augmentation
// ---------------------------------------------------------------------------

declare module 'fastify' {
  interface FastifyInstance {
    repos: Repositories;
    syncEngine: SyncEngineService;
    authToken: string;
    db: Database.Database;
    dataDir: string;
    /** Where the executor puts undo backups; '' when undo is not configured. */
    undoDir: string;
    appVersion: string;
  }
}

// ---------------------------------------------------------------------------
// Server options
// ---------------------------------------------------------------------------

export interface ServerOptions {
  dbPath?: string;
  /**
   * Who hosts this server, reported by `/health`. The desktop app reads it
   * when port 7432 is already taken: `'service'` means the Windows Service
   * owns the port and the app must pair with it instead of using its own
   * embedded server. Defaults to `'app'`.
   */
  mode?: 'app' | 'service';
  /**
   * The Windows account the service runs as, reported by `/health` so the
   * desktop app can offer the switch to the virtual account ("Dienst
   * härten") while it still runs as LocalSystem.
   */
  serviceAccount?: 'localsystem' | 'virtual';
  /**
   * Fastify logger configuration. Pass `false` to disable (default for the
   * embedded Electron server) or a Pino config object to customize serializers
   * / levels. A plain `true` enables the default Pino logger.
   */
  logger?: FastifyServerOptions['logger'];
  enableAuth?: boolean;
  logDir?: string;
  /**
   * STABILITY-H3 / ENGINE-B2 (v0.2.3): absolute path where the sync engine
   * writes undo backups before overwriting or deleting destination files.
   * When set, the executor moves the original file into
   * `<undoDir>/<runId>/<relativePath>` and emits `undo-backup-moved` as soon
   * as the file is in the trash; `SyncEngineService` writes the `undo_items`
   * row right then (ENG-6: no batching a crash could lose), so the Undo page
   * UI actually works.
   *
   * When unset (the test default), backups are skipped entirely — existing
   * unit tests that don't care about Undo keep passing. Production callers
   * should always pass a path inside the user-data directory.
   */
  undoDir?: string;
  /**
   * Enable Swagger/OpenAPI docs at `/docs`. Defaults to `true` in development
   * (NODE_ENV !== 'production') and `false` in production. Pass `false`
   * explicitly in the embedded Electron server to avoid loading the swagger
   * packages in packaged builds.
   */
  enableDocs?: boolean;
  /**
   * C1 (audit v0.4.2): gate the Companion PWA behind an explicit opt-in.
   * The companion HTML currently ships without auth while its fetch targets
   * (`/api/mobile/*`) do require auth — which means the page is either
   * silently broken in production or a DNS-rebinding-friendly open door
   * depending on how a future fix lands. Until the signed-pairing flow
   * (SEC-L09 backlog) ships, the feature must be opt-in. Default: false.
   */
  enableCompanion?: boolean;
  /**
   * C2 (audit v0.4.2): gate the relay WebSocket behind an explicit opt-in.
   * The current relay protocol trusts client-supplied `peerId` with no
   * identity binding, which allows a peer-impersonation attack by anyone
   * who has the service bearer token. Until ed25519 peer identities land
   * (SEC-L09 backlog), the relay must be opt-in. Default: false.
   */
  enableRelay?: boolean;
  appVersion?: string;
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/** Hostnames the loopback-only service answers to, whatever the port. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Review 2026-11-12 #18: how long `close()` waits for aborted runs to let go
 * before it closes the database. Short: every caller bounds `close()` itself.
 */
export const SHUTDOWN_DRAIN_MS = 2_000;

/**
 * Whether a `Host` header names this machine's loopback interface. The port
 * is irrelevant to rebinding (the attacker picks the name, not the port), and
 * a missing header — HTTP/1.0 — is refused.
 */
export function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined || host === '') return false;
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  return LOOPBACK_HOSTS.has((name ?? '').toLowerCase());
}

/**
 * The bucket a request is rate-limited in.
 *
 * SEC-20 (review 2026-10-03): every caller of this loopback-only service is
 * 127.0.0.1, so keying by IP alone put the desktop app in one bucket with any
 * other local process — a script sending junk could 429 the GUI. A request
 * that presents a VALID token — the master token or a paired client's — gets a
 * bucket named after that identity (never after the secret). Anything else —
 * no header, a wrong token — stays in the IP bucket: keying by whatever token was sent
 * would let a flood rotate random headers and mint itself a fresh bucket per
 * request.
 */
export function rateLimitKey(
  authorization: string | undefined,
  ip: string,
  identify: (token: string) => TokenIdentity | null,
  queryToken?: string,
): string {
  // Review 2026-11-12 #44: the WebSocket upgrade carries its token in the
  // query (browsers cannot set a header there). Same rule: only a VALID
  // token names a bucket; the header, when present, wins.
  if (!authorization) {
    if (queryToken === undefined || queryToken === '') return ip;
    const identity = identify(queryToken);
    if (identity === null) return ip;
    return identity.kind === 'master' ? 'auth:master' : `auth:client:${identity.clientId}`;
  }
  const [scheme, provided] = authorization.split(' ');
  if (scheme !== 'Bearer' || provided === undefined || provided === '') return ip;
  // M-1 (review 2026-10-04): the same `authenticateToken` the auth hook uses,
  // so a PAIRED client — the normal caller in service mode — gets a bucket of
  // its own (keyed by its id, never by the secret) instead of the IP bucket.
  const identity = identify(provided);
  if (identity === null) return ip;
  return identity.kind === 'master' ? 'auth:master' : `auth:client:${identity.clientId}`;
}

export async function createServer(options?: ServerOptions): Promise<FastifyInstance> {
  // CODE-C1: always merge the shared redact defaults into the logger option
  // so callers passing `logger: true` (or omitting it entirely) don't end up
  // with an unredacted Pino default that would log Authorization headers and
  // credential body fields verbatim.
  const app = Fastify({
    logger: withRedactDefaults(options?.logger),
  });

  // Tolerate empty body with Content-Type: application/json (e.g. DELETE
  // requests). Every other body goes to Fastify's own parser (review
  // 2026-11-12 #152): a malformed body is a 400 with a generic message —
  // the raw SyntaxError was a 500 whose log line quoted part of the body —
  // and `__proto__` / `constructor` keys are refused.
  const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (typeof body === 'string' && body.length === 0) {
      done(null, undefined);
      return;
    }
    // With a `done` callback the parser returns nothing; the type also allows a promise.
    void defaultJsonParser(req, typeof body === 'string' ? body : body.toString('utf8'), done);
  });

  // Initialise file logger (when logDir is provided)
  if (options?.logDir) {
    initFileLogger(options.logDir);
    getFileLogger().info('SyncVault service starting');
  }

  // SEC-3 (review 2026-10-03): DNS rebinding. CORS does not stop it — a page
  // whose own hostname has been re-pointed at 127.0.0.1 is same-origin with
  // itself, and its requests carry its OWN hostname in `Host`. The service
  // only ever listens on loopback, so anything not addressed to a loopback
  // name is refused before auth, rate limiting or routing see it.
  app.addHook('onRequest', async (request, reply) => {
    if (!isLoopbackHost(request.headers.host)) {
      return reply.status(421).send({ error: 'Misdirected request' });
    }
  });

  // Register plugins
  await app.register(cors, {
    // H-1: only the bind address. A page at http://localhost:7432 may be served
    // by whoever holds [::1]:7432, not by this service.
    origin: [SERVICE_BASE_URL],
  });
  await app.register(rateLimit, {
    global: true,
    max: RATE_LIMIT_GLOBAL_MAX,
    timeWindow: RATE_LIMIT_WINDOW_MS,
    // Applies to the per-route overrides too: they inherit the key generator.
    // `repos` is decorated further down; by the time a request arrives it is
    // there (and a test server without auth simply has no token row → IP).
    keyGenerator: (request) =>
      rateLimitKey(
        request.headers.authorization,
        request.ip,
        (token) => (app.hasDecorator('repos') ? authenticateToken(app.repos, token) : null),
        // #44: the MATCHED route decides (SEC-1), never the raw URL.
        request.routeOptions.url === '/ws'
          ? (new URL(request.url, SERVICE_BASE_URL).searchParams.get('token') ?? undefined)
          : undefined,
      ),
    errorResponseBuilder: (_req, context) => ({
      statusCode: 429,
      error: 'Too Many Requests',
      message: `Rate limit exceeded. Retry after ${Math.ceil(context.ttl / 1000)}s.`,
    }),
  });
  // Load Swagger/OpenAPI docs only when enabled (dev by default, disabled in
  // production builds via explicit enableDocs: false). Dynamic imports keep
  // the swagger packages out of the require-time module graph so they can be
  // safely excluded from the packaged Electron ASAR.
  //
  // SEC-H3 (audit v0.4.2): previously the docs were ALSO unauthenticated in
  // dev — served outside the /api prefix, so the auth hook never fired.
  // That leaked the full API surface to any browser tab that could reach
  // http://localhost:7432 (DNS-rebinding-friendly discovery accelerator,
  // even though the actual routes still require bearer auth). Two fixes:
  //   1. Require an explicit SYNCVAULT_ALLOW_DOCS=1 env var to even load
  //      the swagger packages — default OFF even in dev so a contributor
  //      who doesn't need them doesn't expose them.
  //   2. When docs ARE loaded, mount the swagger-ui at /api/docs so the
  //      bearer-auth hook covers it too.
  const docsExplicit = options?.enableDocs;
  const docsEnvAllow = process.env['SYNCVAULT_ALLOW_DOCS'] === '1';
  const docsEnabled =
    docsExplicit !== undefined
      ? docsExplicit
      : process.env['NODE_ENV'] !== 'production' && docsEnvAllow;
  // Review 2026-11-12 #205: the swagger packages are devDependencies, so a
  // packaged build does not carry them. Enabling docs there must not stop the
  // service from starting.
  const docs = docsEnabled
    ? await Promise.all([import('@fastify/swagger'), import('@fastify/swagger-ui')]).catch(
        (err: unknown) => {
          app.log.warn({ err }, 'API docs requested, but the swagger packages are not installed');
          return undefined;
        },
      )
    : undefined;
  if (docs) {
    const [{ default: swagger }, { default: swaggerUi }] = docs;
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'SyncVault API',
          description: 'Backup & Synchronisation API',
          version: options?.appVersion ?? 'unknown',
        },
      },
    });
    // /api/docs so the bearer-auth onRequest hook (which guards /api/*)
    // covers the swagger UI. Fetching /api/docs without a token → 401.
    await app.register(swaggerUi, { routePrefix: '/api/docs' });
  }
  await app.register(websocket);

  // Initialize database
  const db = createDatabase(options?.dbPath ?? ':memory:');

  // Review 2026-11-12 #195: a job or Sicherung whose JSON cannot be read is
  // left out of every list (the others still run) and named here, in the
  // file log support reads and in the console log.
  const onDamagedRow = (info: DamagedRowInfo): void => {
    const msg = `Damaged ${info.table === 'jobs' ? 'job' : 'Sicherung'} "${info.name}" (${info.id}) skipped: column ${info.column} could not be read`;
    getFileLogger().error(msg, { ...info });
    app.log.error({ ...info }, msg);
  };

  // Create repositories
  const repos: Repositories = {
    jobs: new JobRepository(db, { onDamagedRow }),
    runs: new RunRepository(db),
    logs: new LogRepository(db),
    undo: new UndoRepository(db),
    settings: new SettingsRepository(db),
    workflows: new WorkflowRepository(db, { onDamagedRow }),
    knownHosts: new KnownHostsRepository(db),
    backupArtifacts: new BackupArtifactRepository(db),
  };

  app.decorate('repos', repos);
  app.decorate('db', db);
  const resolvedDbPath = options?.dbPath ?? ':memory:';
  app.decorate('dataDir', resolvedDbPath === ':memory:' ? '' : path.dirname(resolvedDbPath));
  app.decorate('appVersion', options?.appVersion ?? 'unknown');
  app.decorate('undoDir', options?.undoDir ?? '');

  // One-shot migration: move any scrypt-encrypted AI keys to OS keyring (SEC-H3).
  // No-op after first pass (already-migrated entries are '***').
  // Skip in tests — test DBs don't contain legacy encrypted keys and real
  // keytar calls would hit the OS keyring during test runs.
  //
  // CODE-C2: route all migration warnings through the shared Winston file
  // logger so they land in the same app-*.log stream as the rest of the
  // service instead of vanishing into stderr.
  // START-03 (v0.5.x): the keytar migration is a one-shot. Once it has run
  // successfully we set a settings flag and skip the keyring entirely on every
  // later boot — previously each boot paid DB reads per provider key plus at
  // least one (cold-libsecret / Credential-Manager) keyring round-trip even
  // though it was a no-op after the first run, on the cold-start critical path.
  if (options?.dbPath !== ':memory:' && repos.settings.get('ai_keys_migrated') !== 'true') {
    const fileLogger = getFileLogger();
    // STABILITY-L5 (v0.2.3): `await` the migration instead of
    // fire-and-forget. Before v0.2.3 requests that hit AI routes in the
    // first ~100 ms of server uptime saw `null` keys because
    // `buildProviderConfig` only reads from keytar and the migration
    // hadn't finished yet. Awaiting guarantees the keyring is populated
    // before `createServer()` returns control to the caller — the
    // caller then calls `app.listen()` and by that point everything's
    // consistent.
    try {
      // Only a migration that moved every pending key is final. Without a
      // usable keyring the rows stay as they are and the next start retries.
      if (await migrateAiKeysToKeytar(repos, fileLogger)) {
        repos.settings.set('ai_keys_migrated', 'true');
      }
    } catch (err: unknown) {
      fileLogger.warn('AI key migration failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // SVC-5: the settings page used to save SMTP config under camelCase keys the
  // EmailService never read. Move them to the canonical keys (and the
  // plaintext camelCase password out of an unredacted row) before any route
  // can serve them.
  migrateLegacyEmailSettings(repos.settings);

  // Create sync engine service
  // STABILITY-H3 (v0.2.3): pass undoDir through so the executor actually
  // writes undo backups AND the UndoRepository gets populated.
  const syncEngine = new SyncEngineService(repos, app, {
    undoDir: options?.undoDir,
    // 0.10.4 §C.1: decides the default work folder for archives.
    serviceMode: options?.mode === 'service',
  });
  app.decorate('syncEngine', syncEngine);
  // SVC-5: completion / failure mails. Reads the enable flag per event.
  attachEmailNotifications(syncEngine, repos);

  // Register auth plugin (optional, enabled by default)
  if (options?.enableAuth !== false) {
    await app.register(authPlugin);
  }

  // C1/C2 (audit v0.4.2): companion + relay default OFF. See ServerOptions
  // doc blocks above. Callers that genuinely need them (explicit user
  // opt-in, an internal staging environment, etc.) pass `true`.
  const enableCompanion = options?.enableCompanion === true;
  const enableRelay = options?.enableRelay === true;

  // Register routes in parallel — order within this batch is not significant
  // (auth plugin is already registered above, so all hooks are in place).
  // Fastify's `register()` returns `FastifyInstance & PromiseLike` (chain-
  // able), not a plain Promise, so use `PromiseLike<unknown>` as the array
  // element type.
  const registrations: Array<PromiseLike<unknown>> = [
    app.register(jobRoutes, { prefix: '/api' }),
    app.register(runRoutes, { prefix: '/api' }),
    app.register(settingsRoutes, { prefix: '/api' }),
    app.register(emailRoutes, { prefix: '/api' }),
    app.register(verificationRoutes, { prefix: '/api' }),
    app.register(photoRoutes, { prefix: '/api' }),
    app.register(wsRoutes),
    app.register(workflowRoutes, { prefix: '/api' }),
    app.register(aiRoutes, { prefix: '/api' }),
    app.register(pathPolicyRoutes, { prefix: '/api' }),
    app.register(knownHostsRoutes, { prefix: '/api' }),
    app.register(backupRoutes, { prefix: '/api' }),
    app.register(backupStagingRoutes, { prefix: '/api' }),
  ];
  if (enableCompanion) {
    registrations.push(
      app.register(companionRoutes),
      app.register(mobileRoutes, { prefix: '/api' }),
    );
  }
  if (enableRelay) {
    registrations.push(app.register(relayRoutes));
  }
  await Promise.all(registrations);

  // SEC-B3 + A-3 (audit v0.4.2 re-review): global error handler. Fastify's
  // default handler echoes `err.message` back to the client — for Node fs
  // errors that message includes the absolute path (e.g.
  // `EACCES: permission denied, open '/home/user/Documents/secret.txt'`),
  // leaking filesystem layout to anyone who can observe the response body
  // (browser dev tools, any XSS). The handler below logs the full error
  // server-side via Pino and returns a sanitised payload to the client:
  //   - keep `statusCode` and user-provided validation messages (Fastify
  //     rate-limit / schema errors set these explicitly)
  //   - for unhandled errors, return just the errno code if present,
  //     otherwise a generic 'internal' marker
  //
  // ── HTTP error-envelope convention (CLEAN-05) ─────────────────────────────
  // There are two shapes in this codebase and exactly one rule for choosing:
  //
  //   1. DEFAULT — throw a typed error and let THIS handler shape the envelope.
  //      For a genuine domain failure, throw a `SyncVaultError` subclass
  //      (e.g. `AiProviderError` from `service-errors.ts`); for a client-facing
  //      4xx, throw an error with `statusCode` set and a safe, path-free
  //      `message`. The handler forwards 4xx messages verbatim and reduces 5xx
  //      to `{ error: 'Internal server error', code }`. This is the preferred
  //      style for new code and avoids two divergent conventions.
  //
  //   2. RESERVED — return a bare `{ error, code }` (message stripped) DIRECTLY
  //      from the handler. This is ONLY for filesystem routes whose error
  //      messages embed absolute paths (photo-routes `/plan` + `/execute`, the
  //      undo restore path). There the point IS to drop `err.message`, so those
  //      routes build the envelope themselves rather than re-leaking the path
  //      through the typed-throw path. Do NOT remove that stripping.
  app.setErrorHandler((err, request, reply) => {
    // SVC-19: the raw URL of a WebSocket upgrade carries `?token=`; the
    // `req` serializer scrubs it, but this explicit field bypassed that.
    request.log.error({ err, url: scrubTokenFromUrl(request.url) }, 'unhandled request error');
    const typedErr = err as { statusCode?: number; message?: string; code?: string };
    const statusRaw = typedErr.statusCode;
    const status = typeof statusRaw === 'number' && statusRaw >= 400 ? statusRaw : 500;
    if (status < 500) {
      // 4xx errors set by route-level code (Zod, rate-limit, auth) are safe
      // to forward — the message is already scrubbed at the call site.
      const msg = typeof typedErr.message === 'string' ? typedErr.message : 'Bad request';
      return reply.status(status).send({ error: msg });
    }
    const code = typeof typedErr.code === 'string' ? typedErr.code : 'INTERNAL';
    // With `logger: false` (the desktop app) the line above goes nowhere:
    // also write it to the log file. The matched route pattern, never the raw
    // URL (SVC-19); 4xx stay out — they are answers, not failures.
    getFileLogger().error('Unhandled request error', {
      route: request.routeOptions.url,
      method: request.method,
      code,
      err,
    });
    return reply.status(500).send({
      error: 'Internal server error',
      code,
    });
  });

  // Health check endpoint. Review 2026-11-12 #44: no rate limit — a
  // constant-cost read with no secrets. In the shared IP bucket any local
  // process could drain it, and the app then showed the service as
  // unreachable and `service reconfigure` rolled its hardening back.
  app.get('/health', { config: { rateLimit: false } }, () => {
    return {
      status: 'ok',
      version: app.appVersion,
      mode: options?.mode ?? 'app',
      ...(options?.serviceAccount === undefined ? {} : { serviceAccount: options.serviceAccount }),
      uptime: process.uptime(),
    };
  });

  // Graceful shutdown
  app.addHook('onClose', async () => {
    getFileLogger().info('SyncVault service shutting down');
    syncEngine.stop();
    // Review 2026-11-12 #18: a file already in flight still lands and needs
    // the database for its undo / ledger row — wait (briefly) for the runs.
    await syncEngine.drain(SHUTDOWN_DRAIN_MS);
    db.close();
  });

  return app;
}
