# SyncVault 2.0 — Rust rebuild (design)

Status: draft for owner approval · 2026-12-05 · baseline v0.11.2

## 1. Intent

The owner wants SyncVault rebuilt in Rust for three reasons, in this order of
the product's own priorities:

1. **Stability** — a backup tool must never lose data silently. Rust's type
   system and ownership model remove whole classes of runtime errors in the
   code that touches the filesystem.
2. **Performance** — no Node runtime, lower memory, faster cold start,
   sync throughput limited by disk only.
3. **Smaller installer** — today `SyncVault Setup 0.11.2.exe` is 114 MB, the
   AppImage 135 MB, the deb 105 MB. Electron alone accounts for ~80 MB.

Trigger: the UI froze after a job was switched from ZIP to "unpacked" while
its backup folder was unreachable. That freeze is an architecture bug
(blocking filesystem access without a timeout on a path that hangs), not a
language bug; it is fixed separately in 0.11.3 (§9, phase 0) and the rebuild
must not reintroduce it (§5.4).

## 2. Chosen approach and the road to B

Approaches considered (owner picked **A now, B later**):

|       | What                                                | Installer | Cost                                                                                                          | Verdict                                                  |
| ----- | --------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| **A** | Rust engine + service, Tauri 2 shell, React UI kept | ~10–20 MB | medium                                                                                                        | **picked**                                               |
| B     | Everything native Rust incl. UI (Slint or iced)     | < 10 MB   | ~2× A, nothing shippable for long, weaker screen-reader support, pipeline node editor and 5 locales rewritten | **later, as its own decision**                           |
| C     | Keep Electron, only the engine in Rust              | ~90 MB    | low                                                                                                           | misses the installer goal; survives only as stage 1 of A |

**Rule that keeps B possible:** all logic lives in the Rust service; the UI
only displays and edits. The REST/WebSocket API on `127.0.0.1:7432` stays the
ONLY boundary between UI and service. Tauri commands are limited to OS
integration a native UI would do itself (file dialogs, tray, window, open
external, updater). B then replaces only the UI layer. B gets its own
brainstorm after 2.0, starting with a spike (Slint vs iced: screen reader,
node editor, i18n).

## 3. Goals, non-goals, anti-goals

**Goals**

- Feature parity with 0.11.x for everything shipped: the 3 job types
  (backup, sync-one, sync-two), simple job builder modes (copy, mirror,
  two-way, Sicherung), the 11 workflow step types, triggers (manual,
  schedule, file-watcher, file-added, file-deleted, system-start,
  system-shutdown), undo, run history, retention ledger, config
  export/import, email notification, photo sync, AI assistant (Ollama,
  Anthropic, custom provider), CLI, Windows service mode with pairing and
  hardening, error reports, auto-update, 5 locales.
- Existing installations upgrade in place: jobs, workflows, run history,
  undo trash, backup ledger, settings, allowlist, paired clients, service
  account and its folder grants, keyring secrets all survive.
- Measured targets (gated in local CI, §8):
  - Windows installer ≤ 25 MB (stage 2), Linux AppImage ≤ 30 MB.
  - Service idle RSS ≤ 40 MB; app + service idle ≤ 150 MB.
  - Cold start to first window ≤ 1.0 s (today 0.5 s on Linux dev host,
    1.5 s budget); warm page navigation ≤ 100 ms (unchanged).
  - Sync throughput within 10 % of a plain `copy` of the same tree.
- The UI never freezes on an unreachable path: every filesystem probe from a
  request handler has a timeout and runs off the async executor.

**Non-goals**

- New features during the port. Feature requests wait or go into 0.11.x.
- Removed features come back only with their own design (SFTP/S3/OneDrive
  adapters, encrypt, compare, version-backup, email steps, companion PWA,
  relay). The `ftp`/`sftp` location variants in the schema are dropped.
- macOS.
- B (native UI) — see §2.

**Anti-goals (failure even if it "works")**

- Any loss of the safety rules collected in `CLAUDE.md` "Stability hard
  rules", "Windows Service mode — hard rules" and "Security — hard rules".
  Each one is a requirement of the port (§6), not background reading.
- A green run that did not copy what it says it copied.
- An update from 0.11.x that loses or re-asks for data, pairings or grants,
  or that breaks the signed auto-update chain.
- A long period where nothing is shippable. Every stage ships.

## 4. Constraints

- Windows 10/11 x64 primary; Linux (AppImage + deb) kept.
- WebView2 is preinstalled on Windows 10 (21H2+) and 11. The installer uses
  Tauri's `downloadBootstrapper` mode for the rare machine without it.
- Signing: self-signed `CN=SyncVault` cert (`~/.syncvault-codesign`); the
  Windows build runs in the `.win-build/` dockur VM. Release gates in
  `.win-test/` stay mandatory.
- CI is local-first (`npm run ci:local`); the Rust legs join it (§8). Heavy
  builds and test runs go to `testbox` via `tb-run`.
- Field reality: installs in embedded mode on a Windows Server that back up to
  a mapped NAS drive.

## 5. Architecture

### 5.1 Workspace layout

New Cargo workspace `rust/` in this repo (monorepo stays, npm workspaces stay
for the UI until B):

| Crate                 | Replaces                                                                                | Role                                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `sv-core`             | `packages/core` (23.4 k LOC TS)                                                         | models, path policy, DB + migrations + repositories, sync engine, workflow executor + operations, scheduler, photo sync, config backup |
| `sv-api`              | `packages/service/src/routes`, `server.ts`, `auth*.ts` (part of 21.5 k LOC)             | axum REST + `/ws`, auth, rate limit, host check, error mapping, OpenAPI                                                                |
| `sv-service`          | `service-main.ts`, `service-account.ts`, `windows-acl.ts`, pairing, email, AI providers | the long-running service: engine + API + scheduler; Windows SCM host                                                                   |
| `sv-cli`              | `cli/cli.ts`                                                                            | `syncvault` CLI, same commands and exit codes                                                                                          |
| `sv-win`              | `core/src/platform`, ACL code                                                           | Windows-only: SCM, ACLs by SID, owner checks, account switch                                                                           |
| `src-tauri` (stage 2) | `packages/app/src/main` (8.3 k LOC)                                                     | Tauri shell                                                                                                                            |

### 5.2 Crate choices (builder may swap with a reason)

tokio · axum + tower (rate limit) · serde · `utoipa` (OpenAPI from types) ·
`rusqlite` with `bundled` · `notify` (watcher) · `croner` (cron) ·
`zip`, `tar` + `flate2` · `sha2` · `lettre` (rustls) · `keyring` ·
`reqwest` (rustls, redirects disabled) · `kamadak-exif` · `clap` ·
`tracing` + `tracing-appender` (daily files, same log folders) ·
`windows` / `windows-service` · `regex` with size limits (replaces
`safe-regex2`: Rust `regex` is linear-time, so ReDoS is closed by
construction; keep the 100-char cap).

**7-Zip stays an external `7za.exe`** (bundled as today). A Rust 7z writer
would change the archives users restore from; parity first.

### 5.3 Process model

- **Windows service mode:** `syncvault-service.exe` is a native SCM service
  (`windows-service` crate). **WinSW and node-windows go away**, and with
  them the PID-reuse stop bug and `parent-lost` logic. The SCM service name
  stays `syncvault.exe` so the virtual account `NT SERVICE\syncvault.exe` —
  and every folder grant made to its SID — survives the upgrade.
- **Embedded mode:** stage 1 — Electron spawns `syncvault-service.exe
--embedded` as a child process instead of starting Fastify in-process.
  Stage 2 — the Tauri app links `sv-service` and runs it in-process on its own
  tokio runtime (still serving REST on 127.0.0.1:7432, so the UI code path is
  identical in both modes).
- Port 7432, the HMAC challenge (`/auth/challenge`), master token, client
  token hashes and the pairing hand-over file format stay byte-compatible, so
  existing pairings keep working.

### 5.4 The freeze rule

Every handler that touches a user path calls it through a `probe` layer:
`spawn_blocking` + timeout (default 3 s, the same budget the 0.11 root
prober uses), returning `unreachable` instead of waiting. A slow network
drive delays one answer; it never blocks the executor or the UI. Regression
test: a path on a mount that hangs (Linux: a FUSE fixture that sleeps;
Windows VM: disconnected mapped drive) must return within the budget from
`GET /jobs`, `PUT /jobs/:id`, `/settings/allowed-roots/check`.

## 6. Parity: what must be carried over exactly

The port is a translation of behaviour, not a reinterpretation. Each item
below has regression guards in the TS code; the Rust port re-creates each
guard as a Rust test with the same name prefix so the mapping stays
traceable (`// guard: <ts spec> "<test name>"`).

- **Engine:** `SyncAction.direction`; abort checks in copy AND delete loops;
  mirror safety (nested roots refused at save and run, size filter both
  sides, `withheldDeletes`, `expectedTarget`, per-file undo rows, `datasync`
  before rename); canonical paths + drive-form vs UNC-form rule for mapped
  drives; orphan-run sweep at start; DB `quick_check` before migration,
  `DatabaseTooNewError`, history prune by explicit statuses.
- **Workflows:** join semantics (`buildJoinState`), retention only via the
  ledger with the five guards and `rowid` order, retention never fails its
  step, backup verify-by-hash into `<name>.tmp` then move, private staging
  folder with SID grants and marker, free-space reservation before any write,
  no silent archive-format fallback, `.strict()` step configs (serde
  `deny_unknown_fields`), workflow runs have a `runs` row, undo trash for
  replaced files.
- **Security:** auth on matched route not raw URL, loopback `Host` check,
  `127.0.0.1` never `localhost`, `FilePathPolicy` at every entry point and
  the policy accepts its own output, canonical path captured once and used
  for every fs op (A-1), undo restore 409 + exclusive write, `SENSITIVE_KEYS`
  single source, log redaction (structured fields — `tracing` makes the
  "fast-redact does not recurse" trap disappear, but the redact list is
  still tested), generic 500 body, rate limits (100/min global, AI 10, test
  mail 5, job run 20), `MAX_PAGE_LIMIT = 200`, external URL safety for AI.
- **Windows service:** account rules (new installs virtual account, updates
  keep LocalSystem, "harden" opt-in), data-dir ancestor vetting, no `/T`
  with `(OI)(CI)`, `/L` everywhere, grants never cross a privilege boundary,
  `probeAccess` real probe, uninstall backup to `%ProgramData%`, no pairing
  while LocalSystem + suspended client tokens, fresh-health check after
  start. Where 0.11 shells out to `icacls`/`sc`/`powershell`, the port calls
  the Win32 API directly (`SetNamedSecurityInfoW`, SCM API), which removes
  the PowerShell quoting and CLIXML traps — but every rule above still gets
  a test.
- **Data formats:** SQLite schema v17 unchanged at 1.0; config export/import
  file format; error-report payload (`website/report-api/validate.mjs` is
  the contract); keyring entries readable (verify `keyring` crate target
  names match keytar's on Windows before 1.0 — if not, migrate on first
  start).

## 7. Moving logic out of the renderer

So that B only swaps the UI, these move into the service during stage 1–2,
each behind a new endpoint, and the React code calls the endpoint instead:

- `pages/simple-job-mapping.ts` (924) → `POST /api/simple-jobs/preview` and
  save paths that take the simple form and build the job/workflow server-side.
- `pipeline/compiler.ts` validation (1,180) → `POST /api/workflows/validate`
  (compile/decompile layout stays in the UI; it is presentation).
- `utils/job-summary.ts`, `cron-utils.ts` (next-run texts) → fields in the
  job/workflow responses.
- Formatting (`format.ts`, `run-log-line.ts`, speed) stays in the UI — it is
  display, and B will need its own anyway.

## 8. Verification strategy

1. **API contract first.** Before porting, generate an OpenAPI document from
   the current Fastify/Zod schemas and commit it as `api/openapi.json`. The
   Rust service must produce an equal document (`utoipa`), checked in CI.
2. **Black-box HTTP suite** (new, language-neutral, TypeScript + vitest
   against a real port): written against the Node service first, then run
   unchanged against the Rust service. Covers every one of the 65 endpoints
   and the 16 WS events.
3. **Differential engine tests:** a fixture generator builds source /
   destination trees (edge cases from `08-filesystem-edge-cases`,
   `19-mirror-safety`, `28-engine-review`, `32-engine-workflow-review3`); the
   same job runs on the Node and the Rust engine; destination trees (content
   hashes, mtimes), DB rows (runs, undo_items, backup_artifacts) and WS event
   sequences must match. Kept until 0.11 is out of support.
4. **The 129 Playwright e2e tests run unchanged in stage 1** (Electron UI →
   Rust service). In stage 2 they move to Tauri via `tauri-driver`
   (WebDriver); selectors stay. The real-sync rule (assert the destination
   on disk) applies to every new path.
5. **Rust unit tests** per guard (§6) — `cargo test`, `cargo clippy -D
warnings`, `cargo deny` (licences, advisories) join `ci:local`.
6. **Windows VM gates** (`.win-test/`): upgrade test 0.11.x → 1.0 → 2.0 with
   a running hardened service, blockers probe, update over running app,
   failing old uninstaller (exit 1223), plus a new gate: disconnected mapped
   drive must not freeze the UI.
7. Performance gates extended: installer size, idle RSS, cold start,
   throughput (§3).

## 9. Phases and releases

Each phase ends with a release that passes the full `ci:local` and the VM
gates.

| Phase | Content                                                                                                                                                                           | Release |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| 0     | Freeze fix on 0.11 (probe with timeout, off main thread); OpenAPI export; black-box HTTP suite against Node; differential-test harness skeleton                                   | 0.11.3  |
| 1a    | `sv-core`: models, path policy, DB + full migration chain (v1→v17), repositories                                                                                                  | —       |
| 1b    | Sync engine (scanner, diff, executor, undo) — differential tests green                                                                                                            | —       |
| 1c    | Workflow executor + operations (copy, move, delete, filter, pack, backup + staging + verify, retention, wait)                                                                     | —       |
| 1d    | Scheduler + watcher + triggers, config backup, photo sync                                                                                                                         | —       |
| 1e    | `sv-api` (all 65 endpoints + `/ws`), email, AI providers, keyring                                                                                                                 | —       |
| 1f    | `sv-service` Windows SCM host, account/ACL/pairing/uninstall-backup; `sv-cli`                                                                                                     | —       |
| 1g    | Electron switched to the Rust service (embedded child process + service mode); Node service removed from the package                                                              | **1.0** |
| 2a    | Logic out of the renderer (§7) — may overlap with 1e–1g                                                                                                                           | 1.x     |
| 2b    | Tauri 2 shell: the OS-integration subset of the 37 IPC channels, tray, deep links, second instance, error report, i18n of main strings                                            | —       |
| 2c    | Installer: Tauri NSIS with the `installer.nsh` behaviour ported (stop service, carry daemon, run old uninstaller, move-aside on failure, locked-file diagnosis, uninstall backup) | —       |
| 2d    | Updater switch (§10), e2e on tauri-driver                                                                                                                                         | **2.0** |
| later | B: native UI brainstorm + spike                                                                                                                                                   | —       |

## 10. Upgrade path from Electron to Tauri (the risky seam)

- 1.x is still built by electron-builder (same app GUID, same install dir,
  same `latest.yml` feed, same `verifyUpdateCodeSignature` + `CN=SyncVault`),
  so 0.11 → 1.0 is an ordinary update.
- 2.0 changes installer technology. Plan: the last 1.x release ships a
  bridge in its updater: it downloads the 2.0 NSIS setup from the existing
  feed (`syncvault.mr-development.de/downloads`), verifies the Authenticode
  signature with the same CN rule, and runs it. The 2.0 setup detects the
  electron-builder install (`HKLM:\SOFTWARE\9374afa5*` InstallLocation, the
  uninstall key), runs its uninstaller with the 0.11.2 rules (≤3 tries, 1223
  not retried, move-aside on failure), and installs into the same
  `$INSTDIR`. Data dirs are untouched by both.
- From 2.0 on, updates use the Tauri updater (minisign signature) **plus** an
  Authenticode check with the `CN=SyncVault` rule, so the defence from the
  0.8.0 lesson is not weakened.

## 11. Decided by the owner

- Rebuild in Rust, motivated by stability, performance, installer size.
- Approach A first, B later as its own decision.
- Logic belongs in the service so B only replaces the UI.

## 12. Calls made by Claude (owner to check)

- Linux AppImage + deb stay supported.
- SQLite schema reused as is; Rust reads 0.11 databases directly; full
  migration chain ported.
- Versioning: 1.0 = Rust service under Electron; 2.0 = Tauri.
- Freeze fix ships first as 0.11.3.
- 7-Zip stays external.
- SCM service name `syncvault.exe` kept (grant SIDs survive).
- Dropped schema variants `ftp`/`sftp` and removed features stay removed.
- Monorepo: `rust/` workspace next to `packages/`.
- OpenAPI equality is semantic, not byte-equal: a normalising comparison
  (resolve `$ref`, canonical nullable/format spelling). At 1.0 the API may
  only grow (new endpoints, new optional fields); existing endpoints keep
  their shapes, so the black-box suite stays the reference.
- Linux: embedded mode only (as today), no systemd service. The 2.0 deb keeps
  the package name and data paths so it upgrades over the electron-builder
  deb; the Tauri Linux build gets its own e2e run on testbox.
- Update feed: `latest.yml` keeps serving the last 1.x (bridge) release
  indefinitely, so a 0.11 or early-1.x client always reaches 2.0 in two hops.
  Unattended updates of a hardened service stay in scope (the VM upgrade gate
  runs silent).

## 13. Left to the builder

Crate versions and exact module split; internal async design; how the
black-box suite starts each service; fixture generator design; order inside
a phase; whether `sv-api` and `sv-service` merge into one crate.
