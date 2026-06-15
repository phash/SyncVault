# SyncVault Review 2026-06-15 — Outdated Libs, Deprecated APIs, Clean Code

**Reviewer:** senior reviewer (read-only audit)
**Scope:** (A) deprecated/legacy APIs, (B) clean code vs project rules, (C) outdated deps.
**Method:** tree-wide grep over `packages/*/src` + scripts, `npm run lint` (run once), targeted reads of crypto/email/relay/s3/scheduler. No source or test file was modified.

## Headline

The codebase is **unusually clean** for the three scope areas:

- **Deprecated APIs: essentially none in shipped code.** No `new Buffer(`, no `url.parse()`
  (all WHATWG `new URL()`), no `createCipher`/`createDecipher` (uses `createCipheriv`/AES-256-GCM),
  no `.substr(`, no `require('punycode')`/`domain`, no callback `fs.exists`, no deprecated
  Electron remote module, no deprecated React lifecycle / `ReactDOM.render` / string refs,
  node-cron uses the modern 4.x `cron.schedule(expr, cb)` signature.
- **`any`: 6 occurrences total**, all in test/e2e-mock files (browser-global mocking) + 1 in a
  code comment. Zero `any` in production logic.
- **`npm run lint`: 0 errors, 36 warnings** — all `explicit-function-return-type` on React
  components (2 are `react-hooks/exhaustive-deps`). No correctness issues from lint.
- **Custom error hierarchy is solid**: `SyncVaultError` base + 13 domain subclasses in
  `packages/core/src/models/errors.ts`.

The findings below are therefore mostly **low-severity maintainability** items plus a few
**dep-bump** decisions. The single product-runtime security dep is **nodemailer** (moderate,
non-breaking fix, low real exposure here).

---

## Part C — Outdated Dependencies

### [DEP-01] nodemailer 8 → 8.x patch (CRLF header injection, CVE moderate)

- **Severity:** medium **Confidence:** high
- **Location:** `packages/service/package.json` `nodemailer ^8.0.1`
- **Problem:** Advisory: CRLF header injection (moderate). The fix is a **non-breaking patch
  within v8**. Real exposure here is **low**: `email-service.ts:232-291` only ever sets
  `subject` to fixed string literals and `to:` to the admin-controlled `notification_email`
  setting — no arbitrary user input flows into headers. But it is the only production-runtime
  vuln, so patch it.
- **Fix:** `npm i nodemailer@^8 -w @syncvault/service` (take the patched 8.x). Do **not** jump to
  v9 just for this — v9 is a separate major (see DEP-12).
- **Risk:** none — patch-level within current major.

### [DEP-02] vite high advisory (dev/build only — launch-editor NTLM disclosure)

- **Severity:** low **Confidence:** high
- **Location:** `packages/app/package.json` `vite ^7.3.1`
- **Problem:** High advisory but **dev-server / build-tooling only**, never shipped in the
  installer. Fix is non-breaking within vite 7.
- **Fix:** bump to latest vite **7.x** patch (`vite@^7.3`). Do not go to vite 8 yet (DEP-08).
- **Risk:** none within v7.

### [DEP-03] concurrently → shell-quote (critical, dev-only)

- **Severity:** low **Confidence:** high
- **Location:** root `package.json` `concurrently ^9.2.1`
- **Problem:** Transitive `shell-quote` critical advisory. **Dev-only** (`npm run dev` spawner);
  never in the shipped product. Fix requires `concurrently@10`.
- **Fix:** `npm i -D concurrently@^10` at root. Verify the `dev` script's `-k -n -c` flags still
  parse (v10 kept them). Low risk because it is a local-only orchestration tool.
- **Risk:** low — only affects the dev launcher; e2e/CI don't use it.

### [DEP-04] storybook/esbuild/uuid/form-data + transitive tar/js-yaml/@babel/core

- **Severity:** low **Confidence:** high
- **Location:** `packages/app` devDependencies
- **Problem:** Remaining audit hits are Storybook/build-graph transitives. **Dev-only.** Several
  need breaking bumps to clear.
- **Fix:** clear them as a side effect of resolving the Storybook version mismatch (DEP-05) and
  the safe-minor sweep (DEP-16). Do not chase individually.
- **Risk:** low — none shipped.

### [DEP-05] Storybook version MISMATCH — 8.6 addons against 10.2 core (FLAG)

- **Severity:** medium **Confidence:** high
- **Location:** `packages/app/package.json`:
  - `@storybook/react ^10.2.13`, `@storybook/react-vite ^10.2.13`, `storybook ^10.2.13`
  - **but** `@storybook/addon-essentials ^8.6.12`, `@storybook/manager-api ^8.6.12`,
    `@storybook/test ^8.6.12`
- **Problem:** Core/runner on **10.2** while three addons are pinned to **8.6**. Storybook
  requires all `@storybook/*` packages on the **same major**. In SB 8→9→10 the addon surface
  was restructured: `addon-essentials` was folded into core and `manager-api`/`test` moved
  (`@storybook/test` → `storybook/test`). This mismatch means Storybook is at best running with
  stale 8.x addons (silent feature drift) and at worst broken on a clean install. This is the
  single most concrete dep problem in the repo.
- **Fix:** Align all `@storybook/*` to 10.2.x. Concretely: drop `@storybook/addon-essentials`
  (its features are built into SB 10 core), replace `@storybook/test` import sites with
  `storybook/test`, and either drop `@storybook/manager-api` or bump to `^10.2`. Re-run
  `npm run storybook` + `build-storybook` to verify.
- **Risk:** medium — addon API changes across two majors; touch `.storybook/` config + any
  `@storybook/test` imports. Storybook is dev-only, so blast radius is contained to local docs.

### [DEP-06] electron 40 → 42 (behind major — RISKY, keep on 40)

- **Severity:** info **Confidence:** high
- **Location:** `packages/app/package.json` `electron ^40.8.5`
- **Problem:** Two majors behind. For a **stability-critical backup tool**, an Electron major
  bump means a new Chromium + new Node ABI (CLAUDE.md notes ABI 143 today), which forces a native
  rebuild of `better-sqlite3` + `keytar` and re-validation of the CSP / `webPreferences` /
  `before-quit` engine-stop path. High regression surface for little user benefit.
- **Fix:** **Stay on Electron 40.** Apply the safe patch `40.8.5 → 40.10.3` (security patches
  within the major, no ABI change). Defer 41/42 until there is a concrete reason (a CVE that
  isn't backported, or a needed feature).
- **Risk:** bumping to 42 = high (Chromium + ABI + native rebuild + e2e re-run). Patch to
  40.10.3 = low.

### [DEP-07] typescript 5 → 6 (behind major — RISKY, defer)

- **Severity:** info **Confidence:** high
- **Location:** root `package.json` `typescript ^5.9.3`
- **Problem:** TS 6 is a major with new defaults / removed deprecated flags; can surface new type
  errors across a `strict` + `noUncheckedIndexedAccess` codebase and must move in lockstep with
  `typescript-eslint`.
- **Fix:** Defer. Stay on TS 5.9.x (apply latest 5.9 patch). Re-evaluate once
  `typescript-eslint` ships a TS6-stable line.
- **Risk:** medium-high — strict-mode codebases routinely get new errors on a TS major.

### [DEP-08] vite 7 → 8 (behind major — defer)

- **Severity:** info **Confidence:** high
- **Location:** `packages/app/package.json` `vite ^7.3.1`
- **Problem:** Major; rollup/plugin API churn, and must coordinate with `@tailwindcss/vite`,
  `@storybook/react-vite`, and the e2e harness.
- **Fix:** Defer to v8. Stay on 7.x and take the patch that clears DEP-02.
- **Risk:** medium — build-config churn; dev-only but gates the installer build.

### [DEP-09] eslint 9 → 10 (behind major — defer)

- **Severity:** info **Confidence:** high
- **Location:** root `package.json` `eslint ^9.0.0`
- **Problem:** ESLint 10 major; must move with `typescript-eslint` and `@eslint/js`.
- **Fix:** Defer; stay on 9. Bump `typescript-eslint 8.56 → 8.61` (safe minor, DEP-16) meanwhile.
- **Risk:** low-medium — lint config only, but coordinated bump.

### [DEP-10] i18next 25 → 26 + react-i18next 16 → 17 (behind major — defer, must move together)

- **Severity:** info **Confidence:** high
- **Location:** `packages/app/package.json` `i18next ^25.8.13`, `react-i18next ^16.5.4`
- **Problem:** i18n is product-critical (769 keys × 5 locales). i18next and react-i18next majors
  must move together; init-flow + `Trans` behaviour can shift.
- **Fix:** Defer both as a pair. Stay on 25/16. Take safe minors within current majors.
- **Risk:** medium — a subtle i18n regression hurts "easy to use" priority directly. Not worth it
  without a feature need.

### [DEP-11] commander 14 → 15 (behind major — defer, low value)

- **Severity:** info **Confidence:** medium
- **Location:** `packages/service/package.json` `commander ^14.0.3`
- **Fix:** Defer. CLI works; no driver to bump.
- **Risk:** low.

### [DEP-12] nodemailer 8 → 9 + @types/nodemailer 7 → 8 (behind major — defer)

- **Severity:** info **Confidence:** high
- **Location:** `packages/service/package.json`
- **Problem:** v9 is a separate major from the CRLF patch (DEP-01). Types lag the runtime major.
- **Fix:** Take the **8.x patch now** (DEP-01); defer the 9 major + `@types/nodemailer@8` until a
  later maintenance window. Keep runtime and `@types` majors matched when you do move.
- **Risk:** low-medium — SMTP send is a stability-sensitive path (notification emails).

### [DEP-13] Fastify-plugin 5→6, @fastify/rate-limit 10→11, @fastify/swagger-ui 5→6 (defer, move with Fastify)

- **Severity:** info **Confidence:** medium
- **Location:** `packages/service/package.json`
- **Problem:** These track Fastify's plugin-API major line. Fastify itself is still 5.x, so the
  v6 plugin majors generally target Fastify 6. Bumping plugins ahead of the core risks peer
  mismatches.
- **Fix:** **Hold all `@fastify/*` plugins at their Fastify-5-compatible majors** until Fastify 5
  → 6 is itself planned. Apply patch/minor within current majors only.
- **Risk:** medium — auth hook + rate-limit + swagger are all security-load-bearing
  (CLAUDE.md SEC rules); coordinated bump only.

### [DEP-14] @dagrejs/dagre 2 → 3, jsdom 28 → 29, lint-staged 16 → 17, @commitlint 20 → 21 (dev/UI, low priority)

- **Severity:** low **Confidence:** medium
- **Location:** various
- **Problem:** Mixed. `jsdom`/`lint-staged`/`@commitlint` are dev-only. `@dagrejs/dagre` drives
  pipeline-graph layout (UI) — a layout regression is visible but not data-unsafe.
- **Fix:** Defer dagre 3 (verify pipeline layout visually if bumped). `lint-staged 17` is safe-ish
  but watch the Windows CRLF footgun documented in CLAUDE.md before bumping. `@commitlint 21`
  safe-ish, dev-only.
- **Risk:** low (dev tooling) / low-medium (dagre, visual only).

### [DEP-15] @types/node 25 vs engines node >=24 (note)

- **Severity:** info **Confidence:** medium
- **Location:** root `package.json` `@types/node ^25.3.2`, `engines.node >=24.14.0`
- **Problem:** `@types/node` is on the 25 line while the runtime floor is Node 24. Not wrong (24
  is a subset), but keep `@types/node` aligned to the actual minimum runtime to avoid typing
  against APIs not present in the shipped Node.
- **Fix:** Optional — pin `@types/node` to the `^24` line matching `engines`, or accept 25 if you
  knowingly build on Node 25+. Low impact.
- **Risk:** low.

### [DEP-16] Safe minor/patch sweep (do now)

- **Severity:** low **Confidence:** high
- **Location:** multiple
- **Problem/Fix:** All non-breaking within current majors — apply in one PR and re-run
  `npm run ci:local`:
  - `@aws-sdk/client-s3 3.1000 → 3.1068`
  - `better-sqlite3 12.6 → 12.11` (native — rebuild after; verify ABI per CLAUDE.md)
  - `zod 4.3 → 4.4`
  - `react / react-dom 19.2.4 → 19.2.7`, `@types/react`/`@types/react-dom` to match
  - `playwright / @playwright/test 1.59 → 1.61`
  - `typescript-eslint 8.56 → 8.61`
  - `electron 40.8.5 → 40.10.3` (security patch, no ABI change — see DEP-06)
  - `vite → latest 7.x` (clears DEP-02)
- **Risk:** low. **better-sqlite3 and electron are native** — run `npm run rebuild:electron` /
  `npm rebuild` per `docs/native-modules.md` and re-run e2e after.

---

## Part A — Deprecated / Legacy APIs

### [DEP-A1] No deprecated API usage found in shipped code (positive finding)

- **Severity:** info **Confidence:** high
- **Checked & clean:**
  - `new Buffer(` — none. `Buffer.allocUnsafe` appears only in
    `packages/app/scripts/generate-icons.mjs:74,77,90,105,240` — a **build-time PNG/ICO byte
    writer** where every allocated byte is immediately overwritten. Correct, not shipped.
  - `url.parse()` — none. All URL handling uses WHATWG `new URL()`
    (`ipc-handlers.ts:151`, `electron-main.ts:175`, `url-safety.ts:34`, `deep-links.ts:23`,
    `relay-routes.ts:30`, `ws-routes.ts:100`, `cli.ts:342`).
  - crypto — `crypto-provider.ts:8-9` uses `createCipheriv`/`createDecipheriv` (AES-256-GCM,
    PBKDF2-SHA512 100k iters). **No** deprecated `createCipher`/`createDecipher`.
  - `fs.exists(` callback — none.
  - `.substr(` — none. `require('domain')` / `punycode` — none.
  - Electron: no `@electron/remote`, no `enableRemoteModule`. `BrowserWindow` config
    (`electron-main.ts:118-122`) is the **secure** modern set: `contextIsolation: true`,
    `nodeIntegration: false`. No deprecated `protocol.register*Protocol` / `session` removals.
  - React: no `componentWill*`, no `UNSAFE_`, no `ReactDOM.render`, no string refs, no
    function-component `defaultProps` (the `defaultProps` grep hit is a local test variable in
    `SuggestionPopup.spec.tsx`).
  - node-cron 4.x: `cron.schedule(expr, cb)` modern signature, no deprecated `scheduled` option
    (`job-scheduler.ts:200`, `sync-engine-service.ts:535`).
- **Fix:** none required.

---

## Part B — Clean Code vs Project Rules

### [CLEAN-01] `console.warn` in core adapter instead of StructuredLogger

- **Severity:** low **Confidence:** high
- **Location:** `packages/core/src/adapters/local-fs-adapter.ts:62`
- **Problem:** Emits `console.warn('[LocalFsAdapter] N entries disappeared…')`. Core's rule is
  StructuredLogger, not raw console. The code itself documents this as a known gap (lines 58-60:
  "LocalFsAdapter has no logger dependency injected today — future refactor can route it through
  StructuredLogger"). It is a self-acknowledged TODO, so low severity, but it is a real
  inconsistency: every other core warning path uses the logger interface.
- **Fix:** Inject the `StructuredLogger` into `LocalFsAdapter` (matches the pattern already used
  by `SftpAdapter` host-key logging) and replace the `console.warn`. Tracks the existing comment.
- **Risk:** none.

### [CLEAN-02] Pagination query parse/validate/clamp duplicated 4× in one file

- **Severity:** medium **Confidence:** high
- **Location:** `packages/service/src/routes/run-routes.ts:51-52, 100-101, 143-144, 177-178`
- **Problem:** The identical `parseInt(limit)/parseInt(offset)` + `isNaN`/negative guard +
  `Math.min(rawLimit, MAX_PAGE_LIMIT)` block is copy-pasted across four handlers. The rule is
  "Refactor statt Copy-Paste" once a pattern hits 3×. Drift risk: one handler could silently
  forget the clamp and re-open the `MAX_PAGE_LIMIT` bypass.
- **Fix:** Extract `parsePaginationQuery(request, defaultLimit)` → `{ limit, offset }` (validates +
  clamps in one place) and call it from all four handlers. Other paginated routes (job/workflow)
  should adopt it too.
- **Risk:** low refactor; covered by existing pagination tests.

### [CLEAN-03] `if (!res.ok) throw new Error(...)` fetch-guard duplicated ≥3×

- **Severity:** low **Confidence:** high
- **Location:** `companion-routes.ts:305,346,373`; `ollama-service.ts:36,57,107`;
  `ai-providers.ts:152,208`
- **Problem:** Same "check `res.ok`, read body, throw" boilerplate repeated across HTTP clients,
  each slightly different (some read body, some don't — see CLEAN-05).
- **Fix:** Extract `assertFetchOk(res, context)` helper that reads the body once and throws a
  typed error (ties into CLEAN-07).
- **Risk:** low.

### [CLEAN-04] `RATE_LIMIT_WINDOW_MS` magic number `60_000` repeated in 8 files

- **Severity:** low **Confidence:** high
- **Location:** `ai-routes.ts:584,655,702`, `email-routes.ts:64`, `job-routes.ts:181`,
  `settings-routes.ts:122`, `workflow-routes.ts:156`, `server.ts:158`
- **Problem:** The rate-limit window `60_000` (and per-route `max` values) are inline literals in
  eight places. CLAUDE.md treats per-route rate limits as a security control (AI 10/min,
  test-ftp 5/min, job run 20/min). A literal that should be one named constant is drift-prone.
- **Fix:** Define `RATE_LIMIT_WINDOW_MS = 60_000` (+ the per-route `max` constants) in one
  service-level config module and import. Keeps the security posture auditable in one place.
- **Risk:** none.

### [CLEAN-05] Inconsistent HTTP error-envelope shape across routes

- **Severity:** low **Confidence:** medium
- **Location:** `photo-routes.ts:79-81` (returns `{ error, code }`, message stripped — correct per
  audit A-1) vs `ai-providers.ts:154` (`throw new Error('Provider API error ${status}: ${text}')`
  — message + body surfaced) vs `companion-routes.ts:305` (`throw new Error('HTTP '+status)`).
- **Problem:** Two patterns coexist: photo-routes deliberately strips messages to avoid path leaks
  (per the global `setErrorHandler` contract in CLAUDE.md), while the AI/companion clients throw
  raw `Error` whose message then flows through the 500 handler. Not a leak for the AI provider
  paths (no FS paths in those messages), but it is two different conventions for "remote call
  failed" with no documented rule on which to use.
- **Fix:** Standardise on throwing a typed error (CLEAN-07) and let the global handler shape the
  envelope; reserve the bare `{ error, code }` form for FS routes where path-leak stripping is
  the point. Document the choice once.
- **Risk:** low — review carefully so the photo-route stripping behaviour is preserved.

### [CLEAN-06] Domain throws using bare `new Error` instead of a SyncVaultError subclass

- **Severity:** low **Confidence:** medium
- **Location (worst examples):**
  - `packages/core/src/adapters/index.ts:54` — `new Error('createAdapter("sftp") requires
options.knownHosts (SEC-H1)')` → should be a config/`SyncVaultError` subtype.
  - `packages/service/src/services/ai-providers.ts:154,210` — provider API errors → an
    `AiProviderError extends SyncVaultError`.
  - `packages/service/src/services/license-service.ts:65` — license payload validation → an
    `InvalidLicenseError`.
- **Problem:** Project rule: "Custom error classes extending `SyncVaultError`." A strong hierarchy
  already exists (`errors.ts`, 13 subclasses), but a handful of genuine domain errors still throw
  bare `Error`, so they can't be discriminated by `instanceof` at the boundary.
- **Fix:** Add the 2-3 missing subclasses (`AiProviderError`, `InvalidLicenseError`, an adapter
  config error) and use them at these sites. ~16 bare `throw new Error` exist in prod; only these
  ~5 are true domain errors — the rest (`Job not found`, `SFTP session not connected`) are fine.
- **Risk:** none.

### [CLEAN-07] Swallowed errors that discard the original cause (3 genuine sites)

- **Severity:** low **Confidence:** high
- **Location:**
  - `packages/core/src/relay/relay-client.ts:177-185` — `.catch(() => { … status:500,
'Internal handler error' })`: the original handler error is dropped entirely before sending a
    generic 500 to the peer. Nothing is logged, so a failing relay handler is invisible
    server-side. (Relay is opt-in/off-by-default per SEC-C2, so low severity.)
  - `packages/core/src/adapters/s3-adapter.ts:198-200` — inner `catch {}` on the
    `ListObjectsV2Command` fallback swallows the error with only a "fall through" comment; an S3
    permission/credential failure on the prefix-list path is indistinguishable from "object
    doesn't exist" → returns `null`. Worth a debug-level log.
  - `packages/service/src/routes/companion-routes.ts:408` — `navigator.serviceWorker.register(...)
.catch(function(){})` inside an inlined PWA bootstrap string; empty catch hides SW
    registration failure. Cosmetic (companion is opt-in), but still an empty swallow.
- **Problem:** Rule: "Never swallow errors silently." These three drop the cause without a log.
  (Other `.catch(() => …)` sites — `move.ts`, `sync-executor.ts` temp cleanup, `ai-providers.ts`
  body re-read — are documented best-effort and acceptable.)
- **Fix:** Add a `logger.debug/warn(err)` before swallowing in relay-client and s3-adapter; for
  the companion SW string, log to `console.warn` in the catch (it runs in the browser).
- **Risk:** none.

### [CLEAN-08] Scattered `1024` path/pattern length limits (magic numbers)

- **Severity:** low **Confidence:** medium
- **Location:** `file-path-policy.ts:244,263` (traversal loop bound), `workflow-schemas.ts:127,129`
  (`.max(1024)` glob), `path-policy-routes.ts:22` (`.max(1024)` path), `photo-routes.ts:36`
  (`.max(10_000)` moves).
- **Problem:** Security-relevant bounds (max path length, max traversal depth, max batch size)
  are inline literals in multiple files; if one is tuned the others silently diverge.
- **Fix:** Name them (`MAX_PATH_LEN = 1024`, `MAX_BATCH_MOVES = 10_000`, traversal-depth bound) in
  `file-path-policy.ts` / a shared constants module and import.
- **Risk:** none.

### [CLEAN-09] Dead code — none found (positive finding)

- **Severity:** info **Confidence:** medium
- No unreachable branches, no commented-out code blocks, no obviously-unreferenced exports
  surfaced in the sweep. Lint (no `no-unused-vars` errors) corroborates.

### [CLEAN-10] Service port `7432` hard-coded across renderer + main + e2e

- **Severity:** low **Confidence:** high
- **Location:** `electron-main.ts:28,153,156` (CSP `connect-src` + service mgmt),
  `useServiceApi.ts` BASE_URL, `useWebSocket.ts` WS_URL, plus e2e helpers.
- **Problem:** The localhost port `7432` is repeated. CLAUDE.md already calls out the
  `localhost` vs `127.0.0.1` CSP coupling — the port is part of that same load-bearing string,
  and a change must stay in sync across CSP, fetch base, and WS base.
- **Fix:** Export a single `SERVICE_PORT = 7432` (and derive the `http://localhost:7432` /
  `ws://localhost:7432` URLs from it) from a shared module consumed by main + renderer. Note the
  CSP header is a static string and can't import a TS const directly — keep that one literal but
  comment-link it to the constant.
- **Risk:** low — verify CSP/WS/fetch all still resolve to `localhost:7432` after refactor.

---

## Returned Summary

### Severity-sorted findings

| ID       | Sev    | Title                                                                                               |
| -------- | ------ | --------------------------------------------------------------------------------------------------- |
| DEP-01   | medium | nodemailer CRLF header injection — patch within v8 (only prod-runtime vuln; low exposure)           |
| DEP-05   | medium | Storybook 8.6 addons vs 10.2 core MISMATCH — align all `@storybook/*` to 10.2                       |
| CLEAN-02 | medium | Pagination parse/clamp duplicated 4× in run-routes.ts — extract helper                              |
| DEP-02   | low    | vite high advisory (dev/build only) — patch within v7                                               |
| DEP-03   | low    | concurrently→shell-quote critical (dev-only) — bump concurrently@10                                 |
| DEP-04   | low    | storybook/esbuild/uuid/form-data/transitives (dev-only)                                             |
| DEP-14   | low    | dagre 2→3 / jsdom / lint-staged / commitlint (dev/UI)                                               |
| DEP-16   | low    | safe minor/patch sweep (aws-sdk, better-sqlite3, zod, react, playwright, ts-eslint, electron patch) |
| CLEAN-01 | low    | console.warn in local-fs-adapter — route through StructuredLogger                                   |
| CLEAN-03 | low    | `!res.ok` fetch-guard duplicated ≥3× — extract assertFetchOk                                        |
| CLEAN-04 | low    | rate-limit window `60_000` magic number ×8 — name a constant                                        |
| CLEAN-05 | low    | inconsistent HTTP error-envelope shape across routes                                                |
| CLEAN-06 | low    | ~5 domain throws use bare `new Error` not SyncVaultError subclass                                   |
| CLEAN-07 | low    | 3 genuine error-swallows (relay-client, s3-adapter, companion SW) discard cause                     |
| CLEAN-08 | low    | scattered `1024` path/pattern limits — name constants                                               |
| CLEAN-10 | low    | service port `7432` hard-coded across main/renderer/e2e                                             |
| DEP-15   | info   | @types/node 25 vs engines node>=24 — align to runtime floor                                         |
| DEP-06   | info   | electron 40→42 RISKY — stay on 40, patch to 40.10.3                                                 |
| DEP-07   | info   | typescript 5→6 RISKY — defer                                                                        |
| DEP-08   | info   | vite 7→8 — defer                                                                                    |
| DEP-09   | info   | eslint 9→10 — defer                                                                                 |
| DEP-10   | info   | i18next 25→26 + react-i18next 16→17 — defer, move as pair                                           |
| DEP-11   | info   | commander 14→15 — defer                                                                             |
| DEP-12   | info   | nodemailer 8→9 + @types 7→8 — defer (patch 8.x now)                                                 |
| DEP-13   | info   | @fastify/\* plugin majors — hold at Fastify-5-compatible line                                       |
| DEP-A1   | info   | No deprecated APIs in shipped code (positive)                                                       |
| CLEAN-09 | info   | No dead code found (positive)                                                                       |

### Recommended dep actions

**Do now (safe, non-breaking, one PR + `npm run ci:local`):**

- nodemailer → latest **8.x** patch (fixes CRLF advisory; do NOT jump to 9). [DEP-01]
- vite → latest **7.x** patch (clears the high dev advisory). [DEP-02]
- Safe-minor sweep: `@aws-sdk/client-s3 3.1068`, `better-sqlite3 12.11` (native — rebuild),
  `zod 4.4`, `react/react-dom 19.2.7` (+ matching `@types`), `playwright 1.61`,
  `typescript-eslint 8.61`, `electron 40.10.3` (native — rebuild, no ABI change). [DEP-16/DEP-06]
- `concurrently@10` (dev-only; fixes shell-quote critical). [DEP-03]
- Align all `@storybook/*` to **10.2** (resolves the mismatch + clears most dev advisories);
  dev-only so contained — but touches `.storybook/` config. [DEP-05]

**Defer (major bump, RISKY for a stability-critical backup tool — needs a dedicated window + full e2e):**

- electron 40→42 (Chromium + Node ABI + native rebuild). [DEP-06]
- typescript 5→6 (strict-mode new errors). [DEP-07]
- vite 7→8, eslint 9→10 (build/lint config churn). [DEP-08/09]
- i18next 25→26 + react-i18next 16→17 (move together; product-critical i18n). [DEP-10]
- nodemailer 8→9 + @types 8 (SMTP path; matched majors). [DEP-12]
- all `@fastify/*` plugin majors — keep on the Fastify-5 line until Fastify 5→6 is itself
  planned (auth/rate-limit/swagger are security-load-bearing). [DEP-13]
- commander 14→15, dagre 2→3, lint-staged 16→17, commitlint 20→21 (low value). [DEP-11/14]
