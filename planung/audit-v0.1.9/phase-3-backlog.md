# SyncVault — Phase 3 Audit Backlog

Issues deferred from Phase 1 + 2 of the v0.1.9 audit. Each entry has its original finding ID, priority, effort estimate, and a pointer to where the context lives.

**Source:** `planung/audit-v0.1.9/phase-1-2-plan.md` + final intensive review (branch `audit-v0.1.9-phase-1-2` HEAD at tag `v0.2.0-rc`).

---

## Security

### SEC-C3 — SSRF in AI `custom` provider test/chat endpoints

**Priority:** HIGH (post-auth only — attacker needs valid bearer token)
**Effort:** S (~2-4h)
**Location:** `packages/service/src/routes/ai-routes.ts` around `/api/ai/provider/test` and `/api/ai/provider/chat` with `backend: custom`.

An authenticated attacker can POST `baseUrl: "http://169.254.169.254/latest/meta-data"` or `"http://127.0.0.1:3306"` and use the service as an SSRF pivot. Pre-auth was the main risk — SEC-1 (auth enforcement, Phase 1 Task 1.1) mitigates the cross-user attack but not a compromised-token / malicious-renderer scenario.

**Fix:** reuse and harden `isPrivateHost()` from `peer-routes.ts:63` (which already has a partial allowlist). Apply it to any user-supplied URL before `fetch()`:

- Resolve the hostname to an IP ONCE
- Reject 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, `::1`, link-local IPv6
- Set `redirect: 'error'` on the fetch (currently follows redirects, which can bypass allowlist via a public-IP 302 → private-IP)
- Consider also disallowing hostnames that resolve to multiple IPs (DNS rebind defense)

Add tests for each blocked category.

---

### SEC-M1 — Electron `sandbox: true` retest

**Priority:** MEDIUM
**Effort:** M (~1 day, most spent investigating IPC ergonomics)
**Location:** `packages/app/src/main/electron-main.ts` line ~80

CLAUDE.md says `sandbox: false` is required because Electron 40's sandboxed preload blocks `ipcRenderer.invoke`. That claim was true at some point; verify with Electron 40.8.5 (bumped in Task 1.5) whether the sandbox now accepts `ipcRenderer.invoke` from preload. If yes, flip to `sandbox: true` for the strongest Chromium renderer isolation.

Test plan: temporarily set `sandbox: true`, launch the packaged app, click through Jobs / Pipeline / Settings, verify every IPC call still works. If it breaks, file an upstream issue or keep the current setting.

---

### SEC-M2 — CSP without `'unsafe-inline'`

**Priority:** MEDIUM
**Effort:** M (~4-6h)
**Location:** `packages/app/src/main/electron-main.ts` `onHeadersReceived` block, + every inline `<style>` tag in `packages/app/index.html` + the splash-screen inline CSS

The current CSP includes `'unsafe-inline'` for styles (and scripts in dev mode). This exists because the splash screen uses inline `<style>` in `index.html`. To remove `'unsafe-inline'`:

1. Move splash styles to a separate CSS file OR use nonces (`nonce-{random}` header on the style tag + CSP)
2. Verify Vite's production build doesn't inject inline styles (should be fine — it extracts CSS)
3. Audit any remaining inline handlers (`onclick=`, etc.) — there shouldn't be any

Payoff: a future XSS in the renderer can no longer inject `<script>` or `<style>`.

---

### SEC-M3 — PBKDF2 → Argon2id for backup encryption

**Priority:** MEDIUM
**Effort:** L (~2-3 days — must retain PBKDF2 decryption for backwards compat)
**Location:** `packages/core/src/encryption/crypto-provider.ts`

Current: PBKDF2-HMAC-SHA512 with 100,000 iterations. OWASP's current recommendation for PBKDF2-SHA512 is 210,000 iterations; Argon2id is the modern best practice with memory-hardness.

**Fix:**

1. Add `argon2` or `node-argon2` dependency (native; integrates with the existing `keytar` / `better-sqlite3` native rebuild pipeline from Task 2.6)
2. Switch new encryptions to Argon2id with params: `memory=64MB, iterations=3, parallelism=4`
3. Keep the PBKDF2 decrypt path so existing encrypted archives can still be read
4. Bump the file-header format version number so the reader knows which KDF to use

---

### SEC-H3 follow-up — `_legacyDecryptApiKey` deprecation

**Priority:** LOW
**Effort:** XS (~10 min)
**Location:** `packages/service/src/routes/ai-routes.ts`

Add `@deprecated Remove after v0.3.0 — all supported installs will have migrated by then.` JSDoc on both `_legacyDecryptApiKey` and `migrateAiKeysToKeytar`. Set a target removal version in the release notes.

---

### SEC-L09 — Cryptographic peer identity for Relay

**Priority:** LOW (mitigated by shared auth token)
**Effort:** L (~1 week)
**Location:** `packages/core/src/relay/` + `packages/service/src/routes/relay-routes.ts`

Any peer with the auth token can register as any `peerId`. Low blast radius because relay is opt-in and requires the same token, but for a proper multi-computer sync design the peers should have ed25519 identities that sign relay messages.

Design notes:

- Generate an ed25519 keypair per peer on first start, store public key in `known_peers` table
- Sign every relay message with the private key
- Verify signatures on receipt; reject unknown peers

---

## Code quality / clean-code

### CODE-C1 — Consolidate `Pino redact` paths into a shared constant

**Priority:** LOW
**Effort:** XS (~20 min)
**Location:** `packages/service/src/start.ts` vs `packages/service/src/server.ts`

The redact config lives in `start.ts` (dev/external service) but not in `server.ts::createServer`. If a future caller passes `logger: true` through the factory, they get Pino with no redaction. Extract the redact paths into a named constant exported from a shared module (e.g. `logger-config.ts`) and merge it into any `createServer` caller-supplied options.

---

### CODE-C2 — Replace remaining `console.warn` with Winston

**Priority:** LOW
**Effort:** S (~1-2h)
**Locations:**

- `packages/app/src/main/auto-updater.ts:144` — startup check failure
- `packages/core/src/models/file-path-policy.ts:208` — `parseAllowedRootsFromSettings` warning
- `packages/service/src/routes/ai-routes.ts:216, 221, 223` — keytar migration
- `packages/service/src/server.ts:171` — migration wrapper

CLAUDE.md requires Winston for production logging. These were deferred in Task 2.6 review because routing them through Winston from `packages/core/` requires passing a logger through the constructor tree. The pragmatic choice: accept a `logger?: Pick<winston.Logger, 'warn' | 'error'>` option on the containing class/module and default to `console` only when not provided.

---

### CODE-C3 — Delete dead `WorkflowStepValidated` re-export

**Priority:** LOW
**Effort:** XS (~5 min)
**Location:** `packages/core/src/models/index.ts:96`

Exports `WorkflowStep as WorkflowStepValidated` but nothing imports it. Either delete the re-export or wire it into `workflow-routes.ts` to strengthen the boundary type.

---

### CODE-C4 — Strict mode on workflow-step Zod configs

**Priority:** LOW
**Effort:** S (~30 min + test fixes)
**Location:** `packages/core/src/models/workflow-schemas.ts`

None of the per-step config schemas use `.strict()`. Zod's default is to strip unknown keys silently. Adding `.strict()` to each variant would reject unknown keys with 400, catching typos in the UI and preventing an attacker from piggybacking extra fields on workflow configs. Expected test breakage: the executor tests that pass `{ ...step, config: {...} }` with extra fields will need updating.

---

### CODE-C5 — Audit trail for SFTP host key transitions

**Priority:** MEDIUM
**Effort:** S (~30 min)
**Location:** `packages/core/src/adapters/sftp-adapter.ts` around the `hostVerifier` callback

The reviewer flagged that host key accept/reject/changed events aren't logged anywhere. For a security feature, the audit trail is load-bearing. Add structured log entries:

- `info` on first-time accept: `"SSH host key approved via TOFU"` with host/port/fingerprint
- `warn` on `HostKeyChangedError`: `"SSH host key mismatch — possible MITM"` with expected/actual
- `info` on subsequent match: probably too noisy, skip

Since `SftpAdapter` lives in `@syncvault/core` and doesn't have access to the service Winston logger, inject a logger through the constructor (matches the CODE-C2 pattern).

---

## Test infrastructure

### TEST-T1 — Wire up Playwright e2e tests

**Priority:** HIGH (they exist but never ran)
**Effort:** L (~1-2 days)
**Location:** `packages/app/e2e/`

The 24 e2e tests in `packages/app/e2e/tests/*.spec.ts` were committed in `3f63098` as scaffold but never wired into the project:

- `@playwright/test` is in devDeps only because I installed it during the audit review
- No `npm run e2e` script in `packages/app/package.json`
- Never run in CI

When I tried to run them during the audit, they failed immediately because of a cascade of issues:

1. **Single-instance lock** — all tests share one Electron `appId`, so test #2 runs `app.quit()` immediately if test #1's process is still alive (teardown timing)
2. **Embedded service port conflict** — the real Fastify server binds port 7432; test #1's service outlives teardown and blocks test #2
3. **Fetch mock timing** — `addInitScript` + `reload` dance; tests assume a specific bootstrap sequence that Task 1.4 (parallel service start) changed

I added a `SYNCVAULT_E2E=1` env-var escape hatch in commit `ff10979`: when set, `startEmbeddedService` short-circuits. The Playwright fixture sets it automatically. This fixes issue #2.

**Remaining work:**

1. Give each test a unique `userData` directory via `--user-data-dir=${os.tmpdir()}/sv-e2e-${Date.now()}-${Math.random()}` in the Electron launch args. Fixes issue #1.
2. Update the fixture's `page.reload()` timing — after `file://` load, the bootstrap's `waitReady()` IPC must return BEFORE the reload, so the React tree mounts with the fetch mock in place.
3. Add `npm run e2e` script to `packages/app/package.json`
4. Add Playwright to the GitHub Actions CI pipeline

---

### TEST-T2 — Add fuzzing for FilePathPolicy + workflow schemas

**Priority:** LOW
**Effort:** M (~4-6h)
**Location:** New spec files under `packages/core/src/models/`

The security primitives from Task 2.1 and Task 2.2 have unit-test coverage for hand-crafted edge cases, but property-based / fuzz testing would catch bypasses we haven't thought of. Use `@fast-check/vitest`:

- Generate random paths (with Unicode, control chars, backslashes, forward slashes, URL escapes) and verify `resolveSafePath` either accepts them (and the result is inside an allowed root) or rejects them
- Generate random workflow step configs and verify `WorkflowStepSchema.parse` either accepts them (and all bounds are satisfied) or rejects them

Expected to find edge cases that unit tests don't, e.g. Windows short-path (8.3) name confusion, Unicode normalization attacks, etc.

---

### TEST-T3 — CI security scanners

**Priority:** MEDIUM
**Effort:** S (~1-2h)
**Location:** `.github/workflows/` (new job)

Add a security CI job that runs on every PR:

- `npm audit --audit-level=high` (must return 0)
- `semgrep` with the default ruleset + our own custom rules (e.g., "no `shell.openExternal` without allowlist check")
- `eslint-plugin-security` (already installable, not wired)

Set it as a required check for merging to `master`.

---

## Performance (architectural)

### PERF-A1 — Replace Fastify with bare `http.createServer` for embedded service

**Priority:** LOW
**Effort:** L (~1-2 days)
**Location:** `packages/service/src/server.ts`

Fastify pulls in ~30 plugins worth of schema compilation, OpenAPI generation, and hooks. For the embedded-in-Electron case, the only features actually used are: routing, JSON body parsing, and WebSocket upgrade. A hand-rolled ~200-line router + body parser would:

- Start 5-10ms instead of 50-150ms (PERF-F7 estimate)
- Ship 5-8 MB smaller (fewer transitive deps)
- Be simpler to reason about

The CLI and Windows Service modes would still use Fastify (they need the full request logging, swagger, etc.). Factor the choice into a single `createHttpLayer()` factory.

---

### PERF-A2 — Single-process IPC instead of HTTP loopback

**Priority:** LOW-MEDIUM (saves ~80% of embedded service startup)
**Effort:** XL (~1 week — major refactor)
**Location:** `packages/app/src/main/` + `packages/service/src/` + `packages/app/src/renderer/hooks/useServiceApi.ts`

The embedded service currently runs Fastify on `127.0.0.1:7432` and the renderer calls it via `fetch`. This works but has ~150ms of overhead per request (TCP handshake, HTTP parse, JSON serialize twice). For the embedded case, the main process could expose the service's public API directly via IPC and the renderer could go through `ipcRenderer.invoke` instead of `fetch`.

Benefits:

- Eliminates the loopback port entirely (better defense-in-depth — SEC-H1 attack surface shrinks to 0)
- Removes all HTTP serialisation overhead
- Simplifies auth — no bearer tokens, the IPC boundary is trust-verified by Electron

Cost:

- Large refactor of `useServiceApi.ts` (the one abstraction that currently hides `fetch`)
- Must keep the Fastify server for the CLI + Windows Service modes
- The existing WebSocket event stream needs an IPC equivalent

This is only worth doing if PERF-A1 doesn't get us close enough to the startup target.

---

## Documentation

### DOC-D1 — ADR for the audit decisions

**Priority:** LOW
**Effort:** S (~2h)
**Location:** `planung/adr/` (new directory)

Write 3-5 Architecture Decision Records capturing the non-obvious decisions from the audit:

- **ADR-001:** Why `autoDownload = false` stays even after code signing (defense in depth)
- **ADR-002:** Why the embedded service skips authentication was wrong (SEC-1 post-mortem)
- **ADR-003:** `FilePathPolicy` semantics — `undefined` vs `[]` vs non-empty allowlist
- **ADR-004:** Why keytar over DPAPI-direct (cross-platform future + per-user scoping)

---

## Quick reference: priorities by release milestone

| Milestone               | Must-have for tag                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| **v0.2.0** (current RC) | Nothing — all Phase 1+2 audit blockers closed                                                                            |
| **v0.2.1**              | SEC-C3 SSRF allowlist, CODE-C5 SFTP audit trail, SEC-H3 follow-up                                                        |
| **v0.3.0**              | TEST-T1 Playwright wired, SEC-M1 sandbox retest, TEST-T3 CI scanners, DOC-D1 ADRs, SEC-H3 `_legacyDecryptApiKey` removal |
| **v1.0.0**              | SEC-M2 CSP hardening, SEC-M3 Argon2id, SEC-L09 peer identity                                                             |
| **(whenever)**          | PERF-A1 / PERF-A2 if startup perf is still a user complaint                                                              |

---

## Not in this backlog

Findings that were either **fully closed** in Phase 1+2 or **intentionally not tracked**:

- All CRITICAL findings SEC-1, SEC-C2, SEC-C4, SEC-C5, SEC-C6, SEC-C7 (closed)
- All HIGH findings SEC-H1, SEC-H2, SEC-H4, SEC-H6, SEC-H7, SEC-H8 (closed)
- The pre-existing `logger.spec.ts` ENOENT race — fixed in commit `4c6b7c9`
- The HelpPage regression from shell.openExternal allowlist — fixed in commit `dd4fe60`
- The `CHANNELS` parallel-list pattern in ipc-handlers.ts — fixed in commit `dd4fe60`
- The WebSocket startup race — fixed in commit `afa3704`

These should NOT reappear in a future audit. If they do, it's a regression and the fix must be restored from the commits above.
