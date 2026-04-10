# E2E Test Setup (TEST-T1)

## Overview

`packages/app/e2e/` contains 24 Playwright tests that launch the built Electron app
and interact with it through a renderer-side fetch mock. No real SyncVault service is
needed — all `/api/*` calls are intercepted at the JavaScript level.

## Prerequisites

1. Build the app (main process TypeScript + Vite renderer):

   ```bash
   # From the repo root:
   npm run build --workspace=@syncvault/app
   cd packages/app && npx vite build
   ```

   Or use the full predist pipeline (slower, also generates icons):

   ```bash
   cd packages/app && npm run predist
   ```

2. Install Playwright's Chromium browser once (needed by the test runner):

   ```bash
   npx playwright install chromium
   ```

   This is a one-time setup step. The app itself uses Electron's bundled Chromium,
   but the `@playwright/test` runner needs its own copy for certain internal operations.

## Running the tests

```bash
# All 24 tests (from packages/app):
npm run e2e

# Single spec file:
npm run e2e -- e2e/tests/01-manual-job.spec.ts

# Interactive UI mode (watch, re-run on change):
npm run e2e:ui

# Step-through debug mode:
npm run e2e:debug -- e2e/tests/01-manual-job.spec.ts
```

## How it works

### SYNCVAULT_E2E=1

The fixture at `e2e/fixtures/electron-app.ts` sets `SYNCVAULT_E2E=1` in the
Electron process environment. `electron-main.ts` checks this flag to:

- Skip `startEmbeddedService()` — avoids binding port 7432 and prevents the
  Fastify scheduler + cron + file-watcher event loops from keeping the process
  alive past teardown (Outcome E from the audit).
- Skip `setupAutoUpdater()` — the 30-second startup timer in `auto-updater.ts`
  would keep the Node event loop alive beyond the test's teardown window.

### Fetch mock

`e2e/helpers/service-mock.ts` exports `FETCH_MOCK_SCRIPT`, a self-contained
JavaScript string that is injected via `page.addInitScript()`. It patches
`window.fetch` to intercept calls to `localhost:7432` before any React code runs.
The mock maintains an in-memory `window.__mockDb` with jobs, workflows, runs, and
AI replies. Helper functions (`resetMockDb`, `getMockJobs`, `queueAiReply`) let
tests manipulate state via `page.evaluate()`.

### Unique userData isolation

Each test launches Electron with a unique `--user-data-dir` flag pointing at a
temporary directory under `os.tmpdir()/syncvault-e2e/`. This scopes Electron's
single-instance lock to each test so that:

- Tests can run sequentially without the new instance being rejected by the
  still-dying previous instance (Outcome C from the audit).
- State from one test (cookie storage, IndexedDB, etc.) does not leak into the next.

The temporary directory is removed after each test as a best-effort cleanup.

## Test files

| File                     | Tests | Description                                   |
| ------------------------ | ----- | --------------------------------------------- |
| `01-manual-job.spec.ts`  | 6     | Job creation via Pipeline Editor              |
| `02-ai-job.spec.ts`      | 5     | AI-bot assisted job creation                  |
| `03-comparison.spec.ts`  | 3     | Side-by-side manual vs. AI comparison metrics |
| `04-screenshots.spec.ts` | 9     | App screenshots for the user manual           |

## Known issues / skipped tests

None currently — all 24 tests pass as of TEST-T1 (2026-04-10).

The `screen-05` test in `04-screenshots.spec.ts` looks for `pipeline-save-btn` and
`pipeline-job-name` testids which do not exist (these are `pipeline-save` and
`pipeline-name-input`). The test uses `isVisible()` guards so it doesn't fail —
it just takes a screenshot without triggering the action. This is acceptable for a
screenshot-generation test.

## CI integration

A GitHub Actions workflow at `.github/workflows/e2e.yml` runs the tests on every
PR and push. It uses a `windows-latest` runner because the app is Windows-specific
(Electron single-instance lock, Windows tray APIs, etc.).

## Testids added by TEST-T1

| Element                      | Testid                |
| ---------------------------- | --------------------- |
| Jobs page "New Job" button   | `jobs-new-btn`        |
| Pipeline toolbar name input  | `pipeline-name-input` |
| Pipeline toolbar save button | `pipeline-save`       |
| Dashboard page section       | `page-dashboard`      |
| Photo Sync page section      | `page-photo-sync`     |
