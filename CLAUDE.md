# SyncVault — Claude Code Guide

## Product Intent — the three load-bearing words

Every design decision, every review, every trade-off must be measured
against these three properties in order of priority:

1. **Easy to use.** The target user is a prosumer / IT admin who already
   spends their day in a dozen tools. SyncVault is not supposed to be one
   of them. Features must be reachable in one or two clicks; defaults must
   be safe; the UI must never demand cron syntax or config-file archaeology
   from someone who just wants to back up their Documents folder.
   When a feature breaks this rule, simplify the feature — not the user.

2. **Performant.** Cold start under 1.5 s on a reasonable machine, page
   navigation under 100 ms between warm pages, sync throughput limited by
   disk not by the engine, installer under 150 MB. Performance is measured
   in CI via `scripts/check-bundle-size.mjs` and
   `packages/app/e2e/tests/05-performance.spec.ts`, with the baseline
   captured in `planung/audit-v0.1.9/welle-d-report.md`. Any regression
   that slips the gates belongs in the same PR that introduced it.

3. **Very stable.** This is a backup tool. Silent data loss is the worst
   possible outcome. Silent misbehaviour — a sync that reports success but
   didn't actually copy the file — is worse than a loud error. Every code
   path that touches the filesystem gets an integration test that checks
   the destination on disk, not just the status code. See the Welle E
   real-sync test pattern (`packages/app/e2e/tests/06-real-sync.spec.ts`
   through `12-form-ui-interaction.spec.ts`) for examples. The
   **ENGINE-B1 post-mortem** below is the cautionary tale for what happens
   when an engine path is unit-tested but never real-sync tested.

Every PR description, review comment, and commit message should be
answerable against these three words. If a change doesn't improve at
least one and doesn't hurt the others, question whether it belongs.

## Project Overview

SyncVault is a Windows desktop application for file backup & synchronization.
Architecture: Windows Service (Node.js) + Electron/React GUI, communicating via REST/WebSocket on localhost:7432.
i18n: German (default), English, Italian, French, Spanish (769 keys per locale).

## Monorepo Structure

```
packages/
  core/      — Sync engine, database, models, adapters (FTP/SFTP/S3/OneDrive),
               encryption, VSS, photo-sync, backup verification,
               structured-logger (shared interface)
  service/   — Fastify REST/WS API, CLI, email service, mobile routes,
               shell extension, Windows Service wrapper, shared Pino
               redact config (`logger-config.ts`)
  app/       — Electron main process + React UI
               (i18n: de, en, it, fr, es)
```

## Commands

```bash
npm install --legacy-peer-deps   # Install all deps (flag required — see below)
npm run dev              # Start dev mode for all packages
npm run build            # Build all packages
npm test                 # Run all tests (vitest) — 1922 tests
npm run test:core        # Run core package tests only
npm run test:service     # Run service package tests only
npm run test:app         # Run app package tests only
npm run coverage         # Run tests with coverage report
npm run lint             # ESLint check
npm run lint:fix         # ESLint auto-fix
npm run typecheck        # TypeScript type check (tsc -b)
npm run format           # Prettier format all files
npm run format:check     # Prettier check formatting
npm run check:bundle-size  # Gzip budget check against scripts/check-bundle-size.mjs

# Local CI (mirrors the disabled GitHub workflows — see scripts/ci/README.md)
npm run ci:local           # Full suite: ci + security + e2e (~5 min)
npm run ci:local:fast      # Skip build + e2e, inner loop (~1 min)
npm run ci:local:ci        # typecheck + lint + vitest + build + bundle-size
npm run ci:local:security  # npm audit + (optional) semgrep + eslint-security
npm run ci:local:e2e       # Playwright e2e (53 Electron tests)

# Playwright e2e (from packages/app)
cd packages/app
npm run e2e              # Run all 53 Electron e2e tests
npm run e2e:ui           # Playwright UI mode (interactive)
npm run e2e:debug        # Step-through debug mode
```

**Node 24.14.0 or newer is required** (`engines.node` is `>=24.14.0`)
for `require(esm)` stability and newer V8, **NOT because it matches
Electron's ABI**. Host Node 24.14.x reports
`process.versions.modules` = `137`; Electron 40.8.5's bundled Node
reports `143`. They are different Node forks with different
module-version numbers despite sharing an upstream version string.
An earlier CLAUDE.md note (commit `33313fe`, v0.3.0) claimed the
bump "fundamentally fixes ABI drift" — that was wrong, verified
live in v0.4.0 via
`node -e "console.log(process.versions.modules)"` returning `137`
on the same Windows host where Electron successfully loaded its
native modules at ABI 143. **The actual defense against drift is
CI-M2** — the `copy-workspace-deps.mjs` invocation in
`scripts/ci/e2e.sh` that rebuilds
`packages/app/node_modules/{better-sqlite3,keytar,cpu-features}`
against Electron headers via node-gyp. Don't remove.

**Native module ABI mismatch (Electron 40.8.5 ships Node 24.14.0 / ABI 143).**
If your host Node drifts off ABI 143 (Node 22.x = ABI 127, Node 25.x =
ABI 141), `npm install` compiles `better-sqlite3` / `keytar` / `ssh2`
against the HOST ABI and Electron refuses to load them with:

```
The module '…/better-sqlite3.node' was compiled against a different
Node.js version using NODE_MODULE_VERSION 141. This version of Node.js
requires NODE_MODULE_VERSION 143.
```

Fix: rebuild for Electron's ABI:

```bash
npm run rebuild:electron          # wrapper that runs @electron/rebuild
# or equivalent:
npx @electron/rebuild -f --version 40.8.5
```

Reverse direction (e.g. you rebuilt for Electron and now vitest fails):

```bash
npm rebuild better-sqlite3 keytar
```

`npm run ci:local:ci` has an `npm rebuild` pre-step so the vitest leg
self-heals. `npm run ci:local:e2e` has an `@electron/rebuild` pre-step
so the Playwright leg self-heals. But the TRAILING state of whichever
script ran last determines what your dev session sees. If your manual
`npm run dev` fails with the ABI error above, the last local command
was likely a vitest run — just re-run `npm run rebuild:electron`.

**`scripts/ci/e2e.sh` runs `@electron/rebuild` AND `copy-workspace-deps.mjs`
(CI-M2 guard — v0.3.0).** `@electron/rebuild` walks the declared dependency
graph from the project root and rebuilds `root/node_modules/*`, but it does
NOT see the physical copies under `packages/app/node_modules/{better-sqlite3,
keytar,cpu-features}` that `predist` creates. Electron loads the physical
copies at runtime (their location is closer in Node's module resolution than
root), so both rebuild calls are required. Do NOT "simplify" `e2e.sh` by
deleting the `copy-workspace-deps.mjs` invocation — you will re-introduce the
silent "NODE_MODULE_VERSION X vs 143" dialog on every fresh e2e run on a host
whose Node ABI does not already match Electron's.

**After any `npm install` — always follow up with `npm run rebuild:electron`**
if you plan to run Electron next. Fresh `npm install` compiles native
modules for the host Node ABI; Electron needs its own Node ABI. Skipping
this step is how the "Der eingebettete Service konnte nicht gestartet
werden" dialog gets re-introduced.

**After `npm run dist` — clean up before `npm run dev`.** The `predist`
hook (`packages/app/scripts/copy-workspace-deps.mjs`) copies
`@syncvault/{core,service}` AND their native deps (`better-sqlite3`,
`keytar`, `cpu-features`) into `packages/app/node_modules/` as PHYSICAL
copies for electron-builder to pack. These stay on disk after the build
and break subsequent `npm run dev` / e2e runs with a different error:

```
Could not locate the bindings file. Tried:
  → packages/app/node_modules/better-sqlite3/build/better_sqlite3.node
  → packages/app/node_modules/better-sqlite3/build/Debug/better_sqlite3.node
  …
```

The `bindings` resolver finds the app-local `better-sqlite3/` (which
has no compiled `.node` file because the predist excluded it) and stops
walking before reaching the root `node_modules/`. Fix:

```bash
rm -rf packages/app/node_modules/@syncvault \
       packages/app/node_modules/better-sqlite3 \
       packages/app/node_modules/keytar \
       packages/app/node_modules/cpu-features
npm run rebuild:electron
```

**`--legacy-peer-deps` is required** for `npm install` because Storybook 8.6.14/8.6.18
have a devDep peer conflict. Production code is unaffected. See
`planung/audit-v0.1.9/INSTALL-NOTES.md`.

## Release build

```bash
taskkill //F //IM SyncVault.exe          # kill the tray app (holds port 7432)
taskkill //F //IM electron.exe           # kill zombie test workers (hold .node file locks)
node packages/app/scripts/prep-wincodesign.mjs
npm run build --workspaces --if-present
cd packages/app && CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist
```

Output (on Windows): `packages/app/dist/installer/SyncVault Setup 0.3.0.exe`
(~109 MB) + `SyncVault-Portable-0.3.0.exe`. On Linux: `SyncVault-0.3.0.AppImage`
(~128 MB) + `SyncVault_0.3.0_amd64.deb` (~100 MB). Full runbook at
`planung/audit-v0.1.9/CODE-SIGNING.md`.

**Hard rule — Windows release builds run on a Windows host, never cross-built
from Linux.** `electron-builder` will happily cross-build a Windows NSIS wrapper
from a Linux host, but it does NOT rebuild native modules for the target OS —
the installer ships Linux ELF `.node` files inside `app.asar.unpacked/`, and
Windows rejects them at load time with "is not a valid Win32 application"
(distinct from the ABI mismatch dialog). Verify every release with:

```bash
find packages/app/dist/installer/win-unpacked/resources/app.asar.unpacked \
     -name '*.node' -exec file {} \;
```

Every line must say `PE32+`, not `ELF`. Also expect
`@reflink/reflink-win32-x64-msvc`, never `reflink-linux-*`. See the v0.2.3 →
rebuilt-v0.2.3 incident (2026-04-11).

**Both `taskkill`s are unconditional.** The installed tray app holds port 7432
and makes the predist hooks or subsequent e2e runs fail in confusing ways.
Zombie `electron.exe` processes from earlier killed test workers keep file
handles on loaded `.node` files and cause `npm rebuild` / `node-gyp rebuild` to
fail with `EPERM: operation not permitted, unlink`.

**`gh release upload` from a staging directory needs `--repo phash/SyncVault`**
— gh infers repo from the git config of cwd, and `/tmp/staging` isn't a git
repo. Also: **GitHub normalizes spaces in asset filenames to dots**
(`SyncVault Setup 0.3.0.exe` → `SyncVault.Setup.0.3.0.exe`). When using
`--clobber` to replace an existing asset, upload under the dotted name so the
slot matches; otherwise you end up with BOTH a dotted and a space-named asset.

## CI — local-first (HARD RULE)

The GitHub Actions workflows under `.github/workflows/` are
**intentionally disabled** (`gh workflow list --all` shows
`disabled_manually`). They had been silently red on master for
weeks due to an ABI / libsecret drift that we chose to sidestep by
moving the gate local. The decision stands until explicitly
reversed.

**Do not under any circumstances:**

- re-enable any workflow via `gh workflow enable` without explicit
  user approval
- push to `master` or a PR branch as a way to "trigger CI" — there
  is no CI to trigger, and a push is a shared-state change that
  still costs blast radius (deploys, notifications, artifacts)
- suggest "let's see what CI says" as a validation strategy
- commit or push workflow YAML changes meant to un-disable a job
- restart a canceled remote run, or rerun a failed one
- treat dependabot's own passing checkmark as evidence of repo
  health — dependabot only runs its own mini-suite and was the
  exact reason we missed the master-red state for weeks

**Instead, always:**

- run `npm run ci:local` before every commit that touches code,
  tests, or build config
- run `npm run ci:local:fast` as the inner loop (skips build + e2e,
  ~1 min)
- re-run the relevant leg (`ci:local:ci`, `ci:local:security`,
  `ci:local:e2e`) when fixing a specific failure — full suite
  only once at the end
- before any release build / tag / installer step, run the full
  `npm run ci:local` and require every job green

The authoritative pre-merge / pre-release gate is `npm run ci:local`.
See `scripts/ci/README.md` for the full reference, env overrides,
and optional tooling; `scripts/ci/*.sh` contains the implementations.
The bundled `all.sh` prints a per-job and final summary; exit code
is 0 iff every non-optional step passed.

**Background Bash tasks — do not pipe through `tail`.** When running
`npm run ci:local` (or any long command) in the background, write to
a plain log file and poll it, or use the `Monitor` tool. Running
`npm run ci:local 2>&1 | tail -15 > out.log &` looks reasonable but
`tail` buffers until EOF, so `out.log` stays 0 bytes for the entire
run and you can't see progress — and worse, you miss early errors
while confidently telling the user "CI is running green". Only add
`tail` when you genuinely only care about the final N lines AND do
not need progress visibility.

**If you genuinely need remote CI again** (e.g. to accept PRs from
external contributors who can't run the local suite), raise it with
the user first. The re-enable commands are documented in
`scripts/ci/README.md` at the bottom.

## Spec Documents

- `planung/konzept.md` — Product concept, architecture, data model, UI design
- `planung/roadmap.md` — 9 phases (0–8) with detailed tasks
- `planung/code-quality.md` — SDD, test coverage, clean code, ARIA/A11y guidelines
- `planung/audit-v0.1.9/README.md` — security + perf audit summary (2026-04-10)
- `planung/audit-v0.1.9/phase-1-2-plan.md` — 21 task implementation plan
- `planung/audit-v0.1.9/phase-3-backlog.md` — deferred items for v0.2.1+
- `planung/audit-v0.1.9/E2E-SETUP.md` — Playwright runbook
- `planung/audit-v0.1.9/CODE-SIGNING.md` — signing / release runbook
- `planung/audit-v0.1.9/INSTALL-NOTES.md` — `--legacy-peer-deps` rationale

## Development Conventions

### Spec Driven Development (SDD)

**Always write tests first, then implement.** No production code without a preceding spec.

1. Understand the requirement
2. Write the spec (happy path, edge cases, error cases)
3. Run tests — they must fail (red)
4. Implement minimal logic
5. Run tests — they must pass (green)
6. Refactor without breaking tests
7. Check coverage

### TypeScript

- `strict: true`, `noUncheckedIndexedAccess: true`
- No `any` — use `unknown` and Zod for validation
- No `as` type assertions without justification
- Barrel exports per package via `index.ts`

### Error Handling

- Custom error classes extending `SyncVaultError`
- Always log AND persist errors (to `runs` table)
- Never swallow errors silently
- Per-file errors should not abort the entire job

### Database Access

- SQLite via `better-sqlite3`
- Repository pattern: `JobRepository`, `RunRepository`, `LogRepository`, `UndoRepository`, `SettingsRepository`
- Transactions for atomic operations
- Tests use `:memory:` SQLite

### Logging

- Winston for production logging to `%APPDATA%\SyncVault\logs\`
- Structured logs with context (jobId, runId, filePath)
- Log levels: debug, info, warn, error
- Pino in the Fastify dev service (`packages/service/src/start.ts`) with
  redact config that scrubs `authorization`, `password`, `apiKey`, `*Key`,
  `privateKey`, query `token`, etc. Do NOT log request bodies at `info` or
  above without adding new redact paths first.

### Stability hard rules (ENGINE-B1 lesson)

- **`SyncAction.direction` is load-bearing.** Every `SyncAction` with
  `type: 'copy'` carries a `direction: 'forward' | 'reverse'` field
  (default `'forward'`). The `SyncExecutor` honours it to pick the
  read root vs the write root — `reverse` actions read from
  `destRoot/<rel>` and write to `sourceRoot/<rel>`. If you ever touch
  the executor's copy loop, do not re-introduce the
  `sourceRoot → destRoot` hard-code that pre-v0.2.1 had. See the
  new unit tests under
  `packages/core/src/sync-engine/sync-executor.spec.ts` in the
  `reverse-direction actions (ENGINE-B1)` describe block, plus
  `07-sync-modes.spec.ts` E1.3 / E1.5 for the real-sync regressions.
- **`SyncExecutor.execute()` must honour `signal?.aborted` in both
  the copy AND delete loops.** v0.2.3 added `AbortSignal` support
  (STABILITY-H1 fix). The service's `cancelJob`, `stop`, the
  `runShutdownJobsWithDeadline` path, and Electron's `before-quit`
  handler all depend on the executor exiting at file boundaries
  instead of running the plan to completion. Removing the
  `if (signal?.aborted)` checks re-introduces the
  "10-minute-cancel-on-a-10k-file-plan" bug. Regression guards:
  `sync-executor.spec.ts` `AbortSignal (STABILITY-H1)` describe block.
- **Real-sync e2e tests are non-negotiable.** Unit-tested primitives
  are not enough for sync code paths. Every new sync-engine branch
  (new mode, new filter, new conflict strategy, new adapter) gets a
  Playwright test that creates two real tmp dirs, runs the job via
  UI click, and asserts against the destination filesystem. The
  helper in `packages/app/e2e/helpers/real-sync-helper.ts` factors
  out the tmp-dir + launch + create-job + click-Start dance so the
  cost is ~10 lines per new test.
- **Before-quit must stop the sync engine.** The Electron main
  `before-quit` handler calls `embeddedServer.syncEngine.stop()`
  _before_ `embeddedServer.close()`. Without this, the cron
  scheduler + chokidar watchers keep the Node event loop alive and
  every real-service e2e test hangs on `app.close()`. Don't remove.
- **`packages/service/src/test-helpers.ts` `applyTestAllowlist` must push
  `path.parse(process.cwd()).root`** so synthetic paths like `/tmp/src` (which
  `path.resolve` maps to `<cwd-drive>:\tmp\src` on Windows) pass the
  FilePathPolicy allowlist regardless of which drive the repo sits on. Before
  v0.3.0 the helper used a literal `C:\\`, which silently broke four
  dedup/cancel/resume tests in `sync-engine-service.spec.ts` on any Windows
  host with the repo outside C:. The failure mode is insidious: `executeSync`
  catches the `PathNotAllowedError`, synchronously deletes the entry from
  `runningJobs`, and returns — breaking tests that depend on the map still
  having the entry after `runJob` returns. Don't revert to hard-coded drives.

### Security — hard rules from the v0.1.9 audit

- **Auth is mandatory** on the embedded service. `createServer()` without
  `enableAuth: false` is the default. Don't pass `false` in production.
- **Paths must go through `FilePathPolicy`**. `packages/core/src/models/file-path-policy.ts`
  exports `resolveSafePath(p, { allowedRoots })`. Enforced at:
  - Zod schema refine on `LocalLocationSchema.path` (structural only)
  - `LocalFsAdapter` defense-in-depth
  - `SyncEngineService.executeSync()` and `executeSyncResume()` at runtime
  - Workflow executor `source`/`copy`/`move`/`delete`/`pack`/`destination` steps
  - `WorkflowStepSchema` path fields (via `workflow-schemas.ts`)
- **SftpAdapter requires** a `KnownHostsRepository` — constructor throws
  without one. Host key fingerprints are OpenSSH format `SHA256:<base64-nopad>`,
  not lowercase hex. Host key transitions are audit-logged via
  `StructuredLogger` interface (info/warn/error).
- **AI API keys live in the OS keyring** via `keytar`, NOT in the settings DB.
  Storage: `service='SyncVault'`, account=`'ai-key-' + provider`. One-shot
  migration runs on server start (skipped for `:memory:` DBs in tests).
- **External URLs in AI custom provider** must go through
  `assertSafeExternalUrl()` from `packages/service/src/routes/url-safety.ts`.
  Rejects non-https, private IP ranges, and cloud metadata endpoints.
  `fetch()` must use `redirect: 'error'`.
- **`shell.openExternal`** is allowlist-restricted to `https:`, `http:`,
  `mailto:`. Opening local files uses the dedicated `app:openDocs` IPC
  channel which routes through `shell.openPath` instead.
- **`file:// `is not in the CORS allowlist**. The Electron renderer makes
  its API calls against `http://localhost:7432` which IS allowed. **Must
  use `localhost` not `127.0.0.1`** — the renderer CSP `connect-src` only
  lists `http://localhost:7432` and `ws://localhost:7432`; a fetch to
  `http://127.0.0.1:7432` gets blocked with `TypeError: Failed to fetch`.
  e2e tests that POST from `page.evaluate` must use `localhost`.
- **CSP prohibits inline styles at the element level — in PRODUCTION.**
  The prod header CSP in `packages/app/src/main/electron-main.ts` is
  `style-src 'self'; style-src-attr 'unsafe-inline'`. React runtime
  `style={{…}}` attribute styling works via the narrower
  `style-src-attr`. **Dev mode needs `'unsafe-inline'` on `style-src`**
  because Vite's HMR client dynamically creates `<style>` elements via
  `document.createElement('style') + style.textContent = ...` to patch
  CSS during hot reload — element-level inline styles are governed by
  `style-src`, so without the dev allowance HMR silently fails. The
  dev header, the meta CSP in `packages/app/index.html`, and the prod
  header are intentionally different: prod is the intersection of
  (loose meta) AND (strict header) = strict. Do NOT remove
  `'unsafe-inline'` from the dev header or the meta tag without a
  verified HMR replacement such as CSP nonces.
- **Workflow step configs** are validated via a discriminated Zod union
  in `packages/core/src/models/workflow-schemas.ts`. `nameRegex` max 100
  chars + `safe-regex2` runtime check (ReDoS prevention).
- **Rate limiting** is global at 100/min via `@fastify/rate-limit`. Sensitive
  routes override with stricter limits (AI chat 10/min, test-ftp 5/min,
  job run 20/min). Pagination handlers clamp `limit` to `MAX_PAGE_LIMIT = 200`.
- **`autoDownload` is intentionally `false`** even with code signing — the
  renderer gates downloads behind a user button as defense-in-depth.

### Accessibility (A11y)

- All React components must have correct ARIA attributes
- Focus ring must never be removed (use `focus-visible`)
- Status communicated via icon + text, never color alone
- All pages fully keyboard-navigable
- Use CSS custom properties from `code-quality.md` section 4.1

### Commit Messages

Conventional Commits enforced via commitlint:

```
feat(scope):     new feature
fix(scope):      bug fix
test(scope):     new/changed tests
refactor(scope): code restructure without behavior change
a11y(scope):     accessibility improvement
style:           formatting only
docs:            documentation
ci:              CI/CD pipeline
chore:           dependencies, config
```

## Tech Stack

| Area         | Technology                                          |
| ------------ | --------------------------------------------------- |
| Runtime      | Node.js 24 LTS (>=24.14.0 matches Electron ABI 143) |
| Language     | TypeScript 5.x (strict)                             |
| Desktop      | Electron 40.8.5                                     |
| UI           | React 19 + CSS custom properties                    |
| HTTP Server  | Fastify 5 + @fastify/rate-limit                     |
| WebSocket    | ws                                                  |
| Database     | SQLite (better-sqlite3)                             |
| Validation   | Zod 4 (discriminated unions on triggers,            |
|              | workflow steps, path policy)                        |
| Tests (unit) | Vitest 4 + @testing-library/react                   |
| Tests (e2e)  | Playwright (Electron driver)                        |
| A11y Tests   | jest-axe (WCAG 2.1 AA)                              |
| Linting      | ESLint 9 + Prettier                                 |
| Service      | node-windows                                        |
| Scheduler    | node-cron                                           |
| File Watcher | chokidar                                            |
| FTP          | basic-ftp                                           |
| SFTP         | ssh2 (+ TOFU host key verification)                 |
| S3           | @aws-sdk/client-s3 (lazy-loaded)                    |
| Encryption   | Node.js crypto (AES-256-GCM)                        |
| AI key store | keytar (OS keyring, DPAPI on Windows)               |
| Regex safety | safe-regex2 (ReDoS prevention)                      |
| Email        | nodemailer                                          |
| CLI          | commander + chalk + cli-table3                      |
| i18n         | react-i18next                                       |
| Renderer bdl | Vite 7 + manualChunks + React.lazy                  |
| Installer    | electron-builder 26 (NSIS + portable)               |
| Auto-Update  | electron-updater                                    |

## Current version

**v0.2.0** tagged on `master` (tag `v0.2.0`, commit `ae3103c`).
Phase 3 second-wave work (PR #73) squash-merged in `acf6cee`.
Local CI pipeline landed in `955c770` / `50c585f`.

**Totals on current master:**

- **1922 vitest tests** across 121 spec files — all green locally
- **53 Playwright e2e tests** across 13 spec files — all green locally
- Path-policy tests are platform-aware via `itWin` helper + `ABS()` —
  the same spec runs green on both Windows and Linux hosts.

All original product phases 0-8 are complete. The audit work since
v0.1.9 is split across four waves, summarised in
`planung/audit-v0.1.9/README.md`. The highlights:

- **Phase 1 + 2** (tagged v0.2.0) — 21 critical + hardening tasks
  covering auth, path policy, workflow schemas, SFTP TOFU, keytar,
  rate limiting, code splitting, code signing setup.
  See `planung/audit-v0.1.9/phase-1-2-plan.md`.
- **Phase 3 first wave** (tagged v0.2.0) — SEC-C3, CODE-C5, TEST-T1.
  See the "Closed in v0.2.0" appendix in
  `planung/audit-v0.1.9/phase-3-backlog.md`.
- **Phase 3 second wave** (merged in `acf6cee`) — shared Pino
  redact (CODE-C1), Winston-routed logs (CODE-C2), Zod `.strict()`
  on workflow configs (CODE-C4), legacy key decrypt deprecation
  (SEC-H3), 4 ADRs under `planung/adr/` (DOC-D1), CSP without
  `'unsafe-inline'` for style-src (SEC-M2), security CI with npm
  audit + Semgrep + eslint-security (TEST-T3), IT/FR/ES locales
  (769 keys each with parity tests), Welle D performance baseline
  (bundle-size guard, cold-start / navigation benchmarks), Welle E
  real-sync e2e (25 new Playwright tests), and the **ENGINE-B1**
  discovery + fix (sync-two bidirectional merge via
  `SyncAction.direction`).
- **Local CI wave** (`955c770`, `50c585f`) — GitHub Actions
  `disabled_manually`, `scripts/ci/*.sh` mirrors every remote
  check. See the "CI — local-first" hard rule above.

**Phase 3 backlog remaining** (v0.3.0+ — see `phase-3-backlog.md`)

- SEC-M1: Electron `sandbox: true` retest (MEDIUM)
- SEC-M3: PBKDF2 → Argon2id (MEDIUM, crypto migration)
- SEC-L09: Relay peer identity via ed25519 (LOW, mitigated)
- TEST-T2: `@fast-check` fuzzing for FilePathPolicy + workflow
- PERF-A1/A2: bare HTTP layer, single-process IPC

## Audit results — historical summary

Full detail in the audit directory:

- `planung/audit-v0.1.9/README.md` — overall summary
- `planung/audit-v0.1.9/welle-d-report.md` — performance + i18n metrics
- `planung/audit-v0.1.9/pr-73-deep-review.md` — PR #73 five-layer review

Headline numbers:

- **v0.1.9 → v0.2.0:** 7/7 CRITICAL + 8/8 HIGH security findings closed,
  `npm audit --audit-level=high` → 0 findings, installer 372 → 109 MB
  (-70%), main renderer bundle 814 → 285 KB (-65%), +286 unit tests,
  Playwright wired up, cold start ~1-2 s faster.
- **v0.2.0 → `acf6cee` (PR #73):** 5 locales with 769 keys each,
  +147 unit + 29 e2e tests, cold start 1143 ms median on Linux,
  navigation 18-60 ms per page, bundle gzip 282 KB / 8 chunks all
  under budget, ENGINE-B1 discovered + fixed.

### Completed highlights

- All storage adapters: Local, FTP, SFTP, S3, OneDrive
- AES-256-GCM encryption at rest
- Backup verification with SHA-256 hash check
- VSS shadow copy provider (open-file backup)
- Photo-sync: EXIF reader + organizer (core + REST API + UI page)
- Email notifications (SMTP, test-email endpoint)
- Mobile companion API routes + companion web app (`GET /companion`)
- Shell extension / Windows Explorer context menu
- CLI: 8 commands — `list`, `run`, `status`, `logs`, `service`, `export`, `import`, `completion`
- CLI shell-completion for bash, zsh, PowerShell
- Accessibility: axe-core in CI, WCAG 2.1 AA verified, Windows High Contrast CSS
- Page transitions (CSS, respects `prefers-reduced-motion`)
- Responsive layout: sidebar auto-collapse <1100 px, min-width 900 px
- Full i18n: German, English, Italian, French, Spanish
  (769 keys per locale, enforced by 49 parity + 70 jsdom smoke tests)
- **Phase 7**: electron-builder.yml (NSIS + Portable), icon generation script (pure Node.js),
  GitHub release pipeline (windows-latest runner, SHA256 checksums, artifact upload)
- **Phase 8**: Multi-computer peer sync REST API (`/api/peers/*`), job config export/import,
  mobile companion web app served at `/companion`
- **Post-phase fixes (#24–28)**:
  - AI job creator bot (Anthropic API chat → auto-creates jobs, premium feature)
  - `sv-btn--ghost` CSS class added (browse buttons now visible)
  - SyncVault logo in titlebar + pipeline FAB button redesign ("Ordner"/"Aktion hinzufügen")
  - FotoSync: destination folder picker + `destDir` propagated through full stack
  - Pipeline FAB layout fixed (no canvas overlap), file picker `sandbox: false` fix
- **Pipeline Editor Upgrade (#50–#53)**: Inline node config, grid snap, auto-layout (dagre),
  undo/redo, trigger filtering, edge conditions, smart suggestions
- **Run-Log Modal (#54)**: Per-run log viewer with log icon buttons on Dashboard + LogsPage
- **Silent Job Skip (#55)**: Duplicate-run emits `job:skipped` event instead of throwing
- **Audit v0.1.9 → v0.2.0**: 7 CRITICAL + 8 HIGH security findings closed,
  -70% installer, -65% main bundle, +286 tests, Playwright wired up.
  Full detail in `planung/audit-v0.1.9/`.

### Open items

- Issue #56: AI ChatBot comprehensive testing
- **Orphaned `status=running` rows after abrupt service shutdown.**
  If the service process is killed mid-run (taskkill, crash, OOM,
  SIGKILL, also Electron `before-quit` timeout), the current Run
  row in SQLite stays at `status='running'` forever — the service
  does not sweep stale runs on startup. Result: a ghost "running"
  entry lingers in the activity feed and in every
  `GET /api/runs` response until manually `UPDATE`d in SQLite.
  Fix is a small startup sweep in
  `SyncEngineService.start()` / server bootstrap:
  `UPDATE runs SET status='cancelled', errorMessage='Service restarted mid-run' WHERE status='running'`.
  Discovered during the v0.4.0 live-progress debug session (killed
  SyncVault.exe mid-run to redeploy, ended up with a ghost row in
  the job's run history).
- **FILE-POLICY-H1** (HIGH, shipped in v0.2.1) — Linux path policy
  is effectively NOT enforced on a fresh install. Three compounding
  bugs: (a) `getAlwaysDeniedPaths()` is Windows-only, (b)
  `getDefaultAllowedRoots()` reads only `USERPROFILE` so returns
  `[]` on Linux, (c) `executeSync()` falls back to `undefined` (skip
  allowlist) when settings are unset, not to the defaults. A Linux
  user can create a job with `source=/etc` on day one and it runs.
  Full writeup in
  [`planung/audit-v0.2.1/review-findings.md`](planung/audit-v0.2.1/review-findings.md).
  **Fix before promoting the Linux build beyond beta.** Supersedes
  and subsumes the older FILE-POLICY-L1 one-line mention.
- **SEC-M4** — Symlink/junction bypass of `FilePathPolicy`.
  `resolveSafePath()` is purely lexical; symlinks and NTFS junctions
  inside allowed roots can point outside them. Combined with
  ENGINE-B1 reverse-copy the write path makes this worse. Fix by
  calling `fs.realpathSync()` before the allowlist check. See
  review-findings.md.
- **SEC-M5** — `POST /api/known-hosts` overwrites fingerprints
  without audit log. CODE-C5 audit-logged the connect path, not the
  API write path. Attacker with auth token can silently replace an
  approved SFTP fingerprint. See review-findings.md.
- ~~**ENGINE-B2**~~ — fixed in v0.2.3 (commit `bca814f`, STABILITY-H3).
  `SyncExecutor` now receives `undoDir` from `SyncEngineService` via
  `ServerOptions`, `backupIfExists` emits `undo-backup-created`, and
  the service listens + persists `undo_items` rows via
  `UndoRepository.create()` with 30-day retention. Undo page UI is
  functional.
- **ENGINE-B3** — `SyncExecutor.deleteAction()` ignores
  `action.direction` (latent — no current mode emits reverse deletes,
  but convention-only protection). See review-findings.md.
- **ENGINE-B4** — `DiffCalculator.makeSkipAction()` returns
  `type: 'copy'` (semantic mislabel, no current exploit but a
  refactor landmine). See review-findings.md.
- ~~**CI-M1**~~ — fixed in v0.2.2 (commit `1337f67`). GitHub workflow
  YAMLs moved to `.github/workflows-disabled/` so there is no path
  for an accidental re-enable via soft-disable flip.
- **TEST-GAP-1..7** — Seven test-suite gaps identified in the v0.2.1
  closing review. TEST-GAP-3 and TEST-GAP-4 are fixed in v0.2.2
  (workflow `.strict()` negative tests + `createServer` auth-default
  assertion). TEST-GAP-1, 2, 5, 6, 7 remain open for v0.2.4+.
- ~~**STABILITY-H1..H4**~~ — all fixed in v0.2.3. Commits `2ef0b53`
  (H1 AbortSignal + H4 buffer flush) and `bca814f` (H2 awaited
  before-quit + H3 undoDir wiring). Kept in this doc as a pointer
  to the regression guards: `sync-executor.spec.ts`
  `AbortSignal (STABILITY-H1)` describe block +
  `undo-backup-created event fires` tests, plus the hard rule about
  `signal?.aborted` checks in the executor's copy + delete loops.
- **STABILITY-M1/M2/M5 + L1/L2/L4 + TEST-GAP-1/2/5/6/7** — medium +
  low stability concerns remaining after v0.2.3:
  error-code propagation (M1), empty intermediate dirs (M2),
  VSS exported but never called (M5), wallclock timestamps (L1),
  transactional markAsFinished+logs (L2), scanner unbounded RAM (L4).
  Fixed in v0.2.3: M3 mtime tolerance, M4 doc, M6 chokidar atomic,
  L3 LocalFsAdapter warn, L5 awaited AI migration. Full list in
  [`planung/audit-v0.2.1/review-findings.md`](planung/audit-v0.2.1/review-findings.md).
- Phase 3 backlog items for v0.3.0+ (see `phase-3-backlog.md`) —
  SEC-M1 sandbox retest, SEC-M3 Argon2id, SEC-L09 ed25519 peer
  identity, TEST-T2 fuzzing, PERF-A1/A2 HTTP / IPC refactor
- Mobile companion: native app (would require React Native / Flutter — out of scope)
- Multi-computer sync: cloud relay server (local peer discovery + relay WS implemented)

## Patterns worth copying (from PR #73)

The following patterns emerged during Welle A–E and proved useful
enough to become conventions. Copy them when you land in a similar
spot — do NOT reinvent.

### Real-sync integration test pattern

Any new sync-engine path (mode, filter, conflict strategy, adapter)
gets a Playwright test that exercises the whole vertical slice:

```ts
import {
  makeRealSyncDirs,
  cleanupRealSync,
  launchRealApp,
  createJobViaApi,
  clickStartInUi,
  waitForDest,
  writeFileRel,
  collectRelativePaths,
  readRel,
} from '../helpers/real-sync-helper.js';

test('my new behaviour', async () => {
  const dirs = makeRealSyncDirs('sv-my-test');
  try {
    writeFileRel(dirs.sourceDir, 'a.txt', 'content');
    const { app, page } = await launchRealApp(dirs.userDataDir);
    try {
      const jobId = await createJobViaApi(page, dirs.sourceDir, dirs.destDir, {
        name: 'my test',
        type: 'backup',
      });
      await clickStartInUi(page, jobId);
      await waitForDest(dirs.destDir, (p) => p.includes('a.txt'));
      expect(readRel(dirs.destDir, 'a.txt')).toBe('content');
    } finally {
      await app.close();
    }
  } finally {
    await cleanupRealSync(dirs);
  }
});
```

~15 lines per new test. Do not bypass the UI (`clickStartInUi`) —
the whole point is that the button click is wired end-to-end.

**Real-sync tests must seed the path allowlist.** Since FILE-POLICY-H1 the
default allowlist is `[Documents, Pictures, Music, Videos, Desktop, Downloads]`
under `os.homedir()` — `os.tmpdir()` is NOT in that set, so a sync job with a
tmp source path is rejected at `resolveSafePath()` and the destination stays
empty. The symptom is a puzzling "expected 5 files, got 0" with no visible
error (the actual `PathNotAllowedError` is only retrievable via
`GET /api/runs?jobId=...`). `createJobViaApi` calls `setAllowedRootsViaApi`
(GET → merge → PUT, so multi-job tests accumulate) before POSTing the job.
Inline tests that don't use `createJobViaApi` — e.g. `06-real-sync.spec.ts` —
must do the same `PUT /api/settings/allowed-roots` themselves. See the v0.3.0
real-sync infra fix.

### Locale smoke pattern (jsdom, no Electron)

For i18n-heavy changes that don't need a running service, render the
affected page under every locale via React Testing Library and assert
that (a) it mounts without crashing and (b) no i18n key strings leak
into the DOM. See `packages/app/src/renderer/i18n/i18n-smoke.spec.tsx`
— 70 assertions in ~150 ms per full run.

### Performance benchmarks write a JSON report

`packages/app/e2e/tests/05-performance.spec.ts` writes its numbers to
`packages/app/e2e/performance-report.json` which the e2e CI job
uploads as an artifact. Use the same shape (`{coldStart, navigation,
memory}`) for any new perf spec — the Welle D summary report consumes
it by key.

### Bundle-size guard

`scripts/check-bundle-size.mjs` is the template for absolute (not
percentage) budgets. When adding a new chunk via Vite `manualChunks`,
add a budget row at the same time. Budgets grow only with a commit
message justifying the bump.

### Shared `StructuredLogger` interface

Any core module that needs to log takes an optional
`logger?: StructuredLogger` parameter and defaults to
`createConsoleLogger('<module-name>')`. Callers in `packages/service`
pass `getFileLogger()` (a real Winston instance, which satisfies the
interface structurally). See CODE-C2 in `phase-3-backlog.md` and
`packages/core/src/logging/structured-logger.ts`.

### Talking to the running service from an external Node script

When you need to POST a job, seed settings, or trigger a run from
outside Electron (one-off migration, debug script, integration
against the installed app), this is the known-good recipe — used
for example by `scripts/job-setup-entwickelte-bilder.mjs`:

1. **Read the auth token from SQLite.** Key `auth_token` in the
   `settings` table, auto-generated on first start via
   `crypto.randomBytes(32).toString('hex')`. Location:
   `%APPDATA%\@syncvault\app\syncvault.db` on Windows. The DB is
   in WAL mode so a read-only `better-sqlite3` open works while
   the app holds the write handle.
2. **Run the script from the REPO ROOT, not `packages/app`.**
   Node's `require.resolve('better-sqlite3')` walks up from
   `process.cwd()`, not from the script's file. From
   `packages/app` it finds the app-local copy (Electron ABI 143,
   won't load under host Node). From the repo root it finds
   `node_modules/better-sqlite3` (host ABI 137 — loadable).
   Subtle, will burn you otherwise.
3. **Include the auth header** on every `/api/*` request:
   `Authorization: Bearer ${token}`. `/health` is the one
   exception; everything else 401s without it.
4. **Seed the allowlist via GET → union → PUT** on
   `/api/settings/allowed-roots` before POSTing a job whose
   paths fall outside the FILE-POLICY-H1 defaults — same
   pattern as the real-sync e2e helper. PUT has replace
   semantics at the API level, so merge locally first.
5. **Trigger types are kebab-case** (`'file-watcher'`,
   `'system-start'`, `'system-shutdown'`), NOT PascalCase
   (`'FileWatcher'` → Zod rejects with `invalid_union
discriminator`). See `TriggerType` in
   `packages/core/src/models/types.ts` for the full list.
