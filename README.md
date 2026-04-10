# SyncVault

**Cross-platform desktop application for automated file backup and synchronization.**

Primary target: Windows (with Windows Service wrapper + VSS shadow copy +
shell extension). Linux build ships as beta (AppImage + deb) — everything
except Windows-only native integration works identically.

SyncVault runs as a background service and provides a modern Electron/React GUI for managing backup jobs, viewing run history, organizing photos, and restoring files.

---

## Features

| Category                | Capabilities                                                             |
| ----------------------- | ------------------------------------------------------------------------ |
| **Sync modes**          | Backup (copy-only), One-way sync (mirror), Bidirectional sync            |
| **Storage adapters**    | Local folder, FTP, SFTP, AWS S3, OneDrive                                |
| **Encryption**          | AES-256-GCM at rest, per-job key                                         |
| **Scheduling**          | Cron, file watcher, drive connect, system startup, manual                |
| **Photo Sync**          | EXIF-based organizer — sorts by year/month into optional dest folder     |
| **Backup verification** | SHA-256 hash read-back after every job                                   |
| **Open-file backup**    | VSS shadow copy provider (Windows only; falls back to regular copy)      |
| **Undo / Restore**      | Per-file restore from any previous run                                   |
| **Notifications**       | Desktop toast + email (SMTP) on job complete / error                     |
| **Pipeline editor**     | Visual node-based job builder with inline config, auto-layout, undo/redo |
| **Peer sync**           | Multi-computer sync via local discovery + optional relay server          |
| **Mobile companion**    | Progressive web app (PWA) served at `/companion`                         |
| **CLI**                 | `syncvault` command with 8 sub-commands + shell completion               |
| **i18n**                | 5 languages: German, English, Italian, French, Spanish                   |
| **Security**            | OS keyring secrets, SFTP TOFU, CSP hardening, path allowlist, ReDoS safe |
| **Accessibility**       | WCAG 2.1 AA, Windows High Contrast, keyboard navigation                  |
| **Run-log viewer**      | Per-run log modal with per-file entries, error highlighting              |
| **AI job creator**      | Chat-based job builder powered by Anthropic API (premium)                |
| **Dark theme**          | n8n-inspired dark design system with CSS custom properties               |

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  Electron App  (packages/app)                       │
│  React 19 · CSS custom properties · i18n · Dark UI  │
│  Pages: Dashboard · Jobs · Logs · Settings          │
│         Photo Sync · Undo · Compare View            │
│         Pipeline Editor · Update                    │
└───────────────┬─────────────────────────────────────┘
                │  REST + WebSocket
                │  localhost:7432
┌───────────────▼─────────────────────────────────────┐
│  Windows Service  (packages/service)                │
│  Fastify API · CLI · Email · Mobile PWA · Relay     │
└───────────────┬─────────────────────────────────────┘
                │  TypeScript modules
┌───────────────▼─────────────────────────────────────┐
│  Core Engine  (packages/core)                       │
│  Scanner · Diff · Executor · Adapters               │
│  SQLite repos · Encryption · VSS · EXIF             │
│  RelayServer · RelayClient                          │
└─────────────────────────────────────────────────────┘
```

### Monorepo packages

| Package              | Description                                                                                                                             |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `@syncvault/core`    | Sync engine, SQLite repos, adapters (FTP/SFTP/S3/OneDrive), encryption, VSS, EXIF/photo-organizer, backup verifier, relay server/client |
| `@syncvault/service` | Fastify REST/WS API, Windows Service wrapper, CLI (8 commands), email service, mobile PWA routes, shell extension, relay routes         |
| `@syncvault/app`     | Electron main process, React UI, tray icon, auto-updater, deep links, visual pipeline editor                                            |

---

## Getting Started

### Prerequisites

- **Node.js 22.12 or newer** (required for stable `require(esm)` support;
  older versions fail at Electron launch)
- **Windows 10 / 11** — primary target (Windows Service, VSS shadow copy,
  Explorer shell extension all work here)
- **Linux** (beta target) — any reasonably recent glibc distro for AppImage,
  or Debian/Ubuntu x86_64 for the `.deb` package. `libsecret-1-0` required
  for the keytar-backed secret store.

### Install & run in dev mode

```bash
git clone https://github.com/phash/SyncVault.git
cd SyncVault
npm install --legacy-peer-deps   # flag required due to Storybook peer dep conflict
npm run dev                      # builds all packages, then starts service + Vite + Electron
```

### Build

```bash
npm run build        # compiles all packages to dist/
```

### Build installer (production)

```bash
cd packages/app
npm run dist           # Auto-detects platform:
                       #   • Windows → NSIS installer + portable EXE
                       #   • Linux   → AppImage + .deb
npm run dist:nsis      # NSIS installer only (Windows)
npm run dist:portable  # portable EXE only (Windows)
```

Output lands in `packages/app/dist/installer/`. See
`planung/audit-v0.1.9/CODE-SIGNING.md` for the full release runbook
including Windows code signing.

### Storybook (UI component development)

```bash
npm run storybook    # starts Storybook on http://localhost:6006
```

---

## Development

### Commands

```bash
npm test                 # run all tests (vitest) — 1922 tests across 121 spec files
npm run test:core        # core package only
npm run test:service     # service package only
npm run test:app         # app package only (jsdom)
npm run coverage         # tests + coverage report
npm run typecheck        # tsc -b (strict, no emit)
npm run lint             # ESLint 9
npm run lint:fix         # ESLint auto-fix
npm run format           # Prettier
npm run format:check     # Prettier check
npm run check:bundle-size  # gzip budget check for renderer chunks
```

### Local CI (mirrors the remote workflows)

GitHub Actions workflows are intentionally disabled in this repo
(see `scripts/ci/README.md` for the rationale). The authoritative
pre-merge / pre-release gate is the local pipeline:

```bash
npm run ci:local           # Full suite: ci + security + e2e  (~5 min)
npm run ci:local:fast      # Skip build + e2e, inner dev loop  (~1 min)
npm run ci:local:ci        # typecheck + lint + vitest + build + bundle-size
npm run ci:local:security  # npm audit + (optional) semgrep + eslint-security
npm run ci:local:e2e       # Playwright Electron e2e (53 tests)
```

### Test counts (v0.2.1)

| Package   | Tests                                      |
| --------- | ------------------------------------------ |
| core      | 640                                        |
| service   | 409                                        |
| app       | 873                                        |
| **Total** | **1 922 unit tests across 121 spec files** |

Plus **53 Playwright Electron e2e tests** across 13 spec files
including real-sync integration suites that create two tmp dirs
and assert on destination filesystem state.

Coverage thresholds: branches ≥ 70 %, functions ≥ 75 %, lines ≥ 70 %.

### Workflow (Spec Driven Development)

1. Write failing spec (red)
2. Implement minimal code (green)
3. Refactor
4. `npm run ci:local:fast` (typecheck + lint + vitest + security)
5. Before push / release: `npm run ci:local` (full suite including e2e)

### Commit convention

```
feat(scope):      new feature
fix(scope):       bug fix
test(scope):      new/changed tests
refactor(scope):  restructure without behavior change
a11y(scope):      accessibility improvement
docs:             documentation
ci:               CI/CD
chore:            dependencies, config
```

---

## CLI

```bash
# Install globally from the service package
npm run build && npm link packages/service

syncvault list                     # list all jobs
syncvault run <jobId>              # trigger a job
syncvault status                   # service status + active runs
syncvault logs [--jobId] [--limit] # recent log entries
syncvault service start|stop|status
syncvault export --output jobs.json
syncvault import --file jobs.json
syncvault completion bash          # tab completion for bash
syncvault completion zsh           # tab completion for zsh
syncvault completion powershell    # tab completion for PowerShell
```

---

## REST API

The service exposes a Fastify API on `http://localhost:7432`.

| Method   | Path                       | Description                           |
| -------- | -------------------------- | ------------------------------------- |
| `GET`    | `/api/jobs`                | List all jobs                         |
| `POST`   | `/api/jobs`                | Create job                            |
| `PATCH`  | `/api/jobs/:id`            | Update job                            |
| `DELETE` | `/api/jobs/:id`            | Delete job                            |
| `POST`   | `/api/jobs/:id/run`        | Trigger run                           |
| `GET`    | `/api/runs`                | Run history                           |
| `GET`    | `/api/runs/:id`            | Run details with per-file logs        |
| `GET`    | `/api/settings`            | App settings                          |
| `PATCH`  | `/api/settings`            | Update settings                       |
| `POST`   | `/api/settings/test-email` | Send test email                       |
| `POST`   | `/api/jobs/:id/compare`    | Dry-run diff                          |
| `POST`   | `/api/jobs/:id/verify`     | Hash verification                     |
| `GET`    | `/api/undo`                | Undo items                            |
| `POST`   | `/api/undo/:id/restore`    | Restore file                          |
| `POST`   | `/api/photo-sync/plan`     | EXIF organize plan (optional destDir) |
| `GET`    | `/api/workflows`           | List workflows                        |
| `POST`   | `/api/workflows`           | Create workflow                       |
| `PATCH`  | `/api/workflows/:id`       | Update workflow                       |
| `DELETE` | `/api/workflows/:id`       | Delete workflow                       |
| `POST`   | `/api/workflows/:id/run`   | Trigger workflow run                  |
| `GET`    | `/api/ai/status`           | AI bot status                         |
| `POST`   | `/api/ai/license`          | Activate AI license                   |
| `POST`   | `/api/ai/model`            | Set GGUF model path                   |
| `POST`   | `/api/ai/chat`             | AI job creator chat                   |
| `GET`    | `/api/peers`               | Discovered peers                      |
| `POST`   | `/api/peers`               | Register peer                         |
| `GET`    | `/api/relay/status`        | Relay server status                   |
| `GET`    | `/companion`               | Mobile companion PWA                  |
| `WS`     | `/ws`                      | Live run events                       |
| `WS`     | `/relay`                   | Relay server WebSocket                |

---

## Project Status

All development phases (0–8) are complete. The current focus is on
the **v0.1.9 → v0.2.x audit waves**: security hardening, performance
baselines, i18n expansion, and intensive real-sync integration tests.

| Phase | Description              | Status      |
| ----- | ------------------------ | ----------- |
| 0     | Setup & Infrastructure   | ✅ Complete |
| 1     | Core Engine              | ✅ Complete |
| 2     | Service API              | ✅ Complete |
| 3     | Electron Shell           | ✅ Complete |
| 4     | React UI                 | ✅ Complete |
| 5     | Advanced Features        | ✅ Complete |
| 6     | Accessibility & Polish   | ✅ Complete |
| 7     | Installer & Distribution | ✅ Complete |
| 8     | Pro Features             | ✅ Complete |

**Current version: v0.2.1** — see [`CHANGELOG.md`](CHANGELOG.md)
for the full change history.

### Highlights

**Sync engine:**

- All storage adapters: Local, FTP, SFTP, S3, OneDrive
- Three sync modes: backup, one-way mirror, bidirectional merge (ENGINE-B1
  fixed in v0.2.1 — bidirectional merges now actually reverse-copy)
- AES-256-GCM encryption with per-job keys
- Backup verification with SHA-256 hash check
- VSS shadow copy for open-file backup (Windows only)
- Photo-sync: EXIF reader + date-based organizer
- Filter rules: include/exclude globs, minSize/maxSize, hidden-file policy

**Security (audited against OWASP Top 10):**

- OS keyring for secrets via keytar (DPAPI on Windows, libsecret on Linux)
- SFTP host key verification (TOFU) with audit logging
- Path allowlist enforced at schema, adapter, engine and workflow layers
- SSRF guard on AI custom provider URLs (rejects private IPs + cloud metadata)
- CSP without `'unsafe-inline'` for `style-src` in production
- Regex safety via `safe-regex2` (ReDoS prevention)
- Global rate limiting + per-route overrides on sensitive endpoints
- `npm audit --audit-level=high` → 0 findings

**UX:**

- Email notifications via SMTP with test-email endpoint
- Mobile companion PWA served at `/companion`
- Shell extension for Windows Explorer context menu
- CLI with 8 commands and shell completion (bash / zsh / PowerShell)
- Visual pipeline editor with inline node config, grid snap, auto-layout (dagre), undo/redo
- Per-run log modal with file-level entries and error highlighting
- Multi-computer peer sync via local network + optional relay server
- AI job creator bot: chat-based job building via Anthropic API (premium)
- 5 languages (de, en, it, fr, es) with 769 keys per locale
- Dark theme with CSS custom properties (n8n-inspired design system)
- WCAG 2.1 AA verified with axe-core in CI
- FotoSync with optional destination folder picker
- SyncVault logo in titlebar, floating action buttons in pipeline editor

**Distribution:**

- NSIS installer + portable EXE via electron-builder (Windows)
- AppImage + Debian package (Linux, beta)
- SHA-256 checksums published with every release
- Code signing support (configurable via `.env.signing.local`)
- electron-updater with signature verification

**Performance baseline (v0.2.1, measured on Linux):**

- Cold start: 950 ms median
- Page navigation: 18–60 ms per sidebar page
- Renderer bundle: 282 KB gzip across 8 chunks (auto-guarded in CI)
- JS heap after full navigation: 18 MB used / 24 MB committed

**Development infrastructure:**

- Monorepo with 3 workspaces (core, service, app)
- TypeScript strict mode with `noUncheckedIndexedAccess`
- Vitest 4 + @testing-library/react for unit tests
- Playwright for Electron e2e with 53 tests including 25 real-sync suites
- Local CI pipeline (`scripts/ci/*.sh`) — GH Actions disabled in favour
  of a faster local-first gate

---

## Accessibility

SyncVault targets **WCAG 2.1 AA**:

- Automated axe-core tests run in CI against every page and UI component
- Windows High Contrast (forced-colors) support in all CSS
- `prefers-reduced-motion` disables all transitions
- Full keyboard navigation with visible focus rings
- All status information conveyed via text (not color alone)
- Screen reader landmarks: `<main>`, `<nav>`, `<aside>`, `<section>` with labels

---

## License

MIT
