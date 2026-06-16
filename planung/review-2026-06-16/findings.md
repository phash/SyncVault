# SyncVault — Intensive Code + Security Review (2026-06-16, v0.6.0)

Fresh four-dimension review (security, core data-integrity, service reliability,
renderer + website) on top of the 2026-06-15 hardening pass. Goal: fix every
finding **≥ low** severity, then deploy the website.

Most historical items were verified genuinely FIXED in code (SEC-M4 symlink
realpath, SEC-M5 known-hosts audit log, FILE-POLICY-H1, ENGINE-B1/B3/B4,
STABILITY-H1, REL-01/02/03/04, ORPHANED-RUNS sweep, pagination/DB-03, auth
default, crypto, CSP, IPC). `npm audit --omit=dev` = 0. The list below is the
**remaining real** exposure.

## Findings & disposition

| ID                                                                          | Sev        | Area    | Disposition                                                                                                                                                           |
| --------------------------------------------------------------------------- | ---------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FIND-1 deleteOrphans ignored → SyncOne always deletes orphans (data loss)   | HIGH       | core    | FIX (TDD)                                                                                                                                                             |
| SSRF-REBIND DNS-rebinding / IPv6 bypass of assertSafeExternalUrl            | MED        | service | FIX                                                                                                                                                                   |
| FIND-2 computeHash never enabled in prod (silent same-size+mtime edit miss) | MED        | core    | FIX (opt-in flag)                                                                                                                                                     |
| UNDO-RETENTION-1 30-day retention never enforced (unbounded DB + disk)      | MED        | service | FIX (scheduled sweep)                                                                                                                                                 |
| REL-07 resume runs against live config, no 409 on change                    | MED        | service | FIX                                                                                                                                                                   |
| REL-06 verification reports unbounded in-memory map                         | MED        | service | FIX (LRU cap + eviction)                                                                                                                                              |
| A1 Dashboard running-card shows "Unbekannt" (no refetch on job:started)     | MED        | app     | FIX                                                                                                                                                                   |
| B1 website: no focus-visible styles                                         | MED (a11y) | web     | FIX                                                                                                                                                                   |
| FIND-3 versionBackup option is a silent no-op                               | MED        | core    | DEFER (feature; removing breaks stored configs) — documented                                                                                                          |
| FUNC-S-56 GET /runs lacks jobId/status/from/to filters                      | MED        | service | DEFER (honest truncation notice already shipped)                                                                                                                      |
| CONFIG-NULL-TOKEN auth allows empty token if auth_token row wiped           | LOW        | service | FIX                                                                                                                                                                   |
| STABILITY-L2 markAsFinished + final log not atomic                          | LOW        | service | DEFER (needs a cross-repo transaction primitive; status — the load-bearing field — is written first, so the gap is a cosmetic missing-log row in a sub-ms WAL window) |
| EMAIL-FROM-1 smtp_from not email-validated                                  | LOW        | service | FIX                                                                                                                                                                   |
| PHOTO-PLAN-PATH-LEAK photo /plan 403 echoes attempted path                  | LOW        | service | FIX                                                                                                                                                                   |
| FIND-4 mkdir before allowlist re-check litters dirs on rejected path        | LOW        | core    | FIX                                                                                                                                                                   |
| A2 useWorkflowProgress mutates step objects in place                        | LOW        | app     | FIX                                                                                                                                                                   |
| B2 Datenschutz "no third-party content" contradicts Google Fonts @import    | LOW        | web     | FIX (wording)                                                                                                                                                         |
| B4 website nav breakpoint mismatch                                          | LOW        | web     | FIX                                                                                                                                                                   |
| FIND-5 reverse-delete source empty-dir cleanup (latent)                     | LOW        | core    | DOC only (no live bug)                                                                                                                                                |
| SEC-M1 Electron sandbox:false                                               | LOW        | app     | DEFER (needs GUI e2e retest; standing project decision)                                                                                                               |
| nextRun mobile stub                                                         | LOW        | service | DEFER (mobile off by default; documented comment present)                                                                                                             |

Deferred items carry rationale here so they are not silently dropped.

## Outcome

Fixed + verified (typecheck ✅, lint 0 errors ✅, vitest 2207 passed / 1 skipped ✅):

- **FIND-1** (HIGH data loss): `deleteOrphans` threaded through `DiffCalculator.calculate`
  and honoured in the service; SyncOne keeps orphans when the flag is off.
  Guards: diff-calculator.spec (+2) and e2e 07-sync-modes E1.2 (corrected) + E1.2b (new).
- **SSRF-REBIND** (MED): `assertSafeExternalUrl` now resolves A+AAAA via `dns.lookup`,
  unwraps IPv4-mapped IPv6, and returns the validated addresses; the AI custom-provider
  fetch pins the socket to them via an undici dispatcher (`createPinnedDispatcher`),
  closing the IPv6 bypass and the DNS-rebinding TOCTOU. url-safety.spec + ai-routes.spec updated.
- **FIND-2** (MED): added opt-in `JobOptions.verifyIntegrity` → `scanOptions.computeHash`,
  making the hash-authoritative diff (FUNC-H-01) reachable.
- **UNDO-RETENTION-1** (MED): scheduled 6h sweep in `start()` (unref'd) calls the new
  `UndoRepository.purgeExpired()` and unlinks the backup files + prunes empty run dirs.
- **REL-07** (MED): paused state now snapshots the resolved roots (versioned wrapper,
  back-compat); resume returns 409 `JOB_CONFIG_CHANGED` if source/dest changed.
- **REL-06** (MED): verification report map is now a bounded LRU (cap 500).
- **A1** (MED): Dashboard refetches on `job:started` so the running card shows the job name.
- **B1** (MED a11y): website focus-visible styles added.
- Lows: FIND-4 (pre-mkdir allowlist check), CONFIG-NULL-TOKEN (fail-closed on empty token),
  EMAIL-FROM-1 (smtp_from validated), PHOTO-PLAN-PATH-LEAK (generic 403), A2 (immutable
  step updates), B2 (Datenschutz Google-Fonts disclosure), B4 (nav breakpoint).

Deferred (feature scope or disproportionate risk vs. severity; rationale above):
FIND-3 versionBackup, FUNC-S-56 rich run filters, STABILITY-L2, SEC-M1 sandbox, nextRun,
FIND-5 (latent, doc-only).

Auto-update: `electron-builder.yml` `publish` switched to a generic provider at
`https://syncvault.mr-development.de/downloads/` so the app updates from the self-hosted
site. Linux binaries rebuilt to embed it; the pre-built Windows binaries still embed the
old GitHub feed and must be rebuilt on Windows to pick up the new URL.
