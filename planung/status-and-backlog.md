# SyncVault — Status & Backlog

History, audit headlines, completed work, and the open backlog. Extracted
from CLAUDE.md so that file can focus on rules and patterns that guide
daily development. Linked from CLAUDE.md under "Current state & backlog".

## 2026-12-09 — v0.12.0 (field feedback)

Release v0.12.0 closes `feat/field-feedback`: the proposals from a real
install (Windows Server 2019 Essentials DC, nightly Sicherung to a SMB NAS,
service mode; `docs/SyncVault-Verbesserungsvorschlaege.md`), worked off as
WP1–WP12 in `planung/field-feedback-2026-12/plan.md`. Headlines: registered
network shares with DPAPI-protected credentials, connected per run (WP10,
design `wp10-smb-design.md`); setup options for the Windows service and the
PATH entry (WP8/WP9); `service install --migrate-desktop-jobs` (WP7); CLI
`job`/`workflow set`/`allow`/`disallow`/`import --replace` (WP5/5b); retention
warning, destination space check and the Windows event log (WP6); folder
rights by role (WP2); legacy FTP/SFTP rows shown as unsupported (WP3);
dependency advisories (WP11); Electron 44.12.2 (WP12). Four review rounds
(`review-findings.md`: A/B/C/D, S1–S3, R1–R4, N1–N3, T1–T9, U1–U9) fixed
before release. User-visible changes: `CHANGELOG.md`.

### Open follow-ups after v0.12.0

- **WP13: better-sqlite3 13 (N-API) + Electron 45.** better-sqlite3 12.11.1
  does not compile against Electron 45's V8 15.6. With 45 a sandboxed preload
  may `require` only `electron` (no `events`/`timers`/`url` shims, no
  `Buffer`/`setImmediate`) — add that rule to CLAUDE.md then; sync
  `safeStorage` goes away in 46. The client token still uses the SYNC API:
  WP12's switch to async was reverted after the 0.12.0 VM gate (async decrypt
  could not read the 0.11.2 DPAPI blob → every paired user re-paired). The
  switch needs a migration (try async, fall back to sync decrypt, re-encrypt)
  proven in the VM by updating over a paired install. Windows VM build test.
- **Windows VM checks still open** for WP7/8/9/10 and review fix B (installer
  service and PATH options, share connect under the virtual account, event log
  registration) — the lists in `planung/field-feedback-2026-12/plan.md`.
- **tar 7 allowlisted** in the security gate (fixed only in tar 8;
  node-gyp/app-builder-lib need ^7).

## 2026-11-13 — v0.11.0 (three reviews, removals)

Release v0.11.0 closes the 2026-11-12 review branch: three full reviews
(`planung/review-2026-11-12/findings*.json`, 110 + 213 + 179 confirmed
findings) fixed down to low severity, owner decisions in
`planung/review-2026-11-12/owner-decisions.md`. Removed: the portable build,
the FTP adapter (`basic-ftp`, `POST /settings/test-ftp`), the companion PWA /
mobile API / relay, `zod-to-json-schema` and the local GGUF backend. User-
visible behaviour changes are listed under "Changed" in `CHANGELOG.md`.

### Open follow-ups after v0.11.0

- **Lazy-load luxon / cron-parser.** They sit in the renderer entry chunk
  (~22 KB gzip); load them with the schedule picker / next-run display.
- **Electron 45 + better-sqlite3 13** (Electron 42 is EOL; review #38/#140).
  Separate branch, needs a Windows VM build test.
- **Replace keytar** (archived, #138): `safeStorage` in the app,
  `@napi-rs/keyring` in the service, with a migration of the stored keys.
  Separate branch, VM test.
- **WinSW 2.x** in place of node-windows' 2015 WinSW (#139). Separate branch,
  VM test.
- **`UndoRepository` fsyncs per row.** A run that moves many files to the
  undo trash pays one durable write per entry; batch the rows per directory
  or per flush without losing the "row exists the moment the file is in the
  trash" guarantee.
- **Review-3 #1 remainder (undo-restore TOCTOU).** Pairing is refused under
  LocalSystem and the photo copy goes through `routes/verified-copy.ts`, but
  the undo restore (`run-routes.ts` `placeExclusive` / `renameOverReadOnly`)
  still moves the trash file by path, and a second, exactly timed parent swap
  between verification and the final rename/link stays possible. Bounded by
  the virtual service account; close with a verify-then-move rework.

## 2026-10-31 — Transfer speed (Jetzt / Ø)

Job card, dashboard and run history show the current speed and the run
average (`runs.throughput_bytes`, schema V12; Sicherung = source bytes divided
by run time, sync = bytes copied divided by run time). Speed is display-only:
the only stored value is `throughput_bytes`, the maths lives in
`core/models/transfer-speed.ts`. Real-sync guard: `23-transfer-speed.spec.ts`.
Deferred:

- CSV export of the run history lacks the Ø column.
- Phase averages ("Packen: fertig in …, Ø …") live only in the run log.

## 2026-06-22 — Simple "sentence" Job Builder (UX)

The node-based pipeline editor was too complex for the core "back up a
folder" case and had a layout bug (canvas zoomed to `maxZoom=2` on few
nodes + never re-fit, so new nodes marched off-screen and the
destination node became unreachable → save failed). Replaced as the
**default** job-creation flow with a guided, sentence-style
`SimpleJobBuilderPage` ("WENN folders change, DANN copy/mirror/two-way
them into folder, WANN instant/schedule/manual"). The pipeline editor is
retained as an opt-in **advanced** mode (`navigate('job-editor', {
advanced: '1' })`, also used for existing workflows) and its zoom/fit bug
is fixed (`minZoom`/`maxZoom` + re-fit after node add/drop/auto-layout).
Mapping is a pure, unit-tested function (`simple-job-mapping.ts`): 1
source → `createJob`, n sources → `createWorkflow`. Deletion semantics
are derived from the mode (mirror ⇒ delete orphans), so no redundant
toggle. New `simpleJob.*` i18n keys in all 5 locales. Spec +
plan under `docs/superpowers/{specs,plans}/2026-06-22-simple-job-builder*`.

**Follow-up enhancements (same day):** "Neuer Job" now opens a
**template picker** (copy-on-change, copy-on-schedule, two-way sync,
mirror, zip backup, custom). The action **mode** is chosen via cards
that each carry an inline explanation (answers "what is mirror vs
two-way"), with the bidirectional option labelled `abgleichen ⇄` and a
new **`zip`** mode that compiles to a workflow with a `pack` step
(`format:'zip'`). The trigger (**WANN**) is now selectable conditions:
`auto` with per-event checkboxes (changed / new / deleted), `schedule`,
or `manual` — `SimpleJobForm.when` is `'auto'|'schedule'|'manual'` plus
`events`. Verified by 25 mapping + 6 component + 5 routing vitest specs,
119 i18n-parity, and the `16-simple-job-builder` Playwright real-sync
e2e (job created via the builder UI actually copies to disk).

## Current version

**v0.11.0** is the current release (review branch `review/2026-11-12`,
merged to `master` with the release).

**Totals:**

- **7266 vitest tests** — all green locally (`npm run ci:local`)
- **128 Playwright e2e tests** — all green locally
- **1365 i18n keys** per locale (de, en, it, fr, es)
- Path-policy tests are platform-aware via `itWin` helper + `ABS()` —
  the same spec runs green on both Windows and Linux hosts.

All original product phases 0-8 are complete. The audit work since
v0.1.9 is split across four waves, summarised in
`planung/audit-v0.1.9/README.md`. The highlights:

- **Phase 1 + 2** (tagged v0.2.0) — 21 critical + hardening tasks
  covering auth, path policy, workflow schemas, SFTP TOFU, keytar,
  rate limiting, code splitting, code signing setup.
  See `planung/audit-v0.1.9/phase-1-2-plan.md`.
- **Phase 3 first wave** (tagged v0.2.0) — SEC-C3, CODE-C5, TEST-T1.
  See the "Closed in v0.2.0" appendix in
  `planung/audit-v0.1.9/phase-3-backlog.md`.
- **Phase 3 second wave** (merged in `acf6cee`) — shared Pino
  redact (CODE-C1), Winston-routed logs (CODE-C2), Zod `.strict()`
  on workflow configs (CODE-C4), legacy key decrypt deprecation
  (SEC-H3), 4 ADRs under `planung/adr/` (DOC-D1), CSP without
  `'unsafe-inline'` for style-src (SEC-M2), security CI with npm
  audit + Semgrep + eslint-security (TEST-T3), IT/FR/ES locales
  (769 keys each with parity tests), Welle D performance baseline
  (bundle-size guard, cold-start / navigation benchmarks), Welle E
  real-sync e2e (25 new Playwright tests), and the **ENGINE-B1**
  discovery + fix (sync-two bidirectional merge via
  `SyncAction.direction`).
- **Local CI wave** (`955c770`, `50c585f`) — GitHub Actions
  `disabled_manually`, `scripts/ci/*.sh` mirrors every remote
  check. See the "CI — local-first" hard rule in CLAUDE.md.

**Phase 3 backlog remaining** (v0.3.0+ — see `phase-3-backlog.md`)

- SEC-M1: Electron `sandbox: true` retest (MEDIUM)
- SEC-M3: PBKDF2 → Argon2id (MEDIUM, crypto migration)
- SEC-L09: Relay peer identity via ed25519 (LOW, mitigated)
- TEST-T2: `@fast-check` fuzzing for FilePathPolicy + workflow
- PERF-A1/A2: bare HTTP layer, single-process IPC

## Audit results — historical summary

Full detail in the audit directory:

- `planung/audit-v0.1.9/README.md` — overall summary
- `planung/audit-v0.1.9/welle-d-report.md` — performance + i18n metrics
- `planung/audit-v0.1.9/pr-73-deep-review.md` — PR #73 five-layer review

Headline numbers:

- **v0.1.9 → v0.2.0:** 7/7 CRITICAL + 8/8 HIGH security findings closed,
  `npm audit --audit-level=high` → 0 findings, installer 372 → 109 MB
  (-70%), main renderer bundle 814 → 285 KB (-65%), +286 unit tests,
  Playwright wired up, cold start ~1-2 s faster.
- **v0.2.0 → `acf6cee` (PR #73):** 5 locales with 769 keys each,
  +147 unit + 29 e2e tests, cold start 1143 ms median on Linux,
  navigation 18-60 ms per page, bundle gzip 282 KB / 8 chunks all
  under budget, ENGINE-B1 discovered + fixed.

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
- Full i18n: German, English, Italian, French, Spanish
  (769 keys per locale, enforced by 49 parity + 70 jsdom smoke tests)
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
- **Audit v0.1.9 → v0.2.0**: 7 CRITICAL + 8 HIGH security findings closed,
  -70% installer, -65% main bundle, +286 tests, Playwright wired up.
  Full detail in `planung/audit-v0.1.9/`.
- **Config backup/restore** (2026-06-16): `ConfigBackupService` (core) snapshots
  `syncvault.db` (better-sqlite3 online backup) into a timestamped folder
  (`syncvault.db` + `manifest.json`). Triggers: automatic pre-update
  (electron-updater `update-downloaded`), NSIS uninstall (Desktop snapshot +
  opt-in data removal), and manual (Settings UI + `syncvault backup`/`restore`
  CLI + `POST`/`GET /api/backup`). Restore swaps the DB with the live handle
  closed first (IPC in-app / offline CLI), validates `integrity_check` before
  any destructive step, and rolls back on failure.
  - Caveat: OS-keyring secrets (keytar AI keys) are NOT in the backup.
  - Deferred: single-file `.svbackup` ZIP export + ZIP restore (core has a zip
    writer but no reader); scheduled/timed backups.

### Open items

- Issue #56: AI ChatBot comprehensive testing
- ~~**Workflow run history.**~~ CLOSED in 0.10.4: every workflow run
  (Sicherung) is a `runs` row (`workflow_id`), shown in Verlauf,
  Dashboard, job card and tray; `17-backup-action.spec.ts` waits via
  `GET /api/runs` (`20-backup-run-history.spec.ts` guards the Verlauf).
- **`JobsPage.getRunProgress` returns the OLDEST run of a workflow,
  not the newest.** It iterates the `useWorkflowProgress` map and
  returns the first entry whose `workflowId` matches; the map is
  keyed by runId in insertion order. Consequence: from the SECOND run
  onwards a workflow card shows no "running" state, no live step
  progress and no stop button — it keeps rendering the first run's
  finished state. Visible on the Sicherung happy path (any repeat
  run). Fix is to keep the last match rather than the first, plus a
  `JobsPage` test that starts two runs.
- **The simple builder's multi-source COPY workflow still cannot be
  saved.** Same class as the `source` step `type` defect fixed in
  v0.9: `simple-job-mapping.ts` emits a `copy` step config carrying
  `conflictStrategy` / `deleteOrphans` / `filters` and a
  `destination` step config carrying `type`, while `CopyConfigSchema`
  and `DestinationConfigSchema` are `.strict()` and accept only
  `destPath` / `path`. `POST /api/workflows` answers 400. Not fixed
  alongside the Sicherung because the workflow `copy` step reads NONE
  of those three keys: dropping them would turn a loud 400 into a
  silent loss of the user's include/exclude filters. The real fix is
  to compile the builder's filters into a `filter` step and the
  conflict/orphan settings into something the executor honours —
  a product decision, not a schema edit. Guarded against regression
  only in the sense that `simple-job-mapping.spec.ts` now parses the
  Sicherung output with the real `WorkflowStepSchema`; the copy path
  is deliberately not asserted there.
- **Orphaned `status=running` rows after abrupt service shutdown.**
  If the service process is killed mid-run (taskkill, crash, OOM,
  SIGKILL, also Electron `before-quit` timeout), the current Run
  row in SQLite stays at `status='running'` forever — the service
  does not sweep stale runs on startup. Result: a ghost "running"
  entry lingers in the activity feed and in every
  `GET /api/runs` response until manually `UPDATE`d in SQLite.
  Fix is a small startup sweep in
  `SyncEngineService.start()` / server bootstrap:
  `UPDATE runs SET status='cancelled', errorMessage='Service restarted mid-run' WHERE status='running'`.
  Discovered during the v0.4.0 live-progress debug session (killed
  SyncVault.exe mid-run to redeploy, ended up with a ghost row in
  the job's run history).
- **FILE-POLICY-H1** (HIGH, shipped in v0.2.1) — Linux path policy
  is effectively NOT enforced on a fresh install. Three compounding
  bugs: (a) `getAlwaysDeniedPaths()` is Windows-only, (b)
  `getDefaultAllowedRoots()` reads only `USERPROFILE` so returns
  `[]` on Linux, (c) `executeSync()` falls back to `undefined` (skip
  allowlist) when settings are unset, not to the defaults. A Linux
  user can create a job with `source=/etc` on day one and it runs.
  Full writeup in
  [`audit-v0.2.1/review-findings.md`](audit-v0.2.1/review-findings.md).
  **Fix before promoting the Linux build beyond beta.** Supersedes
  and subsumes the older FILE-POLICY-L1 one-line mention.
- **SEC-M4** — Symlink/junction bypass of `FilePathPolicy`.
  `resolveSafePath()` is purely lexical; symlinks and NTFS junctions
  inside allowed roots can point outside them. Combined with
  ENGINE-B1 reverse-copy the write path makes this worse. Fix by
  calling `fs.realpathSync()` before the allowlist check. See
  review-findings.md.
- **SEC-M5** — `POST /api/known-hosts` overwrites fingerprints
  without audit log. CODE-C5 audit-logged the connect path, not the
  API write path. Attacker with auth token can silently replace an
  approved SFTP fingerprint. See review-findings.md.
- ~~**ENGINE-B2**~~ — fixed in v0.2.3 (commit `bca814f`, STABILITY-H3).
  `SyncExecutor` now receives `undoDir` from `SyncEngineService` via
  `ServerOptions`, `backupIfExists` emits `undo-backup-created`, and
  the service listens + persists `undo_items` rows via
  `UndoRepository.create()` with 30-day retention. Undo page UI is
  functional.
- **ENGINE-B3** — `SyncExecutor.deleteAction()` ignores
  `action.direction` (latent — no current mode emits reverse deletes,
  but convention-only protection). See review-findings.md.
- **ENGINE-B4** — `DiffCalculator.makeSkipAction()` returns
  `type: 'copy'` (semantic mislabel, no current exploit but a
  refactor landmine). See review-findings.md.
- ~~**CI-M1**~~ — fixed in v0.2.2 (commit `1337f67`). GitHub workflow
  YAMLs moved to `.github/workflows-disabled/` so there is no path
  for an accidental re-enable via soft-disable flip.
- **TEST-GAP-1..7** — Seven test-suite gaps identified in the v0.2.1
  closing review. TEST-GAP-3 and TEST-GAP-4 are fixed in v0.2.2
  (workflow `.strict()` negative tests + `createServer` auth-default
  assertion). TEST-GAP-1, 2, 5, 6, 7 remain open for v0.2.4+.
- ~~**STABILITY-H1..H4**~~ — all fixed in v0.2.3. Commits `2ef0b53`
  (H1 AbortSignal + H4 buffer flush) and `bca814f` (H2 awaited
  before-quit + H3 undoDir wiring). Kept in this doc as a pointer
  to the regression guards: `sync-executor.spec.ts`
  `AbortSignal (STABILITY-H1)` describe block +
  `undo-backup-created event fires` tests, plus the hard rule about
  `signal?.aborted` checks in the executor's copy + delete loops.
- **STABILITY-M1/M2/M5 + L1/L2/L4 + TEST-GAP-1/2/5/6/7** — medium +
  low stability concerns remaining after v0.2.3:
  error-code propagation (M1), empty intermediate dirs (M2),
  VSS exported but never called (M5), wallclock timestamps (L1),
  transactional markAsFinished+logs (L2), scanner unbounded RAM (L4).
  Fixed in v0.2.3: M3 mtime tolerance, M4 doc, M6 chokidar atomic,
  L3 LocalFsAdapter warn, L5 awaited AI migration. Full list in
  [`audit-v0.2.1/review-findings.md`](audit-v0.2.1/review-findings.md).
- **Saving a legacy one-way job from the simple builder switches deletion
  on** (found in the 0.10.2 pre-release review, older than 0.10.2).
  `jobToSimpleForm` reads every `SyncOne` job back as `mirror`, and the
  builder saves `mirror` with `deleteOrphans: true`. A job with
  `deleteOrphans: false` (older wizards, the REST API) that is opened and
  saved therefore starts deleting the destination's extra files on its next
  run. Since 0.10.2 the job card already says "Kopieren" for such a job; the
  fix is to read it back as `copy` and to check what `copy` saves (it writes
  `JobType.Backup`, which changes the job type), with a round-trip test.
- **Workflows never fire `SystemStart` / `SystemShutdown` triggers**
  (0.10.2 pre-release review, older than 0.10.2). The engine only runs those
  triggers for classic jobs, while the pipeline editor's TriggerEditor offers
  them for workflows, and the job card repeats the saved trigger ("beim
  Systemstart"). Either wire them up for workflows or stop offering them.
- Phase 3 backlog items for v0.3.0+ (see `phase-3-backlog.md`) —
  SEC-M1 sandbox retest, SEC-M3 Argon2id, SEC-L09 ed25519 peer
  identity, TEST-T2 fuzzing, PERF-A1/A2 HTTP / IPC refactor
- Mobile companion: native app (would require React Native / Flutter — out of scope)
- Multi-computer sync: cloud relay server (local peer discovery + relay WS implemented)

### Sicherung (backup action) — known follow-ups from the merge-blocker round

Full history: `.superpowers/sdd/2026-09-04-sicherung-action/progress.md`,
`security-residuals.md`, `security-residuals-report.md`. These four were
recorded rather than fixed when the branch's two remaining merge blockers
(WATCHER-B1 and the S5 wiring test) were closed:

- **S4 discoverability.** `assertTrustedDataDir`'s refusal message names good
  remedies, but it runs BEFORE `initFileLogger`, so the message never reaches
  `%ProgramData%\SyncVault\logs` — the one place an operator actually looks.
  `console.error` output lands in node-windows' `<script dir>/daemon/*.err.log`,
  buried under `app.asar.unpacked`. `SYNCVAULT_TRUST_DATA_DIR` (the escape
  hatch) appears nowhere outside the source, and for a Windows _service_ a
  machine environment variable is not reliably picked up by the SCM without a
  reboot. There is also a concrete false-positive path: `ConfigBackupService.
restoreBackup` does not `mkdir` its parent directory, so the documented
  manual-restore route requires the operator to create the directory by hand —
  and Windows' default owner policy makes even an elevated admin's
  hand-created folder owned by their personal user SID, so the very next
  service start is refused by the same S4 check that was supposed to protect
  them. Needs: surface the refusal somewhere durable and pre-authentication
  (event log?), document `SYNCVAULT_TRUST_DATA_DIR`, and make
  `restoreBackup` `mkdir(parent, { recursive: true })` before writing.
- **`readWindowsOwnerSid` has zero test coverage on any platform.** Every
  `service-main.spec.ts` case stubs `ownerSid` directly and every call-site
  test in `service-main-startup.spec.ts` is POSIX-only (`itPosix`). The one
  function whose failure mode is "the service refuses to start on every
  Windows host" (a `powershell.exe` `Get-Acl` shell-out) has never actually
  been run against a real ACL. Needs either a Windows CI leg or a
  child-process-level integration test that doesn't stub the function itself.
- **Reserved Windows device names pass `sanitiseComponent` unchanged.**
  `NUL`, `CON`, `COM1`, `CON.txt` etc. are not folded, so extracting an entry
  literally named `NUL` on a Windows restore target silently discards the
  bytes (the OS treats it as the null device, not a file) — breaking the
  entry-name module's own stated promise that a sanitised name could exist on
  a Windows restore target. Same family of gap as S1 (Win32 name
  normalisation), not a new attack surface. Needs a device-name blocklist
  check alongside the trailing dot/space strip in `sanitiseComponent`.
- **WATCHER-B1 secondary, judged not closed:** since S7 put a Sicherung's 7z
  staging tree INSIDE the source root, it is visible to every OTHER step or
  workflow that scans that root — only `createBackup` filters it out (via the
  marker-verified `isInsideOwnStagingTree`). A concurrent `copy` or `pack`
  step, or a `backup` step's own crash-orphan sweep (which only runs once a
  day and only from within `createBackup` itself), can see and act on another
  Sicherung's staging hardlinks while they exist. No data loss is possible —
  they are hardlinks to the same bytes already in the backup's own selection —
  but a `copy`/`pack` artifact can end up containing a transient extra copy of
  part of itself under a `.sv-stage-*` name. Left open because the fix (making
  every OTHER step/workflow's file collection also marker-aware, or moving
  staging out of any user-visible root entirely) is a bigger structural change
  than either of this round's two required fixes, and the concrete harm is
  cosmetic (an extra file with our internal name inside someone else's
  artifact) rather than data loss or a security boundary crossing.
