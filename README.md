# SyncVault

**Windows desktop application for automated file backup and synchronization.**

SyncVault runs as a background Windows Service and provides a modern Electron/React GUI for managing backup jobs, viewing run history, organizing photos, and restoring files.

---

## Features

| Category | Capabilities |
|---|---|
| **Sync modes** | Backup (copy-only), One-way sync (mirror), Bidirectional sync |
| **Storage adapters** | Local folder, FTP, SFTP, AWS S3, OneDrive |
| **Encryption** | AES-256-GCM at rest, per-job key |
| **Scheduling** | Cron, file watcher, drive connect, system startup, manual |
| **Photo Sync** | EXIF-based organizer — sorts by year/month, detects duplicates |
| **Backup verification** | SHA-256 hash read-back after every job |
| **Open-file backup** | VSS shadow copy provider (locked files, databases) |
| **Undo / Restore** | Per-file restore from any previous run |
| **Notifications** | Desktop toast + email (SMTP) on job complete / error |
| **CLI** | `syncvault` command with 8 sub-commands + shell completion |
| **i18n** | English and German UI |
| **Accessibility** | WCAG 2.1 AA, Windows High Contrast, keyboard navigation |

---

## Architecture

```
┌─────────────────────────────────────────────┐
│  Electron App  (packages/app)               │
│  React 18 · CSS custom properties · i18n    │
│  Pages: Dashboard · Jobs · Logs · Settings  │
│         Photo Sync · Undo · Compare View    │
└───────────────┬─────────────────────────────┘
                │  REST + WebSocket
                │  localhost:7432
┌───────────────▼─────────────────────────────┐
│  Windows Service  (packages/service)        │
│  Fastify API · CLI · Email · Mobile routes  │
└───────────────┬─────────────────────────────┘
                │  TypeScript modules
┌───────────────▼─────────────────────────────┐
│  Core Engine  (packages/core)               │
│  Scanner · Diff · Executor · Adapters       │
│  SQLite repos · Encryption · VSS · EXIF     │
└─────────────────────────────────────────────┘
```

### Monorepo packages

| Package | Description |
|---|---|
| `@syncvault/core` | Sync engine, SQLite repos, adapters (FTP/SFTP/S3/OneDrive), encryption, VSS, EXIF/photo-organizer, backup verifier |
| `@syncvault/service` | Fastify REST/WS API, Windows Service wrapper, CLI (8 commands), email service, mobile routes, shell extension |
| `@syncvault/app` | Electron main process, React UI, tray icon, auto-updater, deep links |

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
npm run dev          # starts service + Electron in watch mode
```

### Build

```bash
npm run build        # compiles all packages to dist/
```

### Run the installer (production)

```bash
cd packages/app
npx electron-builder  # produces NSIS installer + portable EXE in dist/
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

### Test counts (Feb 2026)

| Package | Tests |
|---|---|
| core | 452 |
| service | 119 |
| app | 339 |
| **Total** | **910** |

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

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/jobs` | List all jobs |
| `POST` | `/api/jobs` | Create job |
| `PATCH` | `/api/jobs/:id` | Update job |
| `DELETE` | `/api/jobs/:id` | Delete job |
| `POST` | `/api/jobs/:id/run` | Trigger run |
| `GET` | `/api/runs` | Run history |
| `GET` | `/api/settings` | App settings |
| `PATCH` | `/api/settings` | Update settings |
| `POST` | `/api/settings/test-email` | Send test email |
| `POST` | `/api/jobs/:id/compare` | Dry-run diff |
| `POST` | `/api/jobs/:id/verify` | Hash verification |
| `GET` | `/api/undo` | Undo items |
| `POST` | `/api/undo/:id/restore` | Restore file |
| `POST` | `/api/photo-sync/plan` | EXIF organize plan |
| `WS` | `/ws` | Live run events |

---

## Project Status

| Phase | Description | Status |
|---|---|---|
| 0 | Setup & Infrastructure | ✅ Complete |
| 1 | Core Engine | ✅ Complete |
| 2 | Service API | ✅ Complete |
| 3 | Electron Shell | ✅ Complete |
| 4 | React UI | ✅ Complete |
| 5 | Advanced Features | ✅ Complete |
| 6 | Accessibility & Polish | ✅ Complete |
| 7 | Installer & Distribution | 🔄 In progress |
| 8 | Pro Features | 🔄 Partial (early) |

### Phase 7 remaining
- App icons and assets
- GitHub Actions release workflow (tag `v*` → NSIS + portable + checksums)
- Post-install build verification

### Phase 8 remaining
- Multi-computer job sync via SyncVault Cloud
- Mobile companion app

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
