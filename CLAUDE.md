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

| Area         | Technology                      |
| ------------ | ------------------------------- |
| Runtime      | Node.js 20 LTS                  |
| Language     | TypeScript 5.x (strict)         |
| Desktop      | Electron 33+                    |
| UI           | React 18 + Tailwind CSS         |
| HTTP Server  | Fastify                         |
| WebSocket    | ws                              |
| Database     | SQLite (better-sqlite3)         |
| Validation   | Zod                             |
| Tests        | Vitest + @testing-library/react |
| Linting      | ESLint 9 + Prettier             |
| Service      | node-windows                    |
| Scheduler    | node-cron                       |
| File Watcher | chokidar                        |
| FTP          | basic-ftp                       |
| SFTP         | ssh2                            |
| S3           | @aws-sdk/client-s3              |
| Encryption   | Node.js crypto (AES-256-GCM)    |
| Email        | nodemailer                      |
| CLI          | commander + chalk + cli-table3  |
| i18n         | react-i18next                   |
| Installer    | electron-builder (NSIS)         |
| Auto-Update  | electron-updater                |

## Current Phase

**Phase 0 — Setup & Infrastructure** (complete)
**Phase 1 — Core Engine** (complete)
**Phase 2 — Service API** (complete)
**Phase 3 — Electron Shell** (complete)
**Phase 4 — React UI** (~90% complete)
**Phase 5 — Advanced Features** (~70% complete)
**Total: 760 tests passing**

### What's done beyond the original roadmap
- Adapters: SFTP, S3, OneDrive (Phase 8 items, implemented early)
- AES-256-GCM encryption (Phase 8)
- Backup verification with hash check (Phase 8)
- VSS shadow copy provider (Phase 5.3)
- Photo-sync: EXIF reader + photo organizer in core (Phase 5.4 backend)
- Email notifications: service + routes + tests (Phase 5.5)
- Mobile API routes (Phase 8)
- Shell extension / registry helper (Phase 8)
- CLI with 7 commands: list, run, status, logs, service, export, import (Phase 5.6 partial)

### Open items (Phase 4 gaps)
- Tests missing: JobEditorPage, LogsPage, Checkbox, Select, Sidebar, AppShell, Titlebar
- Storybook not set up

### Open items (Phase 5 remaining)
- Photo-Sync UI page (core logic exists, no React page)
- CLI shell-completion for PowerShell + bash

### Next phases (not started)
- **Phase 6** — Accessibility & Polish: axe-core, high contrast, Framer Motion, responsive
- **Phase 7** — Installer & Distribution: icons/assets, GitHub release workflow, build verification
- **Phase 8** — Remaining Pro Features: multi-computer sync, mobile companion app
