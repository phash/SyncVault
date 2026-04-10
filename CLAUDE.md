# SyncVault — Claude Code Guide

## Project Overview

SyncVault is a Windows desktop application for file backup & synchronization.
Architecture: Windows Service (Node.js) + Electron/React GUI, communicating via REST/WebSocket on localhost:7432.

## Monorepo Structure

```
packages/
  core/      — Sync engine, database, models, adapters (FTP/SFTP/S3/OneDrive),
               encryption, VSS, photo-sync, backup verification
  service/   — Fastify REST/WS API, CLI, email service, mobile routes,
               shell extension, Windows Service wrapper
  app/       — Electron main process + React UI (i18n: DE/EN)
```

## Commands

```bash
npm install --legacy-peer-deps   # Install all deps (flag required — see below)
npm run dev              # Start dev mode for all packages
npm run build            # Build all packages
npm test                 # Run all tests (vitest) — 1775 tests
npm run test:core        # Run core package tests only
npm run test:service     # Run service package tests only
npm run test:app         # Run app package tests only
npm run coverage         # Run tests with coverage report
npm run lint             # ESLint check
npm run lint:fix         # ESLint auto-fix
npm run typecheck        # TypeScript type check (tsc -b)
npm run format           # Prettier format all files
npm run format:check     # Prettier check formatting

# Playwright e2e (from packages/app)
cd packages/app
npm run e2e              # Run all 24 Electron e2e tests
npm run e2e:ui           # Playwright UI mode (interactive)
npm run e2e:debug        # Step-through debug mode
```

**`--legacy-peer-deps` is required** for `npm install` because Storybook 8.6.14/8.6.18
have a devDep peer conflict. Production code is unaffected. See
`planung/audit-v0.1.9/INSTALL-NOTES.md`.

## Release build

```bash
taskkill //F //IM electron.exe           # kill any running instances
node packages/app/scripts/prep-wincodesign.mjs
npm run build --workspaces --if-present
cd packages/app && CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist
```

Output: `packages/app/dist/installer/SyncVault Setup 0.2.0.exe` (~109 MB) +
`SyncVault-Portable-0.2.0.exe`. Full runbook at `planung/audit-v0.1.9/CODE-SIGNING.md`.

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
  its API calls against `http://localhost:7432` which IS allowed.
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

| Area         | Technology                               |
| ------------ | ---------------------------------------- |
| Runtime      | Node.js 20 LTS                           |
| Language     | TypeScript 5.x (strict)                  |
| Desktop      | Electron 40.8.5                          |
| UI           | React 19 + CSS custom properties         |
| HTTP Server  | Fastify 5 + @fastify/rate-limit          |
| WebSocket    | ws                                       |
| Database     | SQLite (better-sqlite3)                  |
| Validation   | Zod 4 (discriminated unions on triggers, |
|              | workflow steps, path policy)             |
| Tests (unit) | Vitest 4 + @testing-library/react        |
| Tests (e2e)  | Playwright (Electron driver)             |
| A11y Tests   | jest-axe (WCAG 2.1 AA)                   |
| Linting      | ESLint 9 + Prettier                      |
| Service      | node-windows                             |
| Scheduler    | node-cron                                |
| File Watcher | chokidar                                 |
| FTP          | basic-ftp                                |
| SFTP         | ssh2 (+ TOFU host key verification)      |
| S3           | @aws-sdk/client-s3 (lazy-loaded)         |
| Encryption   | Node.js crypto (AES-256-GCM)             |
| AI key store | keytar (OS keyring, DPAPI on Windows)    |
| Regex safety | safe-regex2 (ReDoS prevention)           |
| Email        | nodemailer                               |
| CLI          | commander + chalk + cli-table3           |
| i18n         | react-i18next                            |
| Renderer bdl | Vite 7 + manualChunks + React.lazy       |
| Installer    | electron-builder 26 (NSIS + portable)    |
| Auto-Update  | electron-updater                         |

## Current version

**v0.2.0** (tag on `master`, commit `ae3103c`) — 2026-04-10

**Total: 1775 vitest tests (117 spec files) + 24 Playwright e2e tests passing.**

All original product phases 0-8 are complete. The current work is the
**v0.1.9 security + performance audit**, split into three waves:

**Phase 1 (Emergency) + Phase 2 (Hardening)** ✅ merged to master

- 21 tasks covering auth, path policy, workflow schemas, SFTP TOFU,
  keytar, rate limiting, code splitting, code signing setup, etc.
- See `planung/audit-v0.1.9/phase-1-2-plan.md`

**Phase 3 first wave** ✅ merged to master

- SEC-C3: SSRF allowlist for AI custom provider
- CODE-C5: SFTP host key audit logging
- TEST-T1: Playwright e2e tests wired up (24 tests now running)

**Phase 3 backlog** (deferred — see `planung/audit-v0.1.9/phase-3-backlog.md`)

- SEC-M1: Electron `sandbox: true` retest
- SEC-M3: PBKDF2 → Argon2id
- SEC-L09: Relay peer identity via ed25519
- CODE-C1/C2: shared redact config, remaining console.warn → Winston
- PERF-A1/A2: bare http layer or single-process IPC
- DOC-D1: ADRs for audit decisions

## Audit results (v0.1.9 → v0.2.0)

- 7/7 CRITICAL security findings closed
- 8/8 HIGH security findings closed
- `npm audit --audit-level=high` → 0 findings
- Installer: **372 MB → 109 MB** (-70%)
- Main renderer bundle: **814 KB → 285 KB** (-65%)
- Tests: **1489 → 1775 vitest + 24 Playwright** (+286 unit + 24 e2e)
- Cold start: ~1-2 s faster (parallel service + window bootstrap)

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
- Full i18n: English + German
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
- Phase 3 backlog items for v0.2.1+ (see `phase-3-backlog.md`)
- Mobile companion: native app (would require React Native / Flutter — out of scope)
- Multi-computer sync: cloud relay server (local peer discovery + relay WS implemented)
