# SyncVault — Architecture Documentation (arc42)

> **Status:** v0.2.1 (tag `v0.2.1`, released 2026-04-11).
> This document is a living reference — update it when the architecture
> changes, not after the fact. Last comprehensive refresh: 2026-04-11
> end-of-session audit.
>
> For point-in-time architectural decisions see [`adr/`](adr/).
> For the original product vision (partially outdated) see
> [`konzept.md`](konzept.md).
> For the current release state see [`../CHANGELOG.md`](../CHANGELOG.md).

## 1. Introduction and Goals

### 1.1 Requirements overview

SyncVault is a desktop backup and file-synchronisation tool. Users create
**sync jobs** with a source location, a destination location, a mode
(backup / one-way mirror / bidirectional merge), triggers (cron, file
watcher, drive-connect, system-start, manual), filters, and options
(encryption, versioning, conflict strategy). The service runs jobs in the
background, reports per-file progress via WebSocket, and persists a full
audit trail (runs, logs, undo items) in SQLite.

### 1.2 Quality goals — the three load-bearing words

Ranked in priority order, these override every other consideration:

1. **Easy to use.** Target user is a prosumer / IT admin who already
   spends their day in a dozen tools. Features must be reachable in one
   or two clicks; defaults must be safe; the UI must never demand cron
   syntax or config-file archaeology.
2. **Performant.** Cold start < 1.5 s on a reasonable machine, page
   navigation < 100 ms between warm pages, sync throughput limited by
   disk not by the engine, installer < 150 MB. Enforced in CI by
   `scripts/check-bundle-size.mjs` and the Playwright performance spec
   (`05-performance.spec.ts`).
3. **Very stable.** This is a backup tool. Silent data loss is the
   worst possible outcome. Silent misbehaviour — a sync that reports
   success but didn't actually copy the file — is worse than a loud
   error. Every filesystem-touching code path gets an integration test
   that checks the destination on disk, not just the status code. The
   **ENGINE-B1 post-mortem** (§11) is the cautionary tale.

### 1.3 Stakeholders

| Role      | Concern                                                 |
| --------- | ------------------------------------------------------- |
| End user  | Safe backup, simple setup, clear error messages         |
| IT admin  | Automation (cron + CLI), audit trail, service lifecycle |
| Developer | Fast test loop, clear architecture, stable contracts    |
| Security  | Credential handling, path policy, network posture       |
| Operator  | Observability, error recovery, runbooks                 |

## 2. Constraints

### 2.1 Technical constraints

- **Desktop platform only.** Windows 10/11 is the primary target
  (Windows Service as `NT SERVICE\syncvault.exe`). Linux (AppImage + .deb)
  is a beta target — no Windows Service mode, everything else works
  identically. (VSS and the Explorer shell extension were removed as unused
  in the 2026-10-03 review.)
- **Node 22.12+** required — stable `require(esm)` is needed for the
  `@syncvault/core` exports field when Electron compiles main process
  to CJS (see ADR pending, tracked in `phase-3-backlog.md` under
  INFRA-L1).
- **Electron 40.8.5** pinned. Native modules (better-sqlite3, keytar,
  ssh2 crypto, cpu-features) are rebuilt against the Electron ABI via
  `@electron/rebuild`; a bump requires full re-rebuild.
- **Single writer** — SQLite WAL mode; concurrent writes from the
  renderer process are not allowed. All writes flow through the service.
- **Single-process service.** Current implementation runs the Fastify
  service in-process with Electron for simpler deployment. A future
  refactor (PERF-A1/A2) would move the service to its own process.
- **Local-first CI.** GitHub Actions workflows are `disabled_manually`
  (see `CLAUDE.md` § CI — local-first HARD RULE). Pre-merge gate is
  `npm run ci:local`.

### 2.2 Organisational constraints

- **Spec-Driven Development (SDD)** is mandatory — no production code
  without a preceding failing spec. Enforced by review convention, not
  tooling.
- **Conventional Commits** enforced by commitlint + husky pre-commit
  hook.
- **No unauthorised destructive git operations**, no workflow re-enable,
  no push-as-CI-trigger (CLAUDE.md hard rule).

### 2.3 Conventions

- TypeScript strict mode + `noUncheckedIndexedAccess`.
- No `any`; `unknown` + Zod at boundaries.
- Zod discriminated unions for trigger/workflow/action variants.
- Repository pattern per entity (`JobRepository`, `RunRepository`, …).
- Tests use in-memory SQLite (`:memory:`).
- 5 locales enforced by parity tests.

## 3. Context and Scope

### 3.1 Business context

```
                      ┌────────────────┐
                      │  End user (GUI)│
                      └────────┬───────┘
                               │
                               │ clicks / keyboard
                               ▼
┌───────────────┐      ┌────────────────┐      ┌──────────────────┐
│  IT admin CLI │◄────►│   SyncVault    │◄────►│  File systems    │
│  (syncvault)  │      │  (local host)  │      │ (local, SMB)     │
└───────────────┘      │                │      │                  │
                       │                │      │                  │
┌───────────────┐      │                │      └──────────────────┘
│  Email SMTP   │◄────►│                │
│  (notify)     │      │                │      ┌──────────────────┐
└───────────────┘      │                │◄────►│  OS keyring      │
                       │                │      │  (DPAPI/libsecret│
┌───────────────┐      │                │      │  via keytar)     │
│  Anthropic API│◄────►│                │      └──────────────────┘
│  (AI job bot) │      │                │
└───────────────┘      │                │      ┌──────────────────┐
                       │                │      │                  │
┌───────────────┐      │                │      │                  │
│  Mobile PWA   │◄────►│                │      └──────────────────┘
│  (companion)  │      └────────────────┘
└───────────────┘
```

External systems:

| System              | Protocol                        | Direction   | Auth                    |
| ------------------- | ------------------------------- | ----------- | ----------------------- |
| Local filesystem    | Node `fs`                       | RW          | OS user rights          |
| SMB / network share | Node `fs` (OS-mounted)          | RW          | OS user rights          |
| FTP server          | `basic-ftp` (connection test)   | R           | Keyring credentials     |
| OS keyring          | `keytar`                        | RW          | OS-local trust          |
| SMTP                | `nodemailer`                    | send        | User-configured         |
| Anthropic API       | HTTPS + `assertSafeExternalUrl` | send/recv   | API key from OS keyring |
| Peer SyncVault      | WebSocket (LAN relay)           | RW          | Relay-level auth (§8.5) |
| Mobile PWA          | HTTP/WebSocket                  | read-mostly | localhost only          |

### 3.2 Technical context

```
             ┌────────────────────────────────────────────────┐
             │  Electron Renderer (React 19 SPA)              │
             │  — Vite, React.lazy splits, i18n, violet dark  │
             └─────────┬──────────────────────┬───────────────┘
                       │ contextBridge        │ fetch / WS
                       │ (preload.ts)         │ http://localhost:7432
                       ▼                      ▼
             ┌───────────────────┐  ┌──────────────────────┐
             │  Electron Main    │  │  Embedded Service    │
             │  — tray, updater, │  │  (Fastify @ 7432)    │
             │    window, BMC    │◄─┤  — job CRUD, runs,   │
             │    IPC allowlist  │  │    logs, workflows,  │
             └───────────────────┘  │    AI, peers, photo  │
                       │            │                      │
                       │            │  Rate limit: 100/min │
                       │            │  global + overrides  │
                       │            └───────┬──────────────┘
                       │                    │
                       │                    ▼
                       │            ┌──────────────────────┐
                       │            │  @syncvault/core     │
                       │            │  — sync engine       │
                       │            │  — diff calculator   │
                       │            │  — sync executor     │
                       │            │  — adapters (× 5)    │
                       │            │  — crypto (AES-GCM)  │
                       │            │  — VSS (Windows)     │
                       │            │  — repos (SQLite)    │
                       │            │  — file path policy  │
                       │            │  — structured logger │
                       │            └──────────────────────┘
                       │
                       │                 SQLite (WAL)
                       └──────────────── %APPDATA%\SyncVault\*.db
```

## 4. Solution Strategy

| Concern                         | Strategy                                                        |
| ------------------------------- | --------------------------------------------------------------- |
| **Reliability over cleverness** | Every sync path has a real-sync e2e test that writes to disk    |
| **Defence in depth**            | Path policy at 5 layers: schema, adapter, engine, workflow, IPC |
| **Secrets out of the DB**       | OS keyring via keytar; DB marks migrated entries with `'***'`   |
| **Fast feedback loop**          | Local CI (`npm run ci:local`) mirrors disabled remote workflows |
| **I18n correctness**            | 49 parity tests + 70 jsdom locale smoke tests, 0 key drift      |
| **No silent data loss**         | Integration tests assert filesystem state, not HTTP status      |
| **Bundle discipline**           | Vite `manualChunks` + gzip budgets in CI                        |
| **Testable cross-platform**     | `itWin` + `ABS()` helpers for platform-aware specs              |

## 5. Building Block View

### 5.1 Whitebox: overall monorepo

```
packages/
├─ core/         — sync engine, adapters, repos, crypto, models
│  └─ src/
│     ├─ sync-engine/    — DiffCalculator, SyncExecutor, strategies
│     ├─ adapters/       — local-fs, ftp (test-ftp only)
│     ├─ repos/          — Job, Run, Log, Undo, Settings, KnownHosts
│     ├─ models/         — Zod schemas, SyncAction, FilePathPolicy
│     ├─ logging/        — StructuredLogger interface
│     ├─ relay/          — Peer discovery + relay WS client/server
│     ├─ photo-sync/     — EXIF reader + organiser
│     └─ backup-verify/  — SHA-256 post-copy hash check
│
├─ service/      — Fastify REST/WS API, CLI, Windows Service, email, PWA
│  └─ src/
│     ├─ routes/         — jobs, runs, logs, ai, workflows, photo, auth/pairing
│     ├─ services/       — SyncEngineService, EmailService, AiService
│     ├─ auth/           — Bearer token, rate limit config
│     ├─ cli/            — 8 commands + shell completion
│     ├─ windows-service/— node-windows wrapper
│     ├─ companion/      — Mobile PWA static assets
│     ├─ service-account.ts / windows-acl.ts — virtual service account, ACLs
│     ├─ pairing.ts      — app↔service client tokens + HMAC challenge
│     └─ logger-config.ts — shared Pino redact (CODE-C1)
│
└─ app/          — Electron main + preload + React renderer
   └─ src/
      ├─ main/          — electron-main, tray, ipc-handlers, CSP, BMC
      ├─ preload/       — contextBridge API surface
      └─ renderer/      — React 19, pages, components, i18n, pipeline
```

### 5.2 Whitebox: sync engine (most safety-critical component)

```
SyncEngineService
     │
     │ executeSync(jobId) / executeSyncResume(jobId, lastRunId)
     ▼
FilePathPolicy.resolveSafePath()   ← fails fast if source or dest escapes allowlist
     │
     ▼
┌────────────────┐          ┌───────────────────────┐
│ SourceAdapter  │          │ DestinationAdapter     │
│ .listFiles()   │          │ .listFiles()           │
└───────┬────────┘          └──────────┬─────────────┘
        │                              │
        ▼                              ▼
        ┌───────────────────────────────┐
        │ DiffCalculator.computeActions  │
        │ — returns SyncAction[] with    │
        │   direction: 'forward'|'reverse'│
        └───────────────┬────────────────┘
                        │
                        ▼
        ┌───────────────────────────────┐
        │ SyncExecutor.run               │
        │ — per-action copy/delete       │
        │ — honours action.direction     │
        │ — emits file-copied events     │
        │ — persists to runs + logs      │
        │ — writes undo backups to disk  │
        │ — calls backup-verify SHA-256  │
        └───────────────┬────────────────┘
                        │
                        ▼
        ┌───────────────────────────────┐
        │ WebSocket /ws broadcast         │
        │ — per-file progress, job:done, │
        │   job:error, job:skipped       │
        └─────────────────────────────────┘
```

**Hard rule from ENGINE-B1 (§11):** any change to the executor's copy
loop must preserve the `direction` field. The `reverse` branch reads
from `destRoot` and writes to `sourceRoot`; forward is the opposite.
Regression guards: `sync-executor.spec.ts` `reverse-direction actions
(ENGINE-B1)` describe block + `07-sync-modes.spec.ts` E1.3 / E1.5.

## 6. Runtime View

### 6.1 Manual job run (happy path)

```
User clicks "Start" in Jobs page
  → Renderer POSTs /api/jobs/:id/run
    → Fastify route validates Bearer token
      → SyncEngineService.executeSync(jobId)
        → FilePathPolicy.resolveSafePath(source) ✓
        → FilePathPolicy.resolveSafePath(dest)   ✓
        → SourceAdapter.listFiles()
        → DestAdapter.listFiles()
        → DiffCalculator.computeActions() → SyncAction[]
        → SyncExecutor.run(actions)
          → for each action (ordered):
            → honour action.direction for read/write roots
            → copy file → fs write
            → SHA-256 verify on dest
            → emit file-copied WS event
            → persist to runs + logs
        → job:done event
      → HTTP 202 Accepted
    → Renderer WS consumer updates UI live
```

### 6.2 Scheduled run

```
node-cron fires at cron spec
  → SyncEngineService.executeSync(jobId)
    → [same pipeline as 6.1]
  (if previous run still active)
  → emit job:skipped event, no second execution
```

### 6.3 Before-quit (graceful shutdown)

```
User closes window OR OS shutdown
  → Electron 'before-quit' handler:
    → embeddedServer.syncEngine.stop()  ← MUST come first, else test hangs
    → embeddedServer.close()
  → app.quit()
```

## 7. Deployment View

### 7.1 Development

- Node 22.12+, `npm install --legacy-peer-deps`, `npm run dev`
- Vite HMR on the renderer (port 5173), Fastify service on 7432
- SQLite databases under `%APPDATA%\SyncVault\` (Windows) or
  `~/.config/SyncVault/` (Linux, via `app.getPath('userData')`)

### 7.2 Production — Windows

- `electron-builder --config electron-builder.yml --win`
- Artefacts: NSIS installer (per-machine, with admin elevation for the
  Windows Service wrapper) + portable `.exe`.
- Code signing: `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` env vars picked
  up by `signtoolOptions` in electron-builder.yml. Updates verified via
  `verifyUpdateCodeSignature: true`.
- Auto-update: `electron-updater` against GitHub Releases provider;
  `autoDownload: false` — renderer gates downloads behind a user button.

### 7.3 Production — Linux (beta)

- `electron-builder --config electron-builder.yml --linux`
- Artefacts: `SyncVault-<v>.AppImage` (self-contained) +
  `SyncVault_<v>_amd64.deb` (Debian/Ubuntu x86_64).
- deb depends on: `libgtk-3-0`, `libnotify4`, `libnss3`, `libxss1`,
  `libxtst6`, `xdg-utils`, `libatspi2.0-0`, `libsecret-1-0`.
- No Windows Service mode. Everything else identical.
- ~~Known beta limitation: **FILE-POLICY-L1**~~ — fixed in v0.2.2
  (`b751408`): `getAlwaysDeniedPaths()` now returns POSIX entries for
  `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `~/.ssh`,
  `~/.gnupg`, `~/.config/SyncVault`, `~/.local/share/SyncVault`.

### 7.4 CI/CD

- GitHub Actions workflows are **disabled** (`disabled_manually`).
- Local CI via `scripts/ci/*.sh` is the authoritative gate.
- Release flow: version bump → `npm run ci:local` → rebuild installers
  → SHA256SUMS → tag → `gh release create` with artefacts.

## 8. Crosscutting Concepts

### 8.1 File path policy

Every path that crosses from untrusted input to filesystem I/O goes
through `FilePathPolicy.resolveSafePath(input, { allowedRoots })` from
`packages/core/src/models/file-path-policy.ts`. Enforced at **5 layers**:

1. Zod schema `.refine()` on `LocalLocationSchema.path` (structural)
2. `LocalFsAdapter` defence-in-depth (before every read/write)
3. `SyncEngineService.executeSync` + `executeSyncResume` (runtime)
4. Workflow executor on `source`/`copy`/`move`/`delete`/`pack`/`destination` steps
5. `WorkflowStepSchema` path fields via `workflow-schemas.ts`

Rejects: non-absolute paths, paths outside allowed roots, UNC paths,
device paths, null bytes, paths too long (>1024 chars).

~~**Known gap (FILE-POLICY-L1):**~~ Closed in v0.2.2 (`b751408`). Linux +
macOS hosts now share the same `/etc` / `/proc` / `/sys` / `/dev` /
`/boot` / `/root` / `~/.ssh` / `~/.gnupg` denylist as Windows. `SEC-M4`
symlink bypass closed in the same commit via `fs.realpathSync.native()`.

### 8.2 Error handling + logging

- Custom error classes extend `SyncVaultError` with a discriminated
  error code.
- Per-file errors must not abort the job — they are recorded in the
  `runs` row and the `logs` table, then execution continues.
- All logs are routed through `StructuredLogger` (core) or Winston
  (service). `console.warn` / `console.error` in core are disallowed
  (CODE-C2).
- Fastify Pino uses shared `withRedactDefaults()` — redacts
  `authorization`, `password`, `apiKey`, `*Key`, `privateKey`, query
  `token` (CODE-C1).
- Winston production logs land in `%APPDATA%\SyncVault\logs\` with
  daily rotation.

### 8.3 Persistence

- SQLite via `better-sqlite3`, WAL mode
- Repository pattern (one repo per entity) — `JobRepository`,
  `RunRepository`, `LogRepository`, `UndoRepository`, `SettingsRepository`,
  `KnownHostsRepository`, `WorkflowRepository`, `PeerRepository`
- Transactions for atomic multi-row updates
- Tests use `:memory:` DB per test; no shared state

~~**Known gap (ENGINE-B2):**~~ Closed in v0.2.3 (`bca814f`). The service
now passes `undoDir` through `ServerOptions` → `SyncEngineService` →
`SyncExecutor`. `backupIfExists` emits a structured `undo-backup-created`
event; the service listens for it and inserts an `undo_items` row via
`UndoRepository.create()` with a 30-day default retention. The Undo
page UI works out of the box.

### 8.4 Secrets

- **AI API keys** live in the OS keyring via `keytar`
  (`service='SyncVault'`, `account='ai-key-' + provider`). Migration
  runs once on server start; legacy scrypt-encrypted entries get the
  marker `'***'` in settings after successful migration.
- **SFTP credentials** use the same keyring backend.
- **Service auth token** is a UUID generated on first start, stored
  in `%APPDATA%\SyncVault\dev-auth-token` (development) or in the
  settings DB (production). The renderer reads it via preload IPC.
- **Storage:** DPAPI on Windows, libsecret on Linux, Keychain on macOS
  (all via keytar).

### 8.4a Windows Service account and pairing (2026-10-03)

- The service runs as the virtual account `NT SERVICE\syncvault.exe`, not
  LocalSystem. `syncvault service install` / `reconfigure` (elevated, also run
  by the installer on every update) prepare its data dir (protected DACL:
  SYSTEM, Administrators, service SID), its winsw log folder and the folder
  grants; at runtime the account only verifies them.
- Folder access for the account: elevated grants only on folders whose whole
  ancestor chain no standard user can replace; user-owned folders are granted
  by their owner from the app. Nothing is granted without the user seeing
  the folder list.
- A standard user's app controls the service with its own revocable client
  token, issued through an administrator-approved `syncvault service pair`
  and stored with DPAPI. App and CLI verify the listener on 7432 with an HMAC
  challenge before sending any token.

### 8.5 Network posture

- **Fastify listens on localhost** only (`127.0.0.1:7432`).
- **Auth is mandatory** — `createServer()` defaults to `enableAuth: true`;
  production code must never pass `false`. Bearer token required on
  every non-static request. Negative test added in v0.2.2 (TEST-GAP-4,
  commit `eb520a3`) asserts that the default rejects unauthenticated
  calls with 401.
- **Rate limiting**: global 100/min, AI chat 10/min, FTP test 5/min,
  job run 20/min. Pagination handlers clamp `limit` to 200.
- **CORS** — only `localhost:7432` is in the allowlist, NOT
  `127.0.0.1:7432`. The renderer CSP `connect-src` matches. Tests that
  POST from `page.evaluate` must use `localhost`.
- **CSP (production header):** `style-src 'self'; style-src-attr
'unsafe-inline'`. React runtime attribute styling works; `<style>`
  injection is blocked. Dev mode retains `'unsafe-inline'` on
  `style-src` for Vite HMR dynamic stylesheets — intentional and
  scoped to dev.
- **`shell.openExternal`** allowlist: `https:`, `http:`, `mailto:`.
  Local-doc opens use the dedicated `app:openDocs` IPC channel.
- **AI custom provider URLs** are validated by `assertSafeExternalUrl()`
  in `url-safety.ts` — rejects non-https, private IPs, cloud metadata
  endpoints, `redirect: 'error'` on fetch.
- **Relay peer sync (§3.1):** peer discovery is LAN broadcast; the
  relay WS server runs on the same service port. Residual risk
  SEC-L09 (ed25519 peer identity) tracked in phase-3-backlog.

### 8.6 I18n

- `react-i18next`, 5 locales (`de`, `en`, `it`, `fr`, `es`), 769 keys
  each, zero drift.
- Parity enforced by `i18n-parity.spec.ts` (49 tests): every key
  present in every locale, no empty strings, no untranslated placeholders,
  no whitespace hygiene violations.
- Rendering verified by `i18n-smoke.spec.tsx` (70 jsdom tests): every
  main page × every locale, no raw key leaks in DOM.
- Locale hot-switch in Settings page, persisted to settings DB.
- Date/number formatting via `Intl` API.

### 8.7 Accessibility

- WCAG 2.1 AA target, verified by jest-axe in CI.
- `prefers-reduced-motion` respected globally (all CSS transitions
  disabled under the media query).
- Windows High Contrast (`forced-colors: active`) supported in all
  components.
- Full keyboard navigation with visible `focus-visible` rings
  (`:focus` never removed).
- Status communicated via icon + text, never colour alone.
- Screen reader landmarks on every page.

### 8.8 Sync engine stability hard rules

- **`SyncAction.direction` is load-bearing.** Every copy action carries
  `'forward' | 'reverse'`. The executor honours it; do not re-introduce
  the `sourceRoot → destRoot` hard-code that pre-v0.2.1 had.
- **Real-sync e2e tests are non-negotiable.** Every new sync-engine
  branch (mode / filter / conflict strategy / adapter) gets a Playwright
  test that creates two real tmp directories, runs the job via UI
  click, and asserts against the destination filesystem. Helper:
  `packages/app/e2e/helpers/real-sync-helper.ts`.
- **Before-quit must stop the sync engine.** Electron main's
  `before-quit` handler calls `embeddedServer.syncEngine.stop()`
  **before** `embeddedServer.close()`. Without this, cron + chokidar
  keep the Node event loop alive and e2e tests hang on `app.close()`.

## 9. Architecture Decisions

Captured individually under [`adr/`](adr/). Current ADRs:

| #   | Title                               | Status   |
| --- | ----------------------------------- | -------- |
| 001 | `autoDownload` off for updates      | accepted |
| 002 | Embedded service auth default       | accepted |
| 003 | FilePathPolicy semantics (5 layers) | accepted |
| 004 | Keytar over DPAPI direct            | accepted |

**Other load-bearing decisions not (yet) in ADR form** — candidates
for the next ADR pass:

- **Local-first CI** (see CLAUDE.md § CI — local-first hard rule).
  Decision made during v0.2.1 end-of-session work.
- **Node 22.12 minimum** driven by `require(esm)` stability needed
  for the `@syncvault/core` exports field with CJS Electron main.
- **`SyncAction.direction` field** (ENGINE-B1 fix) — the choice to add
  a per-action direction instead of duplicating the executor's copy
  loop for reverse.
- **Electron 40.8.5 pin** and the native-module rebuild workflow.

## 10. Quality Requirements

### 10.1 Quality tree

```
SyncVault
├─ Usability
│  ├─ one-click job start             → verified by 01-manual-job.spec.ts
│  ├─ safe defaults                   → Zod + FilePathPolicy
│  └─ 5 UI languages                  → 49 + 70 i18n tests
├─ Performance
│  ├─ cold start < 1.5 s (950 ms)     → 05-performance.spec.ts
│  ├─ nav < 100 ms (18-60 ms)         → 05-performance.spec.ts
│  ├─ bundle < 115 KB main gzip (98)  → scripts/check-bundle-size.mjs
│  └─ installer < 150 MB (109/128)    → electron-builder output
├─ Stability
│  ├─ no silent data loss             → 53 e2e specs, 25 real-sync
│  ├─ ENGINE-B1 regression guard      → 6 unit + 2 e2e
│  └─ graceful shutdown               → before-quit syncEngine.stop
├─ Security
│  ├─ 0 HIGH+ npm audit                → CI gate
│  ├─ 7/7 CRITICAL + 8/8 HIGH audit    → closed in v0.2.0
│  ├─ SFTP TOFU                        → sftp-adapter.spec.ts
│  └─ OS keyring for secrets           → keytar migration
└─ Maintainability
   ├─ 1922 unit tests                  → green in ci:local
   ├─ strict TS + Zod at boundaries    → no `any`
   ├─ ADRs for non-obvious decisions   → 4 in adr/
   └─ living arc42 + CLAUDE.md         → this document + hard rules
```

### 10.2 Quality scenarios

| ID   | Scenario                                                  | Response                                                           |
| ---- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| QS-1 | User runs sync-two with destination newer than source     | Dest-side change propagates back via reverse copy (ENGINE-B1)      |
| QS-2 | Job source directory outside allowlist                    | Job creation rejected by FilePathPolicy at schema layer            |
| QS-3 | SFTP host key changed since last run                      | Job fails hard, audit log `ssh-host-key-changed`, user re-approves |
| QS-4 | Cron fires while previous run still active                | Second trigger emits `job:skipped` event, no double execution      |
| QS-5 | Electron renderer tries to fetch 127.0.0.1:7432           | Blocked by CSP `connect-src`, must use `localhost`                 |
| QS-6 | User selects French locale → Save                         | Sidebar + pages relabel without reload                             |
| QS-7 | App closes while 5 MB file is mid-copy                    | before-quit stops engine, partial file remains — FIXME (gap)       |
| QS-8 | AI provider custom URL points at 169.254.169.254 metadata | Rejected by `assertSafeExternalUrl`                                |

## 11. Risks and Technical Debt

### 11.1 Known issues (as of v0.2.3, 2026-04-11)

The authoritative baseline for still-open items lives in
[`audit-v0.2.3/review-findings.md`](audit-v0.2.3/review-findings.md).
This table mirrors its "Open" section.

| ID             | Severity | Description                                                                                | Target  |
| -------------- | -------- | ------------------------------------------------------------------------------------------ | ------- |
| FILE-POLICY-L1 | LOW      | `getAlwaysDeniedPaths()` now covers Linux + Windows (v0.2.2); rename is informational only | —       |
| SEC-M1         | MEDIUM   | Electron `sandbox: true` retest pending                                                    | v0.3.0+ |
| SEC-M3         | MEDIUM   | Crypto migration PBKDF2 → Argon2id                                                         | v1.0.0  |
| SEC-L09        | LOW      | Relay peer identity via ed25519 (SEC-L12 hijack half)                                      | v1.0.0  |
| SEC-L11        | LOW      | `assertSafeExternalUrl` DNS-rebinding TOCTOU                                               | v0.3.0+ |
| TEST-T2        | MEDIUM   | Property-based fuzzing for FilePathPolicy + workflow schemas                               | v0.3.0+ |
| TEST-GAP-1     | HIGH     | No e2e for FTP / SFTP / S3 / OneDrive adapters                                             | v0.3.0+ |
| TEST-GAP-2     | HIGH     | No partial-write / interrupted-copy test                                                   | v0.3.0+ |
| TEST-GAP-5/6/7 | MEDIUM   | Reverse+encryption, concurrent runs, Unicode/long-path corners                             | v0.3.0+ |
| STABILITY-M1   | MEDIUM   | Error-code propagation to runs table (EBUSY/ENOSPC/EACCES)                                 | v0.3.0+ |
| STABILITY-M2   | MEDIUM   | Empty intermediate dirs after failed copy                                                  | v0.3.0+ |
| STABILITY-M5   | MEDIUM   | `vss-provider.ts` exported but never called                                                | v0.3.0+ |
| STABILITY-L1   | LOW      | Wallclock `Date.now()` for run timestamps                                                  | v1.0.0  |
| STABILITY-L2   | LOW      | `markAsFinished` + `logs.create` not transactional                                         | v1.0.0  |
| STABILITY-L4   | LOW      | Scanner builds full `FileTree` in RAM (unbounded)                                          | v1.0.0  |
| PERF-A1/A2     | LOW      | Bare HTTP layer, single-process IPC refactor                                               | v1.0.0  |

### 11.2 Fixed since arc42.md was last updated

The four parallel reviews dispatched at the end of the v0.2.1 session
(code, test, security, stability) surfaced many items that have since
been closed in v0.2.2 and v0.2.3. The former "§11.2 Discovered at
end-of-session audit" list has been superseded — a quick map:

| Finding                 | Closed in | Commit    |
| ----------------------- | --------- | --------- |
| FILE-POLICY-H1          | v0.2.2    | `b751408` |
| SEC-M4 (symlink bypass) | v0.2.2    | `b751408` |
| SEC-M5 (known-hosts)    | v0.2.2    | `3ee2fba` |
| ENGINE-B2               | v0.2.3    | `bca814f` |
| ENGINE-B3               | v0.2.2    | `eb520a3` |
| ENGINE-B4               | v0.2.2    | `eb520a3` |
| CI-M1                   | v0.2.2    | `1337f67` |
| STABILITY-C1/C2         | v0.2.2    | `1229a25` |
| STABILITY-H1/H4         | v0.2.3    | `2ef0b53` |
| STABILITY-H2/H3         | v0.2.3    | `bca814f` |
| STABILITY-M3/M4/M6      | v0.2.3    | `ea02409` |
| STABILITY-L3/L5         | v0.2.3    | `ea02409` |
| TEST-GAP-3/4            | v0.2.2    | `eb520a3` |

See [`audit-v0.2.1/review-findings.md`](audit-v0.2.1/review-findings.md)
for the full historical context on each finding, including
reproduction, exploit sketches, and per-item fix plans.

### 11.3 Post-mortems

#### ENGINE-B1 — silent bidirectional sync data loss (fixed in v0.2.1)

- **Symptom:** `sync-two` bidirectional merges and `newer-wins`
  conflict resolution with a newer destination file silently dropped
  dest-only files and reverse-newer changes. Sync reported success,
  destination was never updated on the source side.
- **Root cause:** `SyncExecutor` copy loop hard-coded `sourceRoot → destRoot`
  regardless of what the diff calculator produced.
- **Why unit tests missed it:** The executor was unit-tested with
  mocked adapters. The mocks happily reported "file copied" without
  checking the filesystem.
- **Fix:** Added `direction: 'forward' | 'reverse'` field to
  `SyncAction`. `SyncExecutor` now honours it: `reverse` reads from
  `destRoot` and writes to `sourceRoot`.
- **Regression guard:** 6 unit tests + 2 e2e (`07-sync-modes.spec.ts`
  E1.3, E1.5) + reverse+undoDir interaction test
  (`sync-executor.spec.ts:611-644`).
- **Lesson encoded as hard rule:** "Real-sync e2e tests are
  non-negotiable" (CLAUDE.md § Stability hard rules).

#### CI silently red for weeks (resolved in v0.2.1 by disabling workflows)

- **Symptom:** GitHub Actions `CI`, `E2E Tests`, `Security`, `Release`
  workflows had been failing on master for weeks. Dependabot's own
  smaller workflow kept reporting green, masking the state.
- **Root cause:** libsecret / Electron ABI drift on the ubuntu-latest
  runner versus the local Node 22 + Electron 40 combo.
- **Resolution:** All 4 workflows disabled via
  `gh workflow disable`. Local CI pipeline built under
  `scripts/ci/*.sh` mirroring the exact same checks. `npm run ci:local`
  is now the pre-merge / pre-release gate.
- **Lesson encoded as hard rule:** "CI — local-first HARD RULE"
  (CLAUDE.md).

## 12. Glossary

| Term                | Meaning                                                                   |
| ------------------- | ------------------------------------------------------------------------- |
| **ADR**             | Architecture Decision Record — see `adr/`                                 |
| **arc42**           | This document — architecture reference                                    |
| **Backup mode**     | One-way copy, source unchanged, dest accumulates                          |
| **BMC**             | Buy Me A Coffee (support button in Settings → About)                      |
| **Compare view**    | Dry-run diff before sync execution                                        |
| **ENGINE-B1**       | v0.2.1 silent-data-loss bug in sync-two reverse copy (post-mortem §11.3)  |
| **FILE-POLICY-L1**  | Formerly "Linux has no always-denied paths"; fixed in v0.2.2 (`b751408`)  |
| **Hard rule**       | CLAUDE.md-level invariant; breaking requires explicit user approval       |
| **Job**             | Sync configuration: source + dest + type + triggers + filters + options   |
| **Local CI**        | `scripts/ci/*.sh` running locally; authoritative pre-merge gate           |
| **Photo-sync**      | EXIF-based organiser (JPEG/PNG/HEIC/RAW → YYYY/MM/DD/)                    |
| **Real-sync test**  | Playwright e2e that creates two tmp dirs and asserts on filesystem state  |
| **Run**             | A single execution of a Job; has status, stats, logs                      |
| **SDD**             | Spec-Driven Development — tests first, code second                        |
| **sync-one**        | One-way mirror with delete propagation                                    |
| **sync-two**        | Bidirectional merge with conflict strategies                              |
| **TOFU**            | Trust On First Use (SFTP host key policy)                                 |
| **Welle A/B/C/D/E** | Audit phase 3 sub-waves (quick wins / locales / security CI / perf / e2e) |
| **VSS**             | Volume Shadow Copy Service — Windows API for locked-file snapshots        |
