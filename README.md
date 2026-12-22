# SyncVault

**Cross-platform desktop application for automated file backup and synchronization.**

**Website & downloads:** [syncvault.mr-development.de](https://syncvault.mr-development.de) ·
[Download](https://syncvault.mr-development.de/download.html) ·
[Handbuch / Help](https://syncvault.mr-development.de/hilfe.html) ·
[Changelog](https://syncvault.mr-development.de/changelog.html) ·
License: [MIT](./LICENSE)

Made by [phash.de](https://phash.de). Also from phash:
[Auffi](https://auffi.app) — open-source screen sharing and remote support without installation.

Primary target: Windows (with Windows Service wrapper). Linux build ships as beta (AppImage + deb) — everything
except Windows-only native integration works identically.

SyncVault runs as a background service and provides a modern Electron/React GUI for managing backup jobs, viewing run history, organizing photos, and restoring files.

---

## Features

| Category                | Capabilities                                                                     |
| ----------------------- | -------------------------------------------------------------------------------- |
| **Sync modes**          | Backup (copy-only), One-way sync (mirror), Bidirectional sync                    |
| **Storage**             | Local folders, mapped network drives, registered SMB shares (Windows)            |
| **Scheduling**          | Cron, file watcher, system startup, system shutdown, manual                      |
| **Photo Sync**          | EXIF-based organizer — sorts by year/month into a destination folder             |
| **Backup verification** | SHA-256 read-back of packed backups; optional hash comparison for sync jobs      |
| **Undo / Restore**      | Per-file restore from any previous run                                           |
| **Notifications**       | Desktop toast on failed / warned runs; email (SMTP) on problems or every run     |
| **Pipeline editor**     | Visual node-based job builder with inline config, auto-layout, undo/redo         |
| **CLI**                 | `syncvault` command with 14 commands + shell completion                          |
| **i18n**                | 5 languages: German, English, Italian, French, Spanish                           |
| **Security**            | OS keyring secrets, CSP hardening, path allowlist, ReDoS safe                    |
| **Accessibility**       | WCAG 2.1 AA, Windows High Contrast, keyboard navigation                          |
| **Run-log viewer**      | Per-run log modal with per-file entries, error highlighting                      |
| **AI job creator**      | Chat-based assistant: Ollama (local), Anthropic, OpenAI, Mistral, Gemini, custom |
| **Dark theme**          | n8n-inspired dark design system with CSS custom properties                       |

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
                │  127.0.0.1:7432
┌───────────────▼─────────────────────────────────────┐
│  Windows Service  (packages/service)                │
│  Fastify API · CLI · Email                          │
└───────────────┬─────────────────────────────────────┘
                │  TypeScript modules
┌───────────────▼─────────────────────────────────────┐
│  Core Engine  (packages/core)                       │
│  Scanner · Diff · Executor · Adapters               │
│  SQLite repos · Workflows · EXIF                    │
└─────────────────────────────────────────────────────┘
```

### Monorepo packages

| Package              | Description                                                                                  |
| -------------------- | -------------------------------------------------------------------------------------------- |
| `@syncvault/core`    | Sync engine, SQLite repos, workflow executor, EXIF/photo-organizer, backup verifier          |
| `@syncvault/service` | Fastify REST/WS API, Windows Service wrapper, CLI (14 commands), email service               |
| `@syncvault/app`     | Electron main process, React UI, tray icon, auto-updater, deep links, visual pipeline editor |

---

## Getting Started

### Prerequisites

- **Node.js 24.14.0 or newer** (`engines` in `package.json`)
- **Windows 10 / 11** — primary target (Windows Service, network shares)
- **Linux** (beta target) — any reasonably recent glibc distro for AppImage,
  or Debian/Ubuntu x86_64 for the `.deb` package. `libsecret-1-0` required
  for the keytar-backed secret store.

### Install & run in dev mode

```bash
git clone https://github.com/phash/SyncVault.git
cd SyncVault
npm install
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
                       #   • Windows → NSIS installer
                       #   • Linux   → AppImage + .deb
npm run dist:nsis      # NSIS installer only (Windows)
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
npm test                 # run all tests (vitest)
npm run test:core        # core package only
npm run test:service     # service package only
npm run test:app         # app package only (jsdom)
npm run coverage         # tests + coverage report
npm run typecheck        # tsc -b (strict, no emit)
npm run lint             # ESLint 10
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
npm run ci:local:security  # npm audit + (optional) semgrep
npm run ci:local:e2e       # Playwright Electron e2e
```

### Tests

About 8,500 vitest tests and 133 Playwright Electron e2e tests. The real-sync
e2e suites create two temporary folders and check the destination on disk.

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
# Installed app: C:\Program Files\SyncVault\syncvault.cmd (or `syncvault` with the PATH option)
# Dev checkout:  npm run build, then node packages/service/dist/cli/cli.js <command>

syncvault list                     # list all jobs
syncvault run <job>                # trigger a job (id, id start or name)
syncvault allow <folder> / --list  # service folder list (+ service grant for NTFS)
syncvault status                   # who answers on 7432 + job count
syncvault logs [--job] [--limit]   # recent log entries
syncvault service start|stop|status
syncvault export --output jobs.json
syncvault import jobs.json         # format + example: syncvault import --help
syncvault completion bash|zsh|powershell
```

The CLI controls the Windows service only. Commands, the import file format
and moving the desktop app's jobs into the service:
**see [`docs/cli.md`](./docs/cli.md)**.

---

## REST API

The service exposes a Fastify API on `http://127.0.0.1:7432`.

| Method   | Path                                            | Description                           |
| -------- | ----------------------------------------------- | ------------------------------------- |
| `GET`    | `/api/jobs`                                     | List all jobs                         |
| `POST`   | `/api/jobs`                                     | Create job                            |
| `PUT`    | `/api/jobs/:id`                                 | Update job                            |
| `DELETE` | `/api/jobs/:id`                                 | Delete job                            |
| `POST`   | `/api/jobs/:id/run`                             | Trigger run                           |
| `GET`    | `/api/runs`                                     | Run history                           |
| `GET`    | `/api/runs/:id`                                 | Run details with per-file logs        |
| `GET`    | `/api/settings`                                 | App settings                          |
| `PUT`    | `/api/settings`                                 | Update settings                       |
| `POST`   | `/api/settings/test-email`                      | Send test email                       |
| `GET`    | `/api/jobs/:id/compare`                         | Dry-run diff                          |
| `POST`   | `/api/workflows/:id/backups/:artifactId/verify` | Verify a stored backup                |
| `GET`    | `/api/undo`                                     | Undo items                            |
| `POST`   | `/api/undo/:id/restore`                         | Restore file                          |
| `POST`   | `/api/photo-sync/plan`                          | EXIF organize plan (destDir required) |
| `GET`    | `/api/workflows`                                | List workflows                        |
| `POST`   | `/api/workflows`                                | Create workflow                       |
| `PATCH`  | `/api/workflows/:id`                            | Update workflow                       |
| `DELETE` | `/api/workflows/:id`                            | Delete workflow                       |
| `POST`   | `/api/workflows/:id/run`                        | Trigger workflow run                  |
| `WS`     | `/ws`                                           | Live run events                       |

---

## Project Status

All development phases (0–8) are complete.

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

**Current version: v0.12.1** — see [`CHANGELOG.md`](CHANGELOG.md)
for the full change history.

### Highlights

**Sync engine:**

- Local folders, mapped drives and registered SMB network shares
- Three sync modes: backup, one-way mirror, bidirectional merge (ENGINE-B1
  fixed in v0.2.1 — bidirectional merges now actually reverse-copy)
- Packed backups are verified with SHA-256 at the destination
- Photo-sync: EXIF reader + date-based organizer
- Filter rules: include/exclude globs, minSize/maxSize, hidden-file policy

**Security (audited against OWASP Top 10):**

- OS keyring for secrets via keytar (DPAPI on Windows, libsecret on Linux)
- Network share passwords protected with Windows DPAPI
- Path allowlist enforced at schema, adapter, engine and workflow layers
- SSRF guard on AI custom provider URLs (rejects private IPs + cloud metadata)
- CSP without `'unsafe-inline'` for `style-src` in production
- Regex safety via `safe-regex2` (ReDoS prevention)
- Global rate limiting + per-route overrides on sensitive endpoints
- `npm audit --audit-level=high` → 0 findings

**UX:**

- Email notifications via SMTP with test-email endpoint
- CLI with 14 commands and shell completion (bash / zsh / PowerShell)
- Visual pipeline editor with inline node config, grid snap, auto-layout (dagre), undo/redo
- Per-run log modal with file-level entries and error highlighting
- AI assistant: chat-based job planning with a local or cloud model
- 5 languages (de, en, it, fr, es) with key parity checked by tests
- Dark theme with CSS custom properties (n8n-inspired design system)
- WCAG 2.1 AA verified with axe-core in CI
- Photo Sync with destination folder picker
- SyncVault logo in titlebar, floating action buttons in pipeline editor

**Distribution:**

- NSIS installer via electron-builder (Windows)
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
- Playwright for Electron e2e, including real-sync suites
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
