# SyncVault

**Windows desktop application for automated file backup and synchronization.**

SyncVault runs as a background Windows Service and provides a modern Electron/React GUI for managing backup jobs, viewing run history, organizing photos, and restoring files.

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
| **Open-file backup**    | VSS shadow copy provider (locked files, databases)                       |
| **Undo / Restore**      | Per-file restore from any previous run                                   |
| **Notifications**       | Desktop toast + email (SMTP) on job complete / error                     |
| **Pipeline editor**     | Visual node-based job builder with inline config, auto-layout, undo/redo |
| **Peer sync**           | Multi-computer sync via local discovery + optional relay server          |
| **Mobile companion**    | Progressive web app (PWA) served at `/companion`                         |
| **CLI**                 | `syncvault` command with 8 sub-commands + shell completion               |
| **i18n**                | English and German UI                                                    |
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

- **Node.js 20 LTS**
- **Windows 10/11** (VSS and shell extension are Windows-only; core sync runs cross-platform)

### Install & run in dev mode

```bash
git clone https://github.com/your-org/syncvault.git
cd syncvault
npm install
npm run dev          # builds all packages, then starts service + Vite + Electron
```

### Build

```bash
npm run build        # compiles all packages to dist/
```

### Build installer (production)

```bash
cd packages/app
npm run dist         # NSIS installer + portable EXE in dist/
npm run dist:nsis    # NSIS installer only
npm run dist:portable # portable EXE only
```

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
npm run lint             # ESLint 9
npm run lint:fix         # ESLint auto-fix
npm run format           # Prettier
npm run format:check     # Prettier check
```

### Test counts (Mar 2026)

| Package   | Spec files | Tests     |
| --------- | ---------- | --------- |
| core      | 25         | 517       |
| service   | 19+        | 250+      |
| app       | 60+        | 720+      |
| **Total** | **104**    | **1 489** |

Coverage thresholds: branches ≥ 70 %, functions ≥ 75 %, lines ≥ 70 %.

### Workflow (Spec Driven Development)

1. Write failing spec (red)
2. Implement minimal code (green)
3. Refactor
4. `npm run typecheck && npm run lint && npm test`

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

All development phases are complete.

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

### Highlights

- All storage adapters: Local, FTP, SFTP, S3, OneDrive
- AES-256-GCM encryption with per-job keys
- Backup verification with SHA-256 hash check
- VSS shadow copy for open-file backup
- Photo-sync: EXIF reader + date-based organizer
- Email notifications via SMTP with test-email endpoint
- Mobile companion PWA served at `/companion`
- Shell extension for Windows Explorer context menu
- CLI with 8 commands and shell completion (bash / zsh / PowerShell)
- Visual pipeline editor with inline node config, grid snap, auto-layout (dagre), undo/redo
- Per-run log modal with file-level entries and error highlighting
- Multi-computer peer sync via local network + optional relay server
- AI job creator bot: chat-based job building via Anthropic API (premium)
- NSIS installer + portable EXE via electron-builder
- GitHub Actions release workflow with SHA-256 checksums
- Code signing support (configurable via `.env.signing.local`)
- Storybook for UI component development (`npm run storybook`)
- Dark theme with CSS custom properties (n8n-inspired design system)
- WCAG 2.1 AA verified with axe-core in CI
- FotoSync with optional destination folder picker (browse button)
- SyncVault logo in titlebar, floating action buttons in pipeline editor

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
