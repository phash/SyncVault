# Functional Correctness Review — packages/service + packages/app

**Reviewer:** senior reviewer (read-only audit)
**Date:** 2026-06-15
**Scope:** Fastify routes / CLI / validation / error envelope / websocket (service);
Electron main + IPC + preload + React UI state/logic (app).
**Method:** spec + targeted reads, no build/test run. Every finding below was
read at the cited line. App findings FUNC-S-30..59 were produced by two
sub-agents and then independently re-verified against source by me;
service findings FUNC-S-01..29 are mine.

---

## Backlog verification (asked to confirm)

| Item                                                                             | Status              | Evidence                                                                                                     |
| -------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| SEC-M5 — POST /known-hosts overwrites fingerprint w/o audit log                  | **FIXED**           | `known-hosts-routes.ts:73-87` warns on fingerprint change before upsert.                                     |
| STABILITY-M1 — error-code propagation                                            | **FIXED**           | `job-routes.ts:210-218` derives status from typed `JobStateError.code`, not message text.                    |
| Orphan `status='running'` sweep on start                                         | **FIXED**           | `sync-engine-service.ts:280-288` calls `repos.runs.sweepOrphanRunningRuns()` first thing in `start()`.       |
| Audit A-1 — canonical `resolveSafePath` for all fs ops + re-validate after mkdir | **FIXED**           | `photo-routes.ts:114-167`, `run-routes.ts:225-345` capture `safeFrom/safeTo` and re-validate after `mkdir`.  |
| Undo restore 409 on delete+target-exists                                         | **FIXED**           | `run-routes.ts:264-277` returns `{code:'target-exists'}` for `action='delete'`.                              |
| Auth mandatory on embedded service                                               | **CONFIRMED**       | `server.ts:256-258` registers auth unless `enableAuth:false`; `start.ts:9` (standalone) does not disable it. |
| SENSITIVE_KEYS single source for forbidden generic PUT                           | **CONFIRMED**       | `settings-routes.ts:33-36` derives `FORBIDDEN_GENERIC_SETTINGS_KEYS` from `SENSITIVE_KEYS`.                  |
| i18n key parity de/en/it/fr/es                                                   | **CONFIRMED EQUAL** | 778 flattened keys each, no missing key in any locale (verified by flatten+diff).                            |

All named backlog items are correctly closed. Findings below are **net-new**.

---

## Findings

### [FUNC-S-01] CLI never sends the bearer token — every `/api/*` command 401s against the running service

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/service/src/cli/cli.ts:31-62` (`apiFetch`), call sites L134/L174/L219/L249/L493/L539
- **Product impact:** {easy} The shipped `syncvault` CLI (`list`, `run`, `logs`, `export`, `import`) is dead on arrival against the real, auth-enabled service — every call returns `401 Missing Authorization header`.
- **Problem:** Auth is mandatory (`server.ts:256`, `auth.ts:33-44` rejects any `/api/*` request without `Authorization: Bearer <token>`). `apiFetch` sets only `Content-Type` and never adds an `Authorization` header. There is no token-loading code anywhere in `cli.ts` (grep for `Bearer|token|Authorization` → no matches), even though `start.ts:19-22` writes a `dev-auth-token` sidecar specifically for clients to read. Only `status`/`service status` work because they hit non-`/api` `/health`. `cli.spec.ts` has no auth assertion, so this is untested.
- **Fix:** Read the token (env `SYNCVAULT_TOKEN`, else the `dev-auth-token` sidecar under userData) once at startup; add `Authorization: Bearer ${token}` to the `headers` spread in `apiFetch`. On 401 print a clear "set SYNCVAULT_TOKEN / service not paired" message.
- **Test:** `cli.spec.ts` — start a `createServer()` with auth enabled (default), run `list` with a valid token env → table; run without → exits non-zero with an auth message. (Mirror the existing fetch-mock pattern but assert the `Authorization` header is present.)

### [FUNC-S-02] Companion PWA fetches `/api/mobile/*` with no auth — feature is non-functional even when opted in

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/service/src/routes/companion-routes.ts:304,327,345,372` vs `auth.ts:33-44`; gated by `server.ts:263,285-290`
- **Product impact:** {easy/stable} When an admin sets `enableCompanion:true` expecting the documented phone dashboard, every panel shows "Could not load…" and every Run button toasts an error, because the page's `fetch('/api/mobile/...')` calls carry no bearer token and the auth hook 401s them.
- **Problem:** The companion HTML is served unauthenticated at `/companion` (correct — auth hook skips non-`/api`), but its client JS calls the auth-protected `/api/mobile/*` endpoints with bare `fetch(...)`. `server.ts:101-107` already documents this exact contradiction as the reason the feature defaults off — but opting in still yields a broken page, not a working one. Net-new note: the gate hides the bug; it does not fix it.
- **Fix:** Until the signed-pairing flow (SEC-L09) lands, either (a) serve a short-lived companion token into the page at render time and have the JS send it, or (b) mount a dedicated unauthenticated read-only `/companion/api/*` surface. Document that `enableCompanion` is non-functional until then so an admin isn't misled.
- **Test:** `companion-routes.spec.ts` — with auth on + `enableCompanion:true`, `GET /api/mobile/status` without a token returns 401, proving the page's own fetch would fail; add a positive test once a token path exists.

### [FUNC-S-03] `isPrivateHost` IPv4 regex accepts out-of-range octets and uses a wrong tuple type

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/service/src/routes/peer-routes.ts:79-87`
- **Product impact:** {stable} A peer registered with a malformed address like `10.999.0.0` or `192.168.0.0.0`-ish input is mis-handled; minor SSRF-surface sloppiness, not an open door (public IPs still rejected).
- **Problem:** `/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/` allows octets 0-999, so `10.300.1.1` passes the "private" check. The destructure `const [, a, b] = ipv4Match.map(Number) as [number, number, number, number, number]` asserts a 5-tuple on a 5-element array (match + 4 groups) but only reads `a,b` — the cast is misleading and there's no 0-255 bound check. Practical exploitability is low because the host is later only dialed over plain HTTP on the LAN, but a `10.x` public-routable-looking string slipping through is a correctness defect.
- **Fix:** After the regex, validate each octet `>= 0 && <= 255`; reject otherwise. Drop the 5-tuple cast.
- **Test:** `peer-routes.spec.ts` — `POST /peers {host:'10.300.1.1'}` → 400; `10.0.0.1` → 201.

### [FUNC-S-04] `relayServer` is a module-level singleton with no reset — state bleeds across server instances/tests

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/service/src/routes/relay-routes.ts:15,80`
- **Product impact:** {stable} Connected-peer state from one `createServer()` instance persists into the next within the same process; `GET /api/relay/peers` can report stale peers after a restart-in-process, and tests lack the `clearX()` escape hatch the other module stores provide.
- **Problem:** `peer-routes.ts` (`peers` Map + `clearPeers`), `mobile-routes.ts` (`notifications` + `clearMobileNotifications`), and `verification-routes.ts` (`verificationReports` + `clearVerificationReports`) all expose a reset for their module singletons. `relay-routes.ts` exports `relayServer` but no `clearRelay()` / reset, so its connection set is unresettable. Relay is opt-in (default off), limiting blast radius.
- **Fix:** Add `export function clearRelay() { relayServer.reset(); }` (or instantiate per-plugin instead of at module scope, matching how routes are registered fresh per `createServer`).
- **Test:** `relay-routes.spec.ts` — create two servers in one process, connect a peer to the first, assert the second's `/api/relay/peers` is empty.

### [FUNC-S-05] `GET /mobile/jobs` always reports `nextRun: null`

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/service/src/routes/mobile-routes.ts:139`
- **Product impact:** {easy} The mobile/companion job list can never show a next-scheduled time; the field is hard-wired `null` with a "// for now" comment, so the UI's "next run" is permanently blank.
- **Problem:** The summary computes `lastRun` from the run repo but stubs `nextRun: null`. The scheduler holds the cron next-fire info; it just isn't surfaced.
- **Fix:** Expose a `getNextRun(jobId)` on the scheduler (node-cron exposes next dates) and populate it here. If out of scope, drop the field from the response + type so clients don't render a dead column.
- **Test:** `mobile-routes.spec.ts` — a job with a cron trigger returns a numeric `nextRun`.

### [FUNC-S-06] `EmailService.createTransport` comment claims it allows self-signed certs but `rejectUnauthorized:true` forbids them

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/service/src/services/email-service.ts:216-219`
- **Product impact:** {stable} A user on a corporate SMTP relay with a self-signed cert gets an opaque TLS failure on "Send test email"; the in-code comment says self-signed is allowed in dev (it isn't), so the next maintainer may "fix" a non-bug or loosen security to match the comment.
- **Problem:** `tls: { /* Allow self-signed certs in development */ rejectUnauthorized: true }` — comment and code contradict. The secure behaviour (reject) is correct; the comment is wrong and dangerous (invites someone to flip it to `false`).
- **Fix:** Delete the misleading comment. If self-signed dev support is genuinely wanted, gate it behind an explicit env flag + a redacted warning log, never a silent default.
- **Test:** n/a (doc fix) — or `email-service.spec.ts` asserting `rejectUnauthorized` stays `true`.

### [FUNC-S-07] `smtp_from` accepts any non-empty string (not email-validated) while `notification_email` is

- **Severity:** low
- **Confidence:** medium
- **Location:** `packages/service/src/routes/email-routes.ts:14-22`
- **Product impact:** {easy/stable} A typo in the From address (`smtp_from: "noreply"`) is accepted by the API, then rejected by the SMTP server at send time with a cryptic 5xx — the error surfaces only on the first real notification, not when saving.
- **Problem:** `notification_email: z.string().email()` is validated, but `smtp_from: z.string().min(1)` is not. The From header is just as send-critical.
- **Fix:** Allow either a bare email or a `Name <email>` form: validate with a small refine (parse the angle-bracket address and `.email()` it) or at minimum `z.string().email()` if plain addresses are expected.
- **Test:** `email-routes.spec.ts` — `PUT /settings/email {smtp_from:'noreply'}` → 400.

### [FUNC-S-08] `GET /runs/:id` default pagination limit (`MAX_PAGE_LIMIT=200`) is inconsistent with the list endpoints' default of 20

- **Severity:** info
- **Confidence:** high
- **Location:** `packages/service/src/routes/run-routes.ts:100` vs L51/L143/L177
- **Product impact:** {perf} A client that omits `?limit` on `GET /runs/:id` silently gets up to 200 log rows (the max), while `GET /runs`/`GET /jobs/:id/runs` default to 20 — an undocumented asymmetry the UI must know about, and a larger-than-expected payload for a naive caller.
- **Problem:** `/runs/:id` and `/undo` default to `MAX_PAGE_LIMIT`; `/runs` and `/jobs/:id/runs` default to 20. Both are internally valid (clamped), but the inconsistent default is a foot-gun for any new consumer and contradicts the "paginate to protect the event loop" rationale in the file's own comment.
- **Fix:** Pick one documented default (e.g. 50) for all four, or annotate the intentional difference. Not a correctness bug — flagged so the choice is deliberate.
- **Test:** n/a / a snapshot test pinning each endpoint's default.

### [FUNC-S-50] LogsPage filter/WS refetch race — a slow earlier fetch overwrites newer filtered results

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/LogsPage.tsx:114-165`
- **Product impact:** {stable} The run-history table can silently display results for a stale filter set, showing wrong data with no indication — a "looks successful but is wrong" outcome the stability rule forbids.
- **Problem:** `loadData` (L114) is recreated on every filter change (deps L148) and re-run by both the filter effect (L150-152) and the WS effect (L155-165). The `Promise.all([fetchJobs, fetchRuns])` has no ignore/abort guard, so two in-flight calls can resolve out of order and the last-to-resolve `setRuns` wins. `RunLogModal` already solves this with a `fetchIdRef`; LogsPage doesn't.
- **Fix:** Add a `fetchIdRef` (or `let cancelled=false` cleanup) captured per invocation; bail before `setRuns/setJobs` if a newer fetch superseded this one.
- **Test:** Mock `fetchRuns` so the first call resolves after the second; fire two filter changes; assert the table reflects the second filter.

### [FUNC-S-51] `step:progress` workflow events are dropped — per-step live progress never updates

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/hooks/useWorkflowProgress.ts:38-117` (guard L39-47 allows it; switch L52-113 has no case for it)
- **Product impact:** {stable} During a running workflow each step's `filesCopied/filesTotal/currentFile` stay frozen at their init `0/0/''`; the pipeline UI shows no per-step progress although the service emits `step:progress` (confirmed broadcast at `ws-routes.ts:75-77`).
- **Problem:** The early-return guard explicitly lets `step:progress` through (L41), but the `switch` has cases only for `step:started/completed/log` and `run:summary` — `step:progress` falls through with no effect.
- **Fix:** Add `case 'step:progress'`: look up `run`/`step` like the other cases, write `step.filesCopied/filesTotal/currentFile` from the payload, re-create the `steps` map, `next.set(...)` (same immutable pattern as `step:completed`).
- **Test:** Feed `step:started` then `step:progress` into `handleEvent`; assert `runs.get(runId).steps.get(stepId).filesCopied/currentFile` reflect the payload.

### [FUNC-S-52] Editing a workflow opens a blank "new job" editor (wrong navigation param key)

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/JobsPage.tsx:368-374` vs `JobEditorPage.tsx:119-154`
- **Product impact:** {easy/stable} Clicking Edit on a workflow card drops the user into an empty create-job wizard; saving creates a brand-new job instead of updating the workflow — silent wrong behaviour.
- **Problem:** `JobsPage.handleEdit` navigates `navigate('job-editor', { workflowId: id })` for workflows, but `JobEditorPage` only reads `params['jobId']` (L120) and only calls `api.fetchJob` (L137). With `jobId` undefined, `isEditMode=false`, the load effect bails (L134), the form stays at `defaultFormState`, and there is no workflow code path in this page at all.
- **Fix:** Minimal: in `JobsPage.handleEdit` route workflows to the actual pipeline/workflow editor instead of `job-editor`. Fuller: have `JobEditorPage` detect `params['workflowId']`, `api.fetchWorkflow`, and branch save to `updateWorkflow`.
- **Test:** Render `JobsPage` with one workflow, click its edit button; assert the navigation target loads the workflow (not a blank job form).

### [FUNC-S-53] Undo "Backup Time" column displays the expiry timestamp, not the backup time

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/UndoPage.tsx:296` (header) + L344-347 (value)
- **Product impact:** {stable/easy} In a data-recovery tool where timing is decisive, the column labeled `undo.backupTime` renders `formatDate(item.expiresAt)` — users see the scheduled-cleanup date presented as the backup date.
- **Problem:** `UndoItem` (core `types.ts`) has only `expiresAt`, no `createdAt`/`backedUpAt`. The UI binds a "Backup Time" header to `expiresAt`. Different moments → semantically wrong.
- **Fix:** Minimal: relabel the column to "Expires" (`undo.expiresAt`). Fuller: add a `createdAt` field through `UndoItem` + repo + API and bind to it.
- **Test:** Render `UndoPage` with a known `expiresAt`; assert the header reads "Expires" (or a genuine backup timestamp renders), not "Backup Time" over the expiry value.

### [FUNC-S-54] JobCard "Stop" button is a no-op — a running job can't be cancelled from the Jobs grid

- **Severity:** high
- **Confidence:** high
- **Location:** `packages/app/src/renderer/components/JobCard.tsx:164-172`; `JobsPage.tsx:564-576,591-603`
- **Product impact:** {stable/easy} When a job is running, the only primary action shown is the ■ Stop button — which has no `onClick`. The user cannot stop a runaway sync from the Jobs page even though `useServiceApi.cancelJob` (→ `POST /api/jobs/:id/cancel`, exists) is available.
- **Problem:** The running-state branch renders a button with `aria-label`/`data-testid` but no handler, and `JobsPage` never threads a stop/cancel prop into `JobCard` (it wires only `onStart/onEdit/onDelete/onPause/onResume`).
- **Fix:** Add `onStop?: (id:string, isWorkflow:boolean)=>void` to `JobCard`, wire the Stop button `onClick` (with `e.stopPropagation()`); in `JobsPage` implement via `api.cancelJob(id)` then `loadData()`.
- **Test:** Render `JobCard` running with an `onStop` spy; click `job-stop-${id}`; assert `onStop` fired with the id.

### [FUNC-S-55] Batch undo restore aborts on first failure, mis-reports the success count, and skips reload

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/UndoPage.tsx:142-161`
- **Product impact:** {stable} If any item in a multi-select restore throws (e.g. the documented 409 `target-exists`), the `for…of await` aborts: later items are never attempted, the selection isn't cleared, the list isn't reloaded, and the toast still implies all `selected.size` succeeded — leaving the UI inconsistent with disk.
- **Problem:** `for (const id of selected) await api.restoreUndoItem(id)` (L147-149) inside a single try/catch. One rejection jumps to catch, skipping `setSelected`/`loadItems`; the success toast at L150-153 reports `count: selected.size` though it's only reached if every item succeeded — and partial completion (some succeeded pre-throw) is unreported.
- **Fix:** Use `Promise.allSettled` (or per-item try/catch); count fulfilled vs rejected; always clear the succeeded ids and `await loadItems()` in a `finally`; surface "restored N, failed M".
- **Test:** Mock `restoreUndoItem` to reject the 2nd of 3; trigger batch restore; assert all 3 attempted, list reloaded, message reports partial result.

### [FUNC-S-56] Run-history / Logs filters operate only over the most-recent 200 runs (client-side)

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/renderer/pages/LogsPage.tsx:118-141`
- **Product impact:** {stable/easy} A user filtering by date range or status sees an apparently authoritative result that silently excludes any run older than the latest 200 — "no runs in March" can be wrong because March's runs fell off the cap.
- **Problem:** `fetchRuns({ limit: 200 })` then `.filter(...)` in the client (L120-139). There is no server-side filter pass-through and no "showing latest 200" indicator, so the filter result is misleading once history exceeds 200 runs.
- **Fix:** Either push `jobId/status/from/to` to the server query and paginate server-side, or show an explicit "filtering the latest 200 runs" notice and a "load more" control. Backend already clamps to `MAX_PAGE_LIMIT=200`, so client-side-only filtering can never be complete.
- **Test:** Seed >200 runs with an old run matching a date filter; assert it appears (server-side) or that a "latest-200 only" notice renders.

### [FUNC-S-57] Deep links registered with the OS but never dispatched — `handleDeepLink` is dead code

- **Severity:** medium
- **Confidence:** high
- **Location:** `packages/app/src/main/electron-main.ts:245,253-258`; `deep-links.ts:21-35`
- **Product impact:** {easy} A `syncvault://open/job?id=123` link does nothing but focus the current page; the deep-link feature is wired at the OS level and unit-tested but never routed into the app.
- **Problem:** `setupDeepLinks()` registers the `syncvault:` protocol and `handleDeepLink()` is implemented, but nothing calls it. The `second-instance` handler ignores `argv` (where Windows delivers the URL) and only `show()/focus()`es; there's no cold-start `process.argv` parse and no macOS `open-url` handler.
- **Fix:** In `second-instance`, scan `argv` for a `syncvault://` entry, pass to `handleDeepLink`, forward `{action,params}` to the renderer over a whitelisted IPC channel; also parse `process.argv` once on cold start and add `app.on('open-url', …)`.
- **Test:** Unit: `second-instance` with a `syncvault://open/job?id=123` arg triggers a navigation send with `action:'open/job'`.

### [FUNC-S-58] Main-process ServiceManager opens a second authenticated WebSocket whose forwarded channels nothing consumes

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/app/src/main/service-manager.ts:35-102`; wired at `electron-main.ts:203-204`; renderer uses its own WS at `renderer/hooks/useWebSocket.ts`
- **Product impact:** {perf} A redundant second WS to `localhost:7432/ws` (plus a 100 ms-poll reconnect loop until the token appears) is held for the whole app lifetime with no consumer — wasted sockets/CPU against the cold-start budget.
- **Problem:** `connectWebSocket()` forwards `service:status-changed`/`job:progress`/`job:finished` to the renderer, but the renderer subscribes to none of them (it opens its own WS); the three preload channels are otherwise unused.
- **Fix:** Either delete the ServiceManager WS forwarding + the three unused preload channels, or give them a real consumer (drive the tray — see FUNC-S-59). Pick a single WS owner.
- **Test:** Assert exactly one WS connection to `/ws` per launch.

### [FUNC-S-59] Tray status never updates — `TrayManager.updateStatus` is never called in production

- **Severity:** low
- **Confidence:** high
- **Location:** `packages/app/src/main/tray-manager.ts:80-117` (only exercised by its spec)
- **Product impact:** {easy} The tray icon + "Status" menu line are frozen at `idle` forever; they never show running/error, so the tray status is misleading.
- **Problem:** `updateStatus()` is implemented + tested but no production code path calls it; the only activity signal (the ServiceManager WS) is itself dead-ended (FUNC-S-58).
- **Fix:** Drive `trayManager.updateStatus('running'|'idle'|'error', mainWindow)` from the ServiceManager WS job events — resolving FUNC-S-58 and this together.
- **Test:** Feeding a `job:progress` WS message to ServiceManager calls `updateStatus('running', …)`; `job:finished` returns to `idle`.

### [FUNC-S-60] `app:openDocs` claims success without verifying the manual file exists

- **Severity:** info
- **Confidence:** medium
- **Location:** `packages/app/src/main/ipc-handlers.ts:167-191`
- **Product impact:** {easy} If the packaged manual path is wrong (asarUnpack drift) the user clicks "Open manual", nothing opens, and the `{success:false}` envelope may not be surfaced — a silent no-op.
- **Problem:** `openDocs` builds `app.asar.unpacked/docs/manual/index.html` and returns a structured envelope but only `console.warn`s on failure and never checks existence before claiming success; whether the Help page renders the error envelope is unverified.
- **Fix:** `fs.access` the manual path before `shell.openPath`; return a distinct `code:'not-found'` on miss; ensure the Help page shows a toast when `success===false`.
- **Test:** `openDocs` with a non-existent manual path returns `{success:false}` and does not call `shell.openPath`.

---

## Items explicitly checked and found CORRECT (no finding)

- **before-quit ordering** — `syncEngine.stop()` runs before `embeddedServer.close()`; recursive quit guarded by `isAsyncQuitInProgress`; single `close()`.
- **Updater** — `autoDownload=false`, download gated behind the UI button; `autoInstallOnAppQuit` only post-consent.
- **CSP** — prod `style-src 'self'; style-src-attr 'unsafe-inline'`, dev loosens `style-src` for Vite HMR; not swapped.
- **shell.openExternal** — allowlist `https:`/`mailto:` (+`http:` only under `SYNCVAULT_ALLOW_HTTP_OPEN=1`); docs use `shell.openPath` via `app:openDocs`.
- **IPC contract** — all CHANNELS are `ipcMain.handle` (invoke-compatible); preload invoke targets all map to handlers; no handle/on mismatch.
- **/ws + /relay auth** — fail-closed on missing server token (SEC-C3/L12), `timingSafeEqual` constant-time compare.
- **ws-routes broadcasts** — `step:progress` IS emitted (so FUNC-S-51 is a renderer-only bug), all job/step events forwarded with `{type,payload}` shape.
- **Global error handler** (`server.ts:307-323`) — logs full server-side, returns only errno `code` for 5xx, forwards safe 4xx messages — no path leak.
- **Photo/run/undo routes** — canonical-path A-1 handling and 409 target-exists correct (verified line-by-line).
- **Pagination clamping** — all list endpoints `Math.min(rawLimit, MAX_PAGE_LIMIT=200)` with `isNaN`/negative rejection.
- **Dashboard `runs[0]` as latest** — correct (RunRepository orders `started_at DESC`).
- **i18n** — 778 keys per locale, no missing key in any of de/en/it/fr/es.

---

## Severity-sorted summary

| ID        | Sev    | Title                                                                          |
| --------- | ------ | ------------------------------------------------------------------------------ |
| FUNC-S-01 | high   | CLI never sends bearer token — every `/api/*` command 401s                     |
| FUNC-S-52 | high   | Editing a workflow opens a blank "new job" editor (wrong param key)            |
| FUNC-S-54 | high   | JobCard "Stop" button is a no-op — can't cancel a running job                  |
| FUNC-S-02 | medium | Companion PWA fetches `/api/mobile/*` with no auth — broken even when opted in |
| FUNC-S-50 | medium | LogsPage filter/WS refetch race overwrites newer results                       |
| FUNC-S-51 | medium | `step:progress` events dropped — workflow per-step progress frozen             |
| FUNC-S-53 | medium | Undo "Backup Time" column shows the expiry timestamp                           |
| FUNC-S-55 | medium | Batch undo restore aborts on first failure + mis-reports count                 |
| FUNC-S-56 | medium | Logs filters operate only over the latest 200 runs (silent)                    |
| FUNC-S-57 | medium | Deep links registered with OS but never dispatched (dead code)                 |
| FUNC-S-03 | low    | `isPrivateHost` IPv4 regex accepts out-of-range octets                         |
| FUNC-S-04 | low    | `relayServer` module singleton has no reset (state bleed)                      |
| FUNC-S-05 | low    | `GET /mobile/jobs` always returns `nextRun: null`                              |
| FUNC-S-06 | low    | EmailService comment claims self-signed allowed; code rejects                  |
| FUNC-S-07 | low    | `smtp_from` not email-validated while `notification_email` is                  |
| FUNC-S-58 | low    | ServiceManager opens a 2nd WS with no consumer                                 |
| FUNC-S-59 | low    | Tray status never updates (`updateStatus` never called)                        |
| FUNC-S-08 | info   | `GET /runs/:id` default limit (200) inconsistent with list (20)                |
| FUNC-S-60 | info   | `app:openDocs` claims success without checking manual exists                   |
