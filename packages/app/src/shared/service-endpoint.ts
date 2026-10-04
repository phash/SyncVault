// ---------------------------------------------------------------------------
// SyncVault — the one address every client uses to reach port 7432
// ---------------------------------------------------------------------------
// H-1 (independent review 2026-10-04). The service and the embedded server
// bind to 127.0.0.1 only (`SERVICE_HOST` in packages/service/src/constants.ts)
// but every client used to connect to `localhost`. Windows resolves
// `localhost` to ::1 FIRST, and any unprivileged process may bind
// [::1]:7432: it relays /health and the HMAC challenge to the real service on
// 127.0.0.1 (so the identity check passes) and then receives the bearer token
// — the elevated `service pair` would even hand it the master token.
//
// Clients therefore name the bind address itself. Shared by the Electron main
// process (compiled by tsc) and the renderer (bundled by Vite); it must stay
// dependency-free. The CSP strings in electron-main.ts and index.html cannot
// import a value — `service-endpoint.spec.ts` keeps them on this host.
// ---------------------------------------------------------------------------

/** Literal IPv4 loopback — never `localhost`, see the header. */
export const SERVICE_CLIENT_HOST = '127.0.0.1';
export const SERVICE_CLIENT_PORT = 7432;
export const SERVICE_BASE_URL = `http://${SERVICE_CLIENT_HOST}:${SERVICE_CLIENT_PORT}`;
export const SERVICE_WS_BASE_URL = `ws://${SERVICE_CLIENT_HOST}:${SERVICE_CLIENT_PORT}`;
