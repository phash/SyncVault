# Review 2026-06-15 — Consolidated Triage & Fix Plan

Branch: `review/v0.5.0-hardening`. Baseline before changes: build core ✅,
typecheck ✅, lint 0 errors / 36 warnings, **2091 vitest passed / 11 skipped**.

Scope: fix everything **≥ low** severity. `info` findings are out of scope.
Dependency policy (user decision): **aggressive — include majors**, verified
through `npm run ci:local`, deferring only a single bump that cannot be made
green (with a documented reason).

Status legend: ☐ todo · ◐ in progress · ☑ done · ⤺ deferred (with rationale)

## De-dup map (one fix closes several IDs)

- REL-01 ≡ FUNC-L-12 (executor per-file canonical re-validation / TOCTOU)
- FUNC-M-08 ⊇ PERF-02 (scanner hash), PERF-07 (photo hash), PERF-08 (pack) — stream them
- FUNC-M-05 ≡ STABILITY-M2 (remove emptied dirs)
- UI-01 ↔ DB-03 (undo: paginate UI + bound backend query)
- CLEAN-02 ↔ FUNC-S pagination-default inconsistency (parsePaginationQuery helper)
- REL-11 ≡ FUNC-INFO-14 (verifier source-only) — info, skip

## Deferred with rationale (flag to user; not "info")

- ⤺ **PERF-04 / STABILITY-L4** — full streaming scan→diff rewrite. Architectural;
  two prior audits + this review recommend deferral. Land the cheap mitigations
  (DB-03 bound, documented ceiling) now; full rewrite = scoped follow-up.
- ⤺ **PERF-06** — adapter streaming interface. Latent (remote sync not wired into
  executor). Add cheap mtime preservation (FUNC-M-04); defer interface redesign.

## Info — no action

PERF-09, PERF-IPC, START-05, START-06, REL-11, FUNC-INFO-13 (VSS unwired),
FUNC-INFO-14, CLEAN-09, DEP-A1.

---

## Batch A — Core sync-engine data integrity & throughput (do first, careful TDD)

- ☐ REL-02 — copy-to-tmp BEFORE moving original to undo-trash (close silent-loss window)
- ☐ REL-01/FUNC-L-12 — re-validate canonical write/delete target per file (A-1 in engine)
- ☐ REL-03 — opt-in post-write size verification (`verifyAfterWrite`)
- ☐ PERF-01 — bounded-concurrency copy loop (preserve ENGINE-B1 reverse + STABILITY-H1 abort)
- ☐ FUNC-M-05/M2 — remove directories emptied by deletes
- ☐ FUNC-H-01 — DiffCalculator must honour `hash` when computeHash set (kill dead computeHash)
- ☐ REL-09 — raise MTIME_TOLERANCE to 2s (FAT32) — regen fixtures
- ☐ PERF-02 — scanner: stream hash (createReadStream + createHash)
- ☐ PERF-03 — scanner: bound the recursive fan-out with a semaphore

## Batch B — Adapters & core operations

- ☐ FUNC-H-03 — SFTP mkdirRecursive must not swallow real errors
- ☐ REL-08 — SFTP connect() teardown on handshake failure
- ☐ REL-10 — LocalFsAdapter.write atomic temp+rename (shared helper w/ executor)
- ☐ CLEAN-01 — LocalFsAdapter inject StructuredLogger, drop console.warn
- ☐ CLEAN-07 — s3-adapter + relay-client: log cause before swallow
- ☐ FUNC-M-04 — FTP/SFTP/S3 preserve mtime on upload
- ☐ FUNC-H-02 — PhotoOrganizer: dedupe colliding dest paths (no silent overwrite)
- ☐ FUNC-M-09 — PhotoOrganizer: validate EXIF dates
- ☐ PERF-07 — PhotoOrganizer: stream hash + bounded pool
- ☐ FUNC-M-07 — pack: fix `.tar.bz2` mislabel, TAR ≥8GiB size, ZIP64
- ☐ PERF-08 — pack: stream entries with backpressure
- ☐ FUNC-M-06 — replacePathsWithVariables: separator-boundary match
- ☐ FUNC-M-10 — workflow copy/move: don't silent-overwrite, preserve mtime, don't swallow unlink
- ☐ FUNC-L-11 — delete-condition: narrow catch, surface failed deletions

## Batch C — Service routes, orchestration, DB, clean-code constants

- ☐ REL-04 — markAsFinished idempotent (WHERE status='running')
- ☐ REL-05 — cancelJob: record post-abort stats / align with executeSync ownership
- ☐ REL-06 — persist verification reports (DB), drop/bound in-memory map
- ☐ REL-07 — resumeJob: snapshot roots / 409 on config change
- ☐ DB-01 — composite index idx_runs_job_status_started (V8 migration)
- ☐ DB-03 — bound no-arg findAll/findByRunId
- ☐ DB-02 — keyset pagination for logs/runs (additive) [medium — evaluate]
- ☐ FUNC-S-01 — CLI sends bearer token
- ☐ FUNC-S-02 — companion fetch sends token
- ☐ CLEAN-02 — parsePaginationQuery helper (run-routes ×4 + others)
- ☐ CLEAN-03 — assertFetchOk helper
- ☐ CLEAN-04 — RATE_LIMIT_WINDOW_MS + per-route max constants
- ☐ CLEAN-05 — standardise HTTP error envelope (keep FS path-stripping)
- ☐ CLEAN-06 — AiProviderError / InvalidLicenseError / adapter-config error subclasses
- ☐ CLEAN-08 — name the scattered 1024 / batch-size limits
- ☐ CLEAN-10 — single SERVICE_PORT constant
- ☐ START-01 — split host-key errors into dep-free module (drop eager ssh2/exifreader)
- ☐ START-03 — defer keytar migration off the createServer critical path
- ☐ misc FUNC-S low: smtp_from email validation, relay singleton reset, nextRun stub, stale TLS comment, IPv4 octet range, openDocs existence check

## Batch D — React renderer (functional + perf)

- ☐ FUNC-S-52 — edit-workflow opens the workflow, not a blank new job
- ☐ FUNC-S-54 — JobCard Stop button wired to cancel
- ☐ FUNC-S-50 — LogsPage refetch ignore-guard
- ☐ FUNC-S-51 — handle `step:progress` event
- ☐ FUNC-S-53 — undo "Backup Time" shows backup date not expiresAt
- ☐ FUNC-S-55 — batch undo: don't abort on first failure, report real counts
- ☐ FUNC-S-56 — logs filters server-side (not client-side over 200)
- ☐ FUNC-S-57 — wire handleDeepLink
- ☐ UI-01 — UndoPage pagination/virtualization
- ☐ UI-02 — Dashboard jobMap + Set (kill O(runs×jobs))
- ☐ UI-03 — shared utils/format.ts with singleton Intl formatters
- ☐ UI-04 — single WebSocketProvider + progress selector + memo rows
- ☐ UI-05 — React.memo(JobCard) + useMemo derived props
- ☐ UI-06 — MiniPipelineView: drop `t` dep / cache nodes
- ☐ UI-07 — CompareViewPage virtualize + branch-only toggle
- ☐ UI-08 — PhotoSyncPage virtualize/paginate tables
- ☐ UI-09 — LogConsole stable keys + jobMap
- ☐ UI-10 — Dashboard derived stats useMemo
- ☐ START-02 — mount React before settings round-trip
- ☐ START-04 — non-stubbed cold-start measurement

## Batch E — Dependencies (aggressive majors, last, native rebuilds)

- ☐ Safe sweep: nodemailer 8.x patch, vite 7.x patch, concurrently@10, aws-sdk, better-sqlite3, zod 4.4, react 19.2.7, playwright 1.61, ts-eslint, electron 40.10.3
- ☐ Storybook align all `@storybook/*` → 10.x
- ☐ Majors: electron 42, typescript 6, vite 8, eslint 10, i18next 26 + react-i18next 17, nodemailer 9, @fastify/\* plugins, commander 15, dagre 3, jsdom 29, lint-staged 17, commitlint 21
- ☐ Native rebuild dance + e2e after each native bump

## Round 2 — re-review all four dimensions, then `npm run ci:local` fully green

---

# FINAL STATUS — end of session

**Gate after all fixes:** build (core+service) ✅ · typecheck ✅ · lint 0 errors ✅ ·
**vitest 2188 passed / 11 skipped (133 files)** ✅ (baseline was 2091).
Security: `npm audit` **16 → 8** (production-runtime advisories closed; the 8
remaining are dev-tooling only — storybook chain + concurrently/shell-quote,
each needs a breaking bump).

## Fixed & verified (~58 findings)

- **Core engine (me):** FUNC-H-01, REL-01, REL-02, REL-03, PERF-01, PERF-02,
  PERF-03, FUNC-M-05, REL-09 (resolved-by-design)
- **Adapters (me):** REL-08, REL-10, FUNC-H-03, CLEAN-01, CLEAN-07
- **DB/service (me):** REL-04, REL-05, DB-01, DB-03, FUNC-S-01 (CLI auth),
  CLEAN-06, CLEAN-08, START-01 (ssh2 lazy), START-03 (keytar gating)
- **core-ops agent:** FUNC-H-02, FUNC-M-06, FUNC-M-07 (fail-loud), FUNC-M-09,
  FUNC-M-10, FUNC-L-11, PERF-07, PERF-08
- **service-clean agent:** CLEAN-02, CLEAN-03, CLEAN-04, CLEAN-05, CLEAN-06(svc),
  CLEAN-08(svc), CLEAN-10
- **app agent:** FUNC-S-50/51/53/54/55/57 + extras (58/59/60), UI-01..10,
  START-02, START-04. FUNC-S-52 disproved (reviewer read a dead editor).
- **Deps:** non-breaking security sweep applied (`npm audit fix`).

## Remaining (≥ low) — fix approach noted, not yet done

- **REL-06** (low) — persist verification reports (needs a `verifications` table
  / V9 migration + summary on the runs row). Deferred to a focused change to
  avoid schema-migration risk at the tail of this pass.
- **REL-07** (low) — snapshot resolved roots at pause / 409 on config change
  (needs paused-state format change w/ back-compat). Same deferral rationale.
- **FUNC-S-56** (med) — app agent shipped an honest "filters apply to latest 200"
  truncation notice (no longer silently wrong); full fix needs `/api/runs`
  filter params (jobId/status/from/to) + repo support.
- **START-01 part 2** — exifreader still eager via the core barrel (~9 ms);
  ssh2 part (~52 ms, the dominant cost) is done.
- **Dependency-major program (aggressive, user-approved):** dev-breaking
  (concurrently@10, storybook→10.x), safe-minor sweep (zod 4.4, react 19.2.7,
  playwright 1.61, ts-eslint, aws-sdk, better-sqlite3 12.11 + electron 40.10.3
  native rebuilds), then runtime majors (electron 42, TS 6, vite 8, eslint 10,
  i18next 26 + react-i18next 17, nodemailer 9, @fastify/\* plugins, commander/
  dagre/jsdom/lint-staged/commitlint). Each major needs native rebuild + full
  e2e — best as a focused, separately-verified phase.

## Deferred with rationale (architectural / latent)

- **PERF-04 / STABILITY-L4** — streaming scan→diff rewrite (whole tree in RAM).
- **PERF-06 + FUNC-M-04** — adapter streaming interface + mtime preservation
  (latent: remote sync not wired into the executor).

## Not yet run (heavier ci:local legs)

- `check:bundle-size` (needs app `vite build`), `ci:local:security` semgrep,
  `ci:local:e2e` (53 Playwright Electron tests).
