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
npm install              # Install all dependencies
npm run dev              # Start dev mode for all packages
npm run build            # Build all packages
npm test                 # Run all tests (vitest)
npm run test:core        # Run core package tests only
npm run test:service     # Run service package tests only
npm run test:app         # Run app package tests only
npm run coverage         # Run tests with coverage report
npm run lint             # ESLint check
npm run lint:fix         # ESLint auto-fix
npm run typecheck        # TypeScript type check (tsc -b)
npm run format           # Prettier format all files
npm run format:check     # Prettier check formatting
```

## Spec Documents

- `planung/konzept.md` — Product concept, architecture, data model, UI design
- `planung/roadmap.md` — 9 phases (0–8) with detailed tasks
- `planung/code-quality.md` — SDD, test coverage, clean code, ARIA/A11y guidelines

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

| Area         | Technology                         |
| ------------ | ---------------------------------- |
| Runtime      | Node.js 20 LTS                     |
| Language     | TypeScript 5.x (strict)            |
| Desktop      | Electron 40+                       |
| UI           | React 18 + CSS custom properties   |
| HTTP Server  | Fastify                            |
| WebSocket    | ws                                 |
| Database     | SQLite (better-sqlite3)            |
| Validation   | Zod                                |
| Tests        | Vitest + @testing-library/react    |
| A11y Tests   | jest-axe (WCAG 2.1 AA)             |
| Linting      | ESLint 9 + Prettier                |
| Service      | node-windows                       |
| Scheduler    | node-cron                          |
| File Watcher | chokidar                           |
| FTP          | basic-ftp                          |
| SFTP         | ssh2                               |
| S3           | @aws-sdk/client-s3                 |
| Encryption   | Node.js crypto (AES-256-GCM)       |
| Email        | nodemailer                         |
| CLI          | commander + chalk + cli-table3     |
| i18n         | react-i18next                      |
| Installer    | electron-builder (NSIS + portable) |
| Auto-Update  | electron-updater                   |

## Current Phase

**Phase 0 — Setup & Infrastructure** ✅ complete
**Phase 1 — Core Engine** ✅ complete
**Phase 2 — Service API** ✅ complete
**Phase 3 — Electron Shell** ✅ complete
**Phase 4 — React UI** ✅ complete
**Phase 5 — Advanced Features** ✅ complete
**Phase 6 — Accessibility & Polish** ✅ complete
**Phase 7 — Installer & Distribution** ✅ complete
**Phase 8 — Pro Features** ✅ complete
**Total: 1489 tests passing (104 spec files)**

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

### Open items

- Issue #56: AI ChatBot comprehensive testing
- Mobile companion: native app (would require React Native / Flutter — out of scope)
- Multi-computer sync: cloud relay server (local peer discovery + relay WS implemented)

## PindeX – Codebase Navigation

Dieses Projekt ist mit PindeX indexiert.

**PFLICHT-WORKFLOW** – bei jeder Codebase-Aufgabe:

1. **Unbekannte Datei?** → `mcp__pindex__get_file_summary` ZUERST, dann ggf. `get_context`
2. **Symbol suchen?** → `mcp__pindex__search_symbols` oder `find_symbol`
3. **Abhängigkeiten?** → `mcp__pindex__get_dependencies`
4. **Wo wird etwas verwendet?** → `mcp__pindex__find_usages`
5. **Projekt-Überblick?** → `mcp__pindex__get_project_overview`

**VERBOTEN** (solange PindeX verfügbar):

- `Read` auf Quellcode-Dateien ohne vorherigen `get_file_summary`-Aufruf
- `Glob`/`Grep` zur Symbol-Suche statt `search_symbols`

**Kontext auslagern:**

- Wichtige Entscheidungen / Muster → `mcp__pindex__save_context` speichern
- Zu Sessionbeginn → `mcp__pindex__search_docs` für gespeicherten Kontext

**Fallback:** Falls ein Tool `null` zurückgibt → `Read`/`Grep` als Fallback.

<!-- pindex -->
