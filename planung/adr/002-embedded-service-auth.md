# ADR-002: The embedded service must enforce authentication

**Status:** Accepted
**Date:** 2026-04-10
**Deciders:** audit-v0.1.9 — SEC-1 post-mortem

## Context

Before Phase 1 Task 1.1, the embedded Fastify service that runs inside the
Electron main process listened on `127.0.0.1:7432` with **no authentication
required**. The rationale at the time was:

- `127.0.0.1` is loopback-only, so only a process already on the user's
  machine can reach it.
- The service is started by the Electron main process and the renderer is
  the only legitimate caller.
- Adding auth to a localhost dev server felt like ceremony without benefit.

SEC-1 — flagged as CRITICAL in the v0.1.9 audit — proved the rationale
wrong. Three attack classes bypassed the loopback assumption:

1. **Cross-user on a shared Windows machine.** User A starts SyncVault.
   User B, logged in over RDP or fast-user-switching, runs
   `curl http://127.0.0.1:7432/api/jobs` and sees all of User A's backup
   jobs, source paths, and credentials. Windows loopback is not
   per-session-isolated.
2. **Malicious browser extension.** Any installed browser can reach
   `http://localhost:7432` via fetch if the CORS `Origin` is absent
   (Fastify/`@fastify/cors` had permissive default). An npm-supply-chain
   attack on a browser extension becomes a local SyncVault read/write
   session.
3. **Headless CI/dev runner on the same box.** A CI runner scanning
   the local port range for HTTP services finds SyncVault and can
   enumerate job configs.

Once SEC-1 was identified, the question became: what auth model fits
an embedded single-user single-machine service?

## Options considered

### Option A: Keep no authentication; rely on loopback

**Pros:**

- Zero implementation work.
- No secret to store or rotate.

**Cons:**

- **Defeated by all three attacks above.** This was the status quo and it
  was broken.

### Option B: Windows ACL / per-user socket binding

**Pros:**

- Leverages the OS trust boundary — the OS already knows which user
  owns the process.
- No secret material in the app.

**Cons:**

- TCP sockets on Windows don't have user-scoped binding; the only way
  to enforce per-user access is named pipes, which require switching
  away from HTTP entirely.
- Cross-platform story is messy (for a future macOS/Linux port) because
  named pipe semantics vary.
- Does not protect against the malicious-browser-extension attack —
  extensions run as the same user.

### Option C: Bearer token generated at startup, stored in userData

**Pros:**

- Simple to implement: generate a random 32-byte token on first start,
  store it in `%APPDATA%\SyncVault\auth-token`, require clients to send
  it in the `Authorization: Bearer <token>` header.
- Works cross-platform and cross-process: any client with read access
  to the user's `%APPDATA%` directory has the token, which is exactly
  the trust boundary we want (same user account).
- Renderer reads the token through the Electron main process (which
  owns the file path) and attaches it to every `fetch` call — no
  disk-IO in the renderer.
- Defeats the malicious-extension attack: the extension has no way to
  read a file outside the browser sandbox.
- Defeats the cross-user attack: User B cannot read User A's
  `%APPDATA%` under normal Windows ACLs.
- Defeats the CI-scanner attack: a port scanner has no token.

**Cons:**

- Requires writing the token file, reading it from the renderer via
  IPC, and validating it in a Fastify plugin. ~200 lines of code.
- Token rotation is manual (delete the file → restart).
- If the user copies the token out of `%APPDATA%`, they can hand out
  access — which is their choice, and fine.

## Decision

**Option C.** Generate a 32-byte random bearer token on first start, store
it in `%APPDATA%\SyncVault\` with mode 0600, validate it in a Fastify
`onRequest` hook, and deny any request without it. The renderer reads the
token via an IPC channel owned by the Electron main process and attaches
`Authorization: Bearer <token>` to every `fetch` call.

Implementation: `packages/service/src/auth.ts` as a Fastify plugin,
registered by default in `createServer()`. Tests can opt out with
`enableAuth: false` — the default must be `true` to prevent a future
caller from accidentally re-introducing SEC-1.

## Consequences

**Positive:**

- SEC-1 closed. All three attack classes mitigated.
- The auth boundary matches the user-account boundary — no mismatch
  between mental model and implementation.
- Renderer code that talks to the service all goes through a single
  `useServiceApi` hook, which attaches the header. No ceremony at
  call sites.

**Negative:**

- The `enableAuth: false` escape hatch exists for tests. A future
  maintainer might flip it to `false` without realising why it
  defaults to `true`. **Mitigation:** CLAUDE.md has a hard rule:
  _"Auth is mandatory on the embedded service. `createServer()`
  without `enableAuth: false` is the default. Don't pass `false`
  in production."_ This ADR documents the rationale behind that rule.
- ~200 lines of extra code in `packages/service/`.
- Every integration test helper must know about the token.

**Neutral:**

- The token file is plain text with 0600 perms. Acceptable because
  the OS ACL is the trust boundary.

## References

- `packages/service/src/auth.ts` — Fastify plugin that enforces the
  token on every request
- `packages/service/src/server.ts:182–184` — `enableAuth: options?.enableAuth
!== false` — defaults to true
- `packages/app/src/main/auth-state.ts` — token load/store in the main
  process
- `packages/app/src/renderer/hooks/useServiceApi.ts` — renderer-side
  token attachment
- `planung/audit-v0.1.9/phase-1-2-plan.md` — Task 1.1 (SEC-1)
- CLAUDE.md — the "Auth is mandatory" hard rule that derives from this ADR
