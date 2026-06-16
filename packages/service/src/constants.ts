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

// ── Service port + derived localhost URLs ──────────────────────────────────
// The embedded service binds to 127.0.0.1:7432; the renderer reaches it via
// http://localhost:7432 (the `localhost` vs `127.0.0.1` distinction is
// load-bearing for the renderer CSP — see CLAUDE.md). Anything in the service
// package that needs the port or these URLs should import them from here.
//
// NOTE: the renderer-side BASE_URL / WS_URL and the static CSP string in the
// app package are intentionally owned there and not derived from this const
// (a CSP header is a static string and cannot import a TS value).
export const SERVICE_PORT = 7432;
export const SERVICE_HOST = '127.0.0.1';
export const SERVICE_BASE_URL = `http://localhost:${SERVICE_PORT}`;
export const SERVICE_WS_URL = `ws://localhost:${SERVICE_PORT}`;

// ── Rate limiting (security controls) ───────────────────────────────────────
// The window applies to every limit below. The per-route caps are deliberately
// strict on endpoints that open real outbound connections (SMTP / FTP) or that
// can exhaust disk/CPU (job + workflow runs); see CLAUDE.md "Rate limiting".
// Keep every numeric value identical when refactoring — these are audited.
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Global default rate limit (requests per window) — registered in server.ts. */
export const RATE_LIMIT_GLOBAL_MAX = 100;
/** AI provider/chat/pull endpoints: bounded outbound-LLM calls. */
export const RATE_LIMIT_AI_MAX = 10;
/** test-ftp / test-email: each call opens a real network connection. */
export const RATE_LIMIT_TEST_CONNECTION_MAX = 5;
/** job run / workflow run: each call can exhaust disk + CPU. */
export const RATE_LIMIT_RUN_MAX = 20;
/** photo-sync /execute: a batch copy that can churn the disk. */
export const RATE_LIMIT_PHOTO_EXECUTE_MAX = 10;
/** config-backup POST /backup: triggers a DB hot-snapshot + fs writes. */
export const RATE_LIMIT_BACKUP_MAX = 10;

// ── Pagination ──────────────────────────────────────────────────────────────
/** Hard upper bound on any client-supplied page `limit` (clamp, not reject). */
export const MAX_PAGE_LIMIT = 200;

// ── Request size / batch bounds ─────────────────────────────────────────────
/** Max length of a single client-supplied path string (allowed-roots PUT). */
export const MAX_PATH_LEN = 1024;
/** Max number of moves accepted in one photo-sync /execute batch (runaway guard). */
export const MAX_BATCH_MOVES = 10_000;
