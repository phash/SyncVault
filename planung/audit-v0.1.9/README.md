# SyncVault v0.1.9 Audit — 2026-04-10

Comprehensive code, security, and performance review of SyncVault at version 0.1.9 (commit `5e280c7`). Conducted after the pause/resume + file-logger + schedule-overview features landed.

## Files in this folder

- **`phase-1-2-plan.md`** — Implementation plan for the critical + hardening fixes (~21 tasks across Phase 1 and Phase 2). **Start here.**
- **`README.md`** — This file. Consolidated summary of the audit.

The full review reports (code / security / performance) were produced by 3 background review agents on 2026-04-10 and are summarised below. Individual finding IDs (SEC-1, CODE-H1, PERF-F3 etc.) are referenced throughout `phase-1-2-plan.md`.

## Top findings (consolidated)

1. **CRITICAL (SEC-1):** `enableAuth: false` in `electron-main.ts:35` → every `/api/*` endpoint on 127.0.0.1:7432 is unauthenticated. Any local process or locally-opened HTML file can create jobs, read settings, and delete files.
2. **CRITICAL (SEC-2):** No path traversal protection anywhere. `LocalLocationSchema` accepts `z.string().min(1)`; `LocalFsAdapter.delete()` passes it straight to `fs.unlink`. Combined with SEC-1 = one-POST file wipe.
3. **CRITICAL (PERF):** `node-llama-cpp` prebuilt binaries = 497 MB / 62 % of the unpacked install. In `optionalDependencies` → electron-builder packs them by default. Installer is 389 MB, could be ~140 MB.
4. **CRITICAL (SEC-C4):** 9 HIGH-severity CVEs in deps, including `basic-ftp` CRLF injection and Electron contextIsolation bypass.
5. **HIGH (PERF-1):** `electron-main.ts:160` awaits the full embedded service before `createWindow()`. Costs 0.8-2.0 s of perceived startup latency.
6. **HIGH (CODE-H1):** `resumeJob` lookup is broken — will silently stop working any time a cron fires during a pause.

## Methodology

- 3 parallel agents dispatched with explicit threat models / performance hypotheses.
- Code review agent reviewed the `d3cbb5c..HEAD` diff (8 commits, ~4000 LOC).
- Security agent ran `npm audit --workspaces` + STRIDE threat modeling + manual source review.
- Performance agent inspected the build pipeline, measured installer composition, and reconstructed the startup timeline from `electron-main.ts`.

## Next actions

Start with `phase-1-2-plan.md` Task 1.1 (enable auth). The fastest user-visible impact comes from Tasks 1.2 (llama-cpp exclude) and 1.3 (asar:true) — together they shrink the installer from 389 MB to ~140 MB and can be done in under an hour.
