// ---------------------------------------------------------------------------
// SyncVault — Service-wide constants
// ---------------------------------------------------------------------------
// Single source of truth for numeric literals that are duplicated across the
// service package: the localhost service port, rate-limit windows + per-route
// caps (security controls — keep auditable in one place), pagination clamps,
// and request size/batch bounds. Changing a value here changes it everywhere
// that imports the constant, removing the "one call site silently diverges"
// drift risk the v0.1.9 audit flagged (CLEAN-04 / CLEAN-08 / CLEAN-10).
// ---------------------------------------------------------------------------

// ── Service port + derived loopback URLs ───────────────────────────────────
// The service and the embedded server bind to 127.0.0.1:7432, and every
// client connects to that SAME literal address (H-1, review 2026-10-04):
// `localhost` resolves to ::1 first on Windows, a port any unprivileged
// process can bind, relay the identity challenge through, and then collect
// the bearer token on. Anything in the service package that needs the port or
// these URLs should import them from here.
//
// NOTE: the app package mirrors these in packages/app/src/shared/
// service-endpoint.ts (the renderer cannot import this package, and a CSP
// header is a static string); `service-endpoint.spec.ts` there fails when the
// two drift apart.
export const SERVICE_PORT = 7432;
export const SERVICE_HOST = '127.0.0.1';
export const SERVICE_BASE_URL = `http://${SERVICE_HOST}:${SERVICE_PORT}`;
export const SERVICE_WS_URL = `ws://${SERVICE_HOST}:${SERVICE_PORT}`;

// ── Rate limiting (security controls) ───────────────────────────────────────
// The window applies to every limit below. The per-route caps are deliberately
// strict on endpoints that open real outbound connections (SMTP) or that
// can exhaust disk/CPU (job + workflow runs); see CLAUDE.md "Rate limiting".
// Keep every numeric value identical when refactoring — these are audited.
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Global default rate limit (requests per window) — registered in server.ts. */
export const RATE_LIMIT_GLOBAL_MAX = 100;
/** AI provider/chat/pull endpoints: bounded outbound-LLM calls. */
export const RATE_LIMIT_AI_MAX = 10;
/** test-email: each call opens a real network connection. */
export const RATE_LIMIT_TEST_CONNECTION_MAX = 5;
/** job run / workflow run: each call can exhaust disk + CPU. */
export const RATE_LIMIT_RUN_MAX = 20;
/**
 * photo-sync /execute: a batch copy that can churn the disk. The app sends a
 * large plan in parts of up to 1000 moves (review 2026-11-12 #3); at 10 a
 * minute a library of more than 10,000 photos was cut off with 429.
 */
export const RATE_LIMIT_PHOTO_EXECUTE_MAX = 60;
/**
 * Body limit of photo-sync /execute (review 2026-11-12 #3). Fastify's default
 * 1 MiB refused a part of 1000 moves with long paths (413). The app keeps a
 * part under 512 KiB; this leaves room for paths up to MAX_PATH_LEN.
 */
export const PHOTO_EXECUTE_BODY_LIMIT = 4 * 1024 * 1024;
/**
 * POST /workflows/:id/backups/:artifactId/verify: re-hashes a whole archive
 * (#98). Before, the same limit guarded the removed job verify (SVC-23).
 */
export const RATE_LIMIT_VERIFY_MAX = 5;
/**
 * GET /jobs/:id/compare (review 2026-11-12 #10): walks both folders of a job
 * (and hashes equal-size pairs when integrity checking is on) without
 * changing anything. Same budget as a run start.
 */
export const RATE_LIMIT_COMPARE_MAX = 20;
/** The compare preview gives up after this long (a slow NAS, a huge tree). */
export const COMPARE_PREVIEW_TIMEOUT_MS = 120_000;
/** Rows in one compare preview; the totals always count the whole plan. */
export const COMPARE_PREVIEW_MAX_ITEMS = 2000;
/** config-backup POST /backup: triggers a DB hot-snapshot + fs writes. */
export const RATE_LIMIT_BACKUP_MAX = 10;
/**
 * Network share POST / PUT / DELETE (WP10): each password change runs a
 * PowerShell DPAPI step, and a registration changes the allowlist.
 */
export const RATE_LIMIT_NETWORK_SHARE_WRITE_MAX = 10;
/** WP10 10b: "Verbindung testen" — each test connects to a server and writes a probe. */
export const RATE_LIMIT_NETWORK_SHARE_TEST_MAX = 10;

// ── M4: the backup-history route ──────────────────────────────────────────
// `GET /workflows/:id/backups` resolves `exists` per row, and
// `fs.promises.access` runs on the LIBUV THREADPOOL, which defaults to FOUR
// threads. One `?limit=200` request used to fire 200 concurrent `access()`
// calls; against an offline SMB share — the product's stated destination is a
// NAS — each holds a pool thread for the full network-stat timeout, and four
// of them stall every other async `fs`, `dns` and `crypto` operation in the
// WHOLE process, a Sicherung mid-copy included. The global 100/min then
// allowed up to 20 000 queued stats a minute.
//
// Three bounds, because no single one is sufficient: how many stats may be in
// flight at once, how many rows one request may ask about, and how often the
// route may be called at all.

/**
 * Concurrent `access()` calls in the backup-history route, PROCESS-WIDE.
 *
 * Does NOT make the libuv pool bigger — it cannot — so an unreachable share
 * can still occupy threads. What it removes is the unbounded fan-out: the
 * request finishes in a bounded number of timeout waves instead of pinning
 * every thread for as long as the page is large.
 *
 * TWO, not four. Four is exactly the default pool size, so one request
 * against an offline share still occupied the whole pool and every other
 * async `fs`, `dns` and `crypto` operation in the process — a Sicherung
 * mid-copy included — queued behind it. Two leaves headroom, and the cost on
 * a healthy local disk is unmeasurable: a `BACKUP_HISTORY_MAX_LIMIT` page is
 * 25 rows.
 *
 * Enforced through a module-level `createGate` in `workflow-routes.ts`, not
 * only through `mapWithConcurrency`. A per-request bound is not a bound on
 * the pool: `RATE_LIMIT_BACKUP_HISTORY_MAX` allows 30 requests inside one
 * second, and thirty per-request bounds of four were 120 concurrent stats.
 */
export const BACKUP_HISTORY_STAT_CONCURRENCY = 2;

/**
 * How long one row's `exists` probe may take before it is reported unknown.
 *
 * The finding's second lever, which was never implemented. Against a dead NAS
 * an `access()` returns only when the OS network stack gives up — minutes —
 * and a 25-row page inherits that as its response time.
 *
 * HONEST ABOUT WHAT THIS DOES AND DOES NOT DO. It bounds the RESPONSE, not
 * the pool occupancy: `fs.promises.access` takes no `signal` (unlike
 * `readFile`), so the underlying stat keeps its libuv thread until the OS
 * times out no matter what this value is. The gate above is what bounds the
 * pool; this is what stops the user staring at a spinner. Deliberately NOT
 * reported as `exists: false` — telling someone their backup is gone because
 * a share was slow is exactly the kind of confident wrong answer a backup
 * tool must never give, so the row comes back `exists: null` and the UI says
 * "not checkable".
 */
export const BACKUP_HISTORY_STAT_TIMEOUT_MS = 3_000;

/**
 * Follow-up of #98: the deadline of each metadata step of an archive verify
 * (lstat, open, the handle's stat) against a destination that does not
 * answer. Like the history probe it bounds the RESPONSE and frees the
 * process-wide verify gate; the hung call keeps its pool thread.
 */
export const BACKUP_VERIFY_FS_TIMEOUT_MS = 10_000;

/** No chunk of the archive arrived for this long: the share stopped answering. */
export const BACKUP_VERIFY_IDLE_TIMEOUT_MS = 60_000;

/**
 * Rows one backup-history request may ask about, well below `MAX_PAGE_LIMIT`.
 * The route's own default was already 50; this makes it a ceiling too.
 */
export const BACKUP_HISTORY_MAX_LIMIT = 25;

/** Per-route rate limit for backup history — it does filesystem work per row. */
export const RATE_LIMIT_BACKUP_HISTORY_MAX = 30;

/**
 * Steps one workflow may contain (L12).
 *
 * `collectUpstreamSteps` is O(V*E) and runs at least once per `backup`,
 * `retention` and `filter` step, so an unbounded `steps` array is quadratic
 * work the API accepts from a single request. It is also far beyond anything
 * the pipeline editor can build or a person would draw: 200 nodes is a very
 * large pipeline, and refusing at the boundary is better than discovering the
 * limit as a slow run.
 */
export const MAX_WORKFLOW_STEPS = 200;

/**
 * Edges one workflow may contain (L12).
 *
 * The `E` in that O(V*E): every upstream walk iterates the whole edge list
 * once per visited node, so bounding the steps alone still leaves the cost
 * unbounded. A DAG of 200 nodes needs nowhere near 2000 edges.
 */
export const MAX_WORKFLOW_EDGES = 2000;

// ── Pagination ──────────────────────────────────────────────────────────────
/** Hard upper bound on any client-supplied page `limit` (clamp, not reject). */
export const MAX_PAGE_LIMIT = 200;

// ── Request size / batch bounds ─────────────────────────────────────────────
/** Max length of a single client-supplied path string (allowed-roots PUT). */
export const MAX_PATH_LEN = 1024;
/** Max number of moves accepted in one photo-sync /execute batch (runaway guard). */
export const MAX_BATCH_MOVES = 10_000;

// ── Quit ────────────────────────────────────────────────────────────────────
// Review 2026-11-12 #185: the longest a SystemShutdown job waits for its
// drives to answer. The quit deadline (13–15 s, bounded by Windows' kill
// window) is meant for the sync; a NAS that needs longer to wake ends the
// run as "drive not reachable" instead of as a cancelled half-sync.
export const SHUTDOWN_ROOT_PROBE_TIMEOUT_MS = 5_000;
