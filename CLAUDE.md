# SyncVault — Claude Code Guide

## Product Intent — the three load-bearing words

Every design decision, every review, every trade-off must be measured
against these three properties in order of priority:

1. **Easy to use.** The target user is a prosumer / IT admin who already
   spends their day in a dozen tools. SyncVault is not supposed to be one
   of them. Features must be reachable in one or two clicks; defaults must
   be safe; the UI must never demand cron syntax or config-file archaeology
   from someone who just wants to back up their Documents folder.
   When a feature breaks this rule, simplify the feature — not the user.

2. **Performant.** Cold start under 1.5 s on a reasonable machine, page
   navigation under 100 ms between warm pages, sync throughput limited by
   disk not by the engine, installer under 150 MB. Performance is measured
   in CI via `scripts/check-bundle-size.mjs` and
   `packages/app/e2e/tests/05-performance.spec.ts`, with the baseline
   captured in `planung/audit-v0.1.9/welle-d-report.md`. Any regression
   that slips the gates belongs in the same PR that introduced it.

3. **Very stable.** This is a backup tool. Silent data loss is the worst
   possible outcome. Silent misbehaviour — a sync that reports success but
   didn't actually copy the file — is worse than a loud error. Every code
   path that touches the filesystem gets an integration test that checks
   the destination on disk, not just the status code. See the Welle E
   real-sync test pattern (`packages/app/e2e/tests/06-real-sync.spec.ts`
   through `16-simple-job-builder.spec.ts`) for examples. The
   **ENGINE-B1 post-mortem** below is the cautionary tale for what happens
   when an engine path is unit-tested but never real-sync tested.

Every PR description, review comment, and commit message should be
answerable against these three words. If a change doesn't improve at
least one and doesn't hurt the others, question whether it belongs.

## Project Overview

SyncVault is a Windows desktop application for file backup & synchronization.
Architecture: Windows Service (Node.js) + Electron/React GUI, communicating via REST/WebSocket on localhost:7432.
i18n: German (default), English, Italian, French, Spanish (1497 keys per locale;
it/fr/es add a `_many` plural form next to each of the 24 `_other` keys).

## Monorepo Structure

```
packages/
  core/      — Sync engine, database, models, photo-sync,
               structured-logger
  service/   — Fastify REST/WS API, CLI, email service,
               Windows Service host + pairing, shared Pino redact config
               (`logger-config.ts`)
  app/       — Electron main process + React UI
               (i18n: de, en, it, fr, es)
website/
  report-api/ — error-report receiver, standalone Node package (not a
                workspace), deployed to the VPS
```

## Commands

```bash
npm install              # Install all deps (no peer-deps flag needed — see below)
npm run dev              # Start dev mode for all packages
npm run build            # Build all packages
npm test                 # Run all tests (vitest) — 8582 tests
npm run test:core        # Run core package tests only
npm run test:service     # Run service package tests only
npm run test:app         # Run app package tests only
npm run coverage         # Run tests with coverage report
npm run lint             # ESLint check
npm run lint:fix         # ESLint auto-fix
npm run typecheck        # TypeScript type check (tsc -b)
npm run format           # Prettier format all files
npm run format:check     # Prettier check formatting
npm run check:bundle-size  # Gzip budget check against scripts/check-bundle-size.mjs

# Local CI (mirrors the disabled GitHub workflows — see scripts/ci/README.md)
npm run ci:local           # Full suite: ci + security + e2e (~5 min)
npm run ci:local:fast      # Skip build + e2e, inner loop (~1 min)
npm run ci:local:ci        # typecheck + lint + vitest + build + bundle-size
npm run ci:local:security  # npm audit (MODERATE+ in shipped deps) + (optional) semgrep
npm run ci:local:e2e       # Playwright e2e (133 Electron tests)

# Playwright e2e (from packages/app)
cd packages/app
npm run e2e              # Run all 133 Electron e2e tests
npm run e2e:ui           # Playwright UI mode (interactive)
npm run e2e:debug        # Step-through debug mode

# Rebuild core before running service/app vitest after changing core types
npm run build --workspace=@syncvault/core
```

**`@syncvault/core` is a dist-boundary dependency.** service + app
specs import the core from its compiled `dist/` directory, not from
`src/`. If you edit a Zod union or a type in
`packages/core/src/**/*.ts` and then run service/app tests without
rebuilding core first, the dependent specs will keep seeing the old
types — e.g. a step type you just removed from a discriminated union
will still pass Zod validation. Rebuild first, then run the specs.

**The packaged app has a SECOND dist boundary.** Electron loads
`packages/app/node_modules/@syncvault/{core,service}` — physical copies, not
the workspace symlink — and the renderer bundle is built by Vite, which
`npm run build` does NOT run (`packages/app`'s `build` script is only `tsc`;
Vite runs in `predist`). Before iterating on a single e2e spec after a
renderer or service change, run both:
`cd packages/app && npx vite build` and
`node packages/app/scripts/copy-workspace-deps.mjs`.
Skip them and the app runs the PREVIOUS build: a new UI element "doesn't
render" and a new route 404s, which reads as a bug in the feature rather than
a stale artifact. `npm run ci:local:e2e` does both (`scripts/ci/e2e.sh`), so
the full gate never exposes this.

## Native modules & Node ABI

Node 24.14.0+ required (engines floor; dev host currently runs Node 26 /
ABI 147). Electron 44.12.2 bundles its own Node at a different ABI (149).
Native modules compiled for one won't load in the other — `npm run
rebuild:electron` switches to Electron ABI, `npm rebuild better-sqlite3
keytar` switches back to host. The rebuild scripts derive the Electron
version from the installed package, so they never pin a stale version.

Full details + failure modes + post-install / post-dist cleanup
commands: **see [`docs/native-modules.md`](./docs/native-modules.md)**.

**A broken native module stops the build** (`scripts/native-modules.mjs`). The
0.10.2 Linux build logged "rebuild failed" for better-sqlite3 and packed an
AppImage without `better_sqlite3.node`. Now a failed `node-gyp rebuild` exits
`predist` non-zero, and the electron-builder `afterPack` hook refuses a package
whose `.node` files are missing, built for the other OS, or registered for the
build host's ABI instead of Electron's. Never turn either into a warning.
The same hook (`verifyPackedContents`) refuses any other `.node` file, C
sources / node-gyp intermediates, node-windows' `sudowin`/`elevate`, source
maps, `zod/src` and the renderer-only or dev-only packages in
`FORBIDDEN_PACKAGES` (review 2026-11-12: the asar shrank from 58.7 to 23.7 MB).
Renderer libraries (react, i18next, xyflow, cron-parser …) are app
`devDependencies` — Vite bundles them; a runtime `dependencies` entry must be
imported by main, service or core (`repo-tooling.spec.ts` checks it).

A plain `npm install` resolves (review 2026-11-12 #110). The one peer conflict
left, eslint-plugin-jsx-a11y 6.10.2 capping ESLint at ^9, is settled by the
root `overrides` entry `"eslint-plugin-jsx-a11y": { "eslint": "$eslint" }`;
`repo-tooling.spec.ts` checks every root eslint plugin against the installed
ESLint. History: `planung/audit-v0.1.9/INSTALL-NOTES.md`.

## Release build

Short form:

```bash
taskkill //F //IM SyncVault.exe && taskkill //F //IM electron.exe
node packages/app/scripts/prep-wincodesign.mjs
npm run clean --workspaces --if-present
npm run build --workspaces --if-present
cd packages/app && CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist
```

Outputs `SyncVault Setup <version>.exe` (+ `.blockmap`) + `.AppImage` +
`.deb` — no portable exe (owner decision, review 2026-11-12 #12/#113/#114). Windows builds MUST run on Windows — cross-
building from Linux ships ELF `.node` files and breaks at load. To
build (and **sign**) a Windows installer from a Linux host without a
Windows machine, use the `.win-build/` dockur harness (real Windows 11
VM, KVM) — see [`.win-build/README.md`](./.win-build/README.md). It is
distinct from `.win-test/`, which only _verifies_ a prebuilt installer.

**Release gate on Windows: `.win-test/upgrade-test.bat`** (0.10.0 base in
`.win-test/share/base/`; installs it with a running service, updates
silently, hardens, real-syncs, uninstalls). Run: copy the setup into
`.win-test/share/`, `sed 's/$/\r/' .win-test/upgrade-test.bat >
.win-test/share/run-test.bat`, copy `upgrade-checks.ps1` + `run-step.ps1`,
rsync to testbox, then `ssh testbox "tb-win run SyncVault ~/work/SyncVault/.win-test
--until <result file> --timeout <min>"`; `UPGRADE_VERDICT=` ends up in
`share/upgrade-result.txt`; restore the original `run-test.bat` afterwards.
The local VMs `syncvault-windows` / `syncvault-winbuild` and their disks were
deleted on 2026-12-22. `tb-win run` starts from a fresh copy of the golden disk
every time, so nothing persists between runs unless `--keep` is given (a kept
container is `tbwin-<name>`). `docker start` / `docker stop` below mean that one.
Second gate for installer changes: `.win-test/probe-blockers.ps1` (how to run
it is in its header) drives the interactive setup against one and then two
blocker processes and writes `BLOCKERS_VERDICT=` to
`share/blockers-result.txt`. It drives the NSIS dialogs with Win32 messages —
UI Automation sees no buttons there.
Third: `.win-test/probe-update-running.ps1` (base setup in `share/upd-base/`,
new in `share/upd-new/`) updates over a RUNNING app, then makes the old
uninstaller fail (deny-DELETE ACE) and checks the setup log
(`C:\Program Files\SyncVault.setup-log\setup.log`) and its diagnosis →
`UPDATE_VERDICT=`. Since 0.11.1 that R3 update SUCCEEDS (old version moved
aside; electron-builder's own "cannot be closed" box still shows first). The
moved copy keeps the deny ACE and outlives a VM restart: until it is gone the
next failing update refuses the move — both probes `takeown`/`icacls /reset` it
at start. Field "cannot be closed" WITHOUT a list = the old
uninstaller failed: ask for that log first.
Fourth: `.win-test/probe-old-uninstaller.ps1` (same `upd-base`/`upd-new`, plus
`share/uninstaller-1223.exe` built from `.win-test/stub/uninstaller-1223.nsi` with
the cached makensis) replaces the installed uninstaller by a stub that exits 1223
→ `OLDUNINST_VERDICT=`. On a domain controller electron-builder's uninstaller
asks `UAC_IsAdmin`, gets "no" while elevated and exits 1223 without touching a
file; a failed HKLM uninstaller now makes the setup `Rename` `$INSTDIR` to
`SyncVault.old-version` (one atomic move, put back by `.onInstFailed`, deleted
after `customInstall`). Never replace that with `RMDir /r "$INSTDIR"`: a
half-deleted install is the state the rename exists to avoid.
Since 0.11.2 the setup runs the old uninstaller itself first (`svPreRunOldUninstaller`,
end of `customCheckAppRunning`; ≤3 tries, 1223 never retried, copy in the admin-only
`$INSTDIR.old-uninstaller.exe`, never `$PLUGINSDIR`) and moves aside on failure, so
electron-builder's "cannot be closed" box then comes only from its uninstall loop
(move aside failed) or from `extractUsing7za` (`extractAppPackage.nsh:116`:
`CopyFiles` 7z-out → `$INSTDIR` failed 5×, #116). Log ending right after
`old uninstaller (HKCU) exit 0` = the extraction. Cancel there is `Quit`: no
`.onInstFailed`, the old version stays in `SyncVault.old-version`.
The field DC runs the setup at MEDIUM integrity with Administrators enabled
(`high integrity=False` in the diagnosis) — likely why its uninstaller exits 1223.
`installer.nsh` traps: a `Function` there is compiled before electron-builder
adds its plugin folder — no `${isUpdated}`/StdUtils in it ("Plugin not found",
only the Windows build sees it). nsExec runs the 32-bit PowerShell: `HKLM:\SOFTWARE`
there is WOW6432Node — read the registry via `RegistryKey.OpenBaseKey(…, Registry64)`.
`.win-build/stage.sh` packs `git archive HEAD` — commit first, or the build
runs the previous code. One VM at a time (host RAM): a VM that hangs with no
progress is usually host swap — stop it and rerun; give every wait loop a
`timeout`.
Gate result files mix UTF-16 output (NUL bytes): plain `grep` finds no
`VERDICT` — use `tr -d '\000' < share/<x>-result.txt | grep -a VERDICT`.
Waiters also watch for a stall: no growth of `share/*-result.txt` for 20 min
= hung VM (seen after `service install`) → `docker stop`, set the partial
result aside, `docker start` (the chain restarts from the top).
Rerun one probe only: write a temporary `share/run-test.bat` (CRLF) with just
that `powershell -File "\\host.lan\Data\probe-….ps1" <nul` line; a kept
VM keeps its state, so every probe must clean its own leftovers at start.
Build and VM-gate the release BRANCH before merge + tag (same tree): 0.10.3's
first VM build failed in afterPack, before anything was tagged or pushed.
A VM "hang" that ends as `Exited (137)` with `OOMKilled=false` was
systemd-oomd (`journalctl | grep oomd`). See the VM screen with
`docker exec tbwin-SyncVault sh -c '(echo "screendump /tmp/s.ppm"; sleep 2) | nc -q 1 localhost 7100'`
and `docker cp` it out. Stage artifacts in git-ignored `release/<ver>/`,
never the scratchpad (`/tmp` is a tmpfs, so it costs RAM).
Linux `npm run dist -- --linux` with `TMPDIR=release/<ver>/tmp`: fpm's tar fills the
tmpfs `/tmp` and the deb fails. Do not run `ci:local` under that `TMPDIR`: 2
`fetch-7zip` tests fail only there.
Field installer failures: InstallLocation is `HKLM:\SOFTWARE\9374afa5*`
(the electron-builder app GUID), not the Uninstall key. List processes with
`Get-CimInstance Win32_Process` (`ExecutablePath`, all sessions), not
`Get-Process … Path`. Files held open from outside:
`foreach($f in Get-ChildItem $dir -Recurse -File){ try{ ([IO.File]::Open($f.FullName,'Open','Read','None')).Close() } catch { "BUSY: $($f.FullName)" } }`.

**`website/site/` in this repo is NOT what is deployed.** The public site is
maintained directly on the VPS (`/opt/syncvault/site`, `rsync` target); the
repo copy lags several releases (0.6.2 in-repo while 0.10.0 was live). Never
rsync `website/site/` to prod — edit the server copy in place, backing it up
first. `download.html` hard-codes, per artifact: the link, the filename in
prose, the SHA-256 and the size in MB. A version-string `sed` leaves the
hashes pointing at the previous release. Deploy order: back up
`/opt/syncvault/site` → binaries + `SHA256SUMS.txt` → `sha256sum -c` on the
server → pages (links, prose, hashes, sizes, version badges on all five) →
`latest*.yml` LAST (they trigger auto-update). The binaries include
`SyncVault Setup <ver>.exe.blockmap`; keep every older `.blockmap` on the
server (differential updates diff against the installed version's).

Full runbook, verification commands, `gh release upload` gotchas:
**see [`docs/release-build.md`](./docs/release-build.md)** and
`planung/audit-v0.1.9/CODE-SIGNING.md`.

## CI — local-first (HARD RULE)

The GitHub Actions workflows are **intentionally disabled**: they live in
`.github/workflows-disabled/`, where GitHub does not discover them. They had been silently red on master for
weeks due to an ABI / libsecret drift that we chose to sidestep by
moving the gate local. The decision stands until explicitly
reversed.

**Do not under any circumstances:**

- move a workflow back to `.github/workflows/` or enable one without
  explicit user approval
- push to `master` or a PR branch as a way to "trigger CI" — there
  is no CI to trigger, and a push is a shared-state change that
  still costs blast radius (deploys, notifications, artifacts)
- suggest "let's see what CI says" as a validation strategy
- commit or push workflow YAML changes meant to un-disable a job
- restart a canceled remote run, or rerun a failed one
- treat dependabot's own passing checkmark as evidence of repo
  health — dependabot only runs its own mini-suite and was the
  exact reason we missed the master-red state for weeks

**Instead, always:**

- run `npm run ci:local` before every commit that touches code,
  tests, or build config
- run `npm run ci:local:fast` as the inner loop (skips build + e2e,
  ~1 min)
- re-run the relevant leg (`ci:local:ci`, `ci:local:security`,
  `ci:local:e2e`) when fixing a specific failure — full suite
  only once at the end
- before any release build / tag / installer step, run the full
  `npm run ci:local` and require every job green

The authoritative pre-merge / pre-release gate is `npm run ci:local`.
See `scripts/ci/README.md` for the full reference, env overrides,
and optional tooling; `scripts/ci/*.sh` contains the implementations.
The bundled `all.sh` prints a per-job and final summary; exit code
is 0 iff every non-optional step passed.

**`lint-staged` + Windows Git CRLF footgun.** If `git commit`
fails with `fatal: Needed a single revision` from lint-staged's
`git stash create`, set `git config --local core.safecrlf false`.
The CRLF warning text Git writes to stderr contaminates
lint-staged's call to `git rev-parse --short` — the warning
strings get interpreted as revisions and rev-parse fails. The
config is repo-local (does not modify global git state). Do NOT
use `--no-verify` to bypass; that also skips prettier/eslint and
leaves formatting drift in the commit.

**Never commit while subagents edit the working tree:** lint-staged stashes
and restores unstaged changes and can clobber their in-progress edits. Let
them finish (or isolate them), then commit per area.

**Background Bash tasks — do not pipe through `tail`.** When running
`npm run ci:local` (or any long command) in the background, write to
a plain log file and poll it, or use the `Monitor` tool. Running
`npm run ci:local 2>&1 | tail -15 > out.log &` looks reasonable but
`tail` buffers until EOF, so `out.log` stays 0 bytes for the entire
run and you can't see progress — and worse, you miss early errors
while confidently telling the user "CI is running green". Only add
`tail` when you genuinely only care about the final N lines AND do
not need progress visibility.

**If you genuinely need remote CI again** (e.g. to accept PRs from
external contributors who can't run the local suite), raise it with
the user first. The re-enable commands are documented in
`scripts/ci/README.md` at the bottom.

## Spec Documents

- `planung/konzept.md` — Product concept, architecture, data model, UI design
- `planung/roadmap.md` — 9 phases (0–8) with detailed tasks
- `planung/code-quality.md` — SDD, test coverage, clean code, ARIA/A11y guidelines
- `planung/audit-v0.1.9/README.md` — security + perf audit summary (2026-04-10)
- `planung/audit-v0.1.9/phase-1-2-plan.md` — 21 task implementation plan
- `planung/audit-v0.1.9/phase-3-backlog.md` — deferred items for v0.2.1+
- `planung/audit-v0.1.9/E2E-SETUP.md` — Playwright runbook
- `planung/audit-v0.1.9/CODE-SIGNING.md` — signing / release runbook
- `planung/audit-v0.1.9/INSTALL-NOTES.md` — why installs once needed a peer-deps flag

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

**Two harness traps that make a test pass regardless of the code:**

- **`vi.stubGlobal('window', {...})` breaks every testing-library query.**
  It replaces jsdom's window with a plain object, dropping `document`
  (`Expected container to be an Element … got undefined`). Stub the bridge
  instead: `vi.stubGlobal('syncvault', { dialog: {...} })`.
- **`render(<X/>, { wrapper })` + `rerender` REMOUNTS the subtree.** The
  wrapper is re-applied, React unmounts, and state starts fresh — so a test
  asserting that a prop change clears stale state passes even when the
  component never clears anything. When the test is about a prop change,
  render the provider tree inline and rerender that same tree.
- **Component specs that stub `window.syncvault` never see a missing preload
  method.** `preload.spec.ts` checks every `service.*` method against its IPC
  channel and against `types/preload.d.ts`; extend it with any new bridge.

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

- Winston for production logging to `%APPDATA%\@syncvault\app\logs\` (embedded) or `%ProgramData%\SyncVault\logs\` (service)
- Structured logs with context (jobId, runId, filePath)
- Log levels: debug, info, warn, error
- Pino in the Fastify dev service (`packages/service/src/start.ts`) with
  redact config that scrubs `authorization`, `password`, `apiKey`, `*Key`,
  `privateKey`, query `token`, etc. Do NOT log request bodies at `info` or
  above without adding new redact paths first.

### Stability hard rules (ENGINE-B1 lesson)

- **A workflow run has a `runs` row (0.10.4).** It carries `workflow_id`
  (no FK; deleted only via `WorkflowRepository.delete`). Workflows send no
  `job:*` events and end with `workflow:finished`, emitted after the row is
  final. Regression guards: `workflow runs in the run history (0.10.4)` and
  `20-backup-run-history.spec.ts`. A copy / move / destination step that
  replaces a file moves the old one to the undo trash first (executor option
  `undoDir`, same `undo-backup-moved` / `-restored` events as the sync engine,
  rows on the workflow's run; deleting the workflow removes its trash files).
  Guards: `workflow-executor.hardening.spec.ts` "#46", `undo-wiring.spec.ts`.
- **Mirror safety (review 2026-10-04, all reproduced as green runs that
  lost data).** A job whose source and destination are equal or nested is
  refused at save time (400 `nested-sync-roots`) AND at run time
  (`assertSyncRootsDisjoint`, canonical paths — links followed): with the
  source inside the destination, a mirror deleted the source as an
  "orphan". A path the size filter drops on EITHER side is skipped on BOTH.
  An empty source never empties the destination (`withheldDeletes`, run
  ends as Warning). Two-way copies carry `expectedTarget` and are skipped
  when the target changed after the scan. Undo rows are written per file
  the moment it lands in the trash (`undo-backup-moved`), and temp files
  are `datasync`ed before the rename. Regression guards:
  `root-overlap.spec.ts`, `engine-review.spec.ts`, `mirror-safety.spec.ts`.
- **`SyncAction.direction` is load-bearing.** Every `SyncAction` with
  `type: 'copy'` carries a `direction: 'forward' | 'reverse'` field
  (default `'forward'`). The `SyncExecutor` honours it to pick the
  read root vs the write root — `reverse` actions read from
  `destRoot/<rel>` and write to `sourceRoot/<rel>`. If you ever touch
  the executor's copy loop, do not re-introduce the
  `sourceRoot → destRoot` hard-code that pre-v0.2.1 had. See the
  new unit tests under
  `packages/core/src/sync-engine/sync-executor.spec.ts` in the
  `reverse-direction actions (ENGINE-B1)` describe block, plus
  `07-sync-modes.spec.ts` E1.3 / E1.5 for the real-sync regressions.
- **`SyncExecutor.execute()` must honour `signal?.aborted` in both
  the copy AND delete loops.** v0.2.3 added `AbortSignal` support
  (STABILITY-H1 fix). The service's `cancelJob`, `stop`, the
  `runShutdownJobsWithDeadline` path, and Electron's `before-quit`
  handler all depend on the executor exiting at file boundaries
  instead of running the plan to completion. Removing the
  `if (signal?.aborted)` checks re-introduces the
  "10-minute-cancel-on-a-10k-file-plan" bug. Regression guards:
  `sync-executor.spec.ts` `AbortSignal (STABILITY-H1)` describe block.
- **No file-change trigger on a network share (review C1/D1).** The
  scheduler never watches a UNC folder or a local link onto one
  (`networkWatchRoot`, link walk `linkLeadsOntoShare`, no realpath). Job
  POST/PUT and workflow POST/PATCH refuse such a trigger with 400
  `watch-on-network-share` (only when triggers or folders change — a legacy
  entry stays renamable); `job add` with a UNC `--source` needs `--cron`; the
  builder disables "Automatisch" for a share source. A stored one becomes ONE
  failed run `WATCH_ON_NETWORK_SHARE` per entry and process. Guards:
  `watch-on-share-routes.spec.ts`, `sync-engine-service.watch-on-share.spec.ts`.
- **Real-sync e2e tests are non-negotiable.** Unit-tested primitives
  are not enough for sync code paths. Every new sync-engine branch
  (new mode, new filter, new conflict strategy, new adapter) gets a
  Playwright test that creates two real tmp dirs, runs the job via
  UI click, and asserts against the destination filesystem. The
  helper in `packages/app/e2e/helpers/real-sync-helper.ts` factors
  out the tmp-dir + launch + create-job + click-Start dance so the
  cost is ~10 lines per new test.
- **Before-quit must stop the sync engine.** The Electron main
  `before-quit` handler calls `embeddedServer.syncEngine.stop()`
  _before_ `embeddedServer.close()`. Without this, the cron
  scheduler + chokidar watchers keep the Node event loop alive and
  every real-service e2e test hangs on `app.close()`. Don't remove.
- **`packages/service/src/test-helpers.ts` `applyTestAllowlist` allows only
  the temp dir (as reported and resolved) plus `path.resolve('/tmp')`** — so
  synthetic paths like `/tmp/src` (which `path.resolve` maps to
  `<cwd-drive>:\tmp\src` on Windows) pass on any drive, while the allowlist
  stays meaningful (TST-5: it used to push `/`, which switched the allowlist
  off in every service spec). A spec that needs another synthetic root
  passes it as `extraRoots`. Never hard-code a drive letter: before v0.3.0 a
  literal `C:\\` silently broke four dedup/cancel/resume tests on hosts
  with the repo outside C: (`executeSync` catches the `PathNotAllowedError`
  and drops the job from `runningJobs` synchronously).
- **Canonical paths for filesystem ops in API routes (audit A-1).**
  Any route that accepts client-supplied paths MUST capture the
  canonical return value of `resolveSafePath(p, { allowedRoots })`
  up-front AND use that canonical value for every downstream fs op
  (`fs.copyFile`, `fs.mkdir`, `fs.rename`). Using the raw client
  input after validation re-opens the SEC-M4 symlink race — an
  attacker with local FS write can plant a symlink between
  pre-flight and operation. Reference: the execute route in `photo-routes.ts`
  (`resolved[]` carries `{from, to, safeFrom, safeTo}`). Re-validate
  after `mkdir(..., {recursive:true})` in particular — that call
  can resolve through a freshly-planted symlink.
- **Undo restore refuses 409 when `action='delete'` + target exists.**
  `POST /api/undo/:id/restore` checks `fs.access(item.originalPath)`
  before rename for `action='delete'` undos — if the user recreated
  a file there since the deletion, we return
  `{ error, code: 'target-exists' }` instead of silently clobbering.
  The check is only the fast path: the write itself is exclusive (`link`,
  else `copyFile` with `COPYFILE_EXCL`), so a file that appears after the
  check is a 409 too (review 2026-11-12 #154).
  `action='overwrite'` undos DO overwrite (rolling back the sync
  overwrite is the entire point). EXDEV fallback: `copyFile` success
  is considered a successful restore; `unlink` of the backup is
  best-effort (orphaned backup file is fine, lost original isn't).
- **Startup sweep of orphan `status='running'` runs.**
  `SyncEngineService.start()` calls
  `repos.runs.sweepOrphanRunningRuns()` which flips every stale
  `running` row to `error`. Without this, a `taskkill` / crash /
  power loss leaves rows stuck in `running` forever — the Dashboard
  shows a ghost active job and `GET /api/runs` returns non-
  terminating runs. When adding new terminal statuses or changing
  `RunStatus`, update the sweep SQL.
- **Database lifecycle (review 2026-11-12 #99/#194/#96/#37/#15).**
  `createDatabase` runs `quick_check` on a file DB before any migration and
  throws `DatabaseCorruptError` (DB_CORRUPT) or, for a schema above
  `LATEST_SCHEMA_VERSION`, `DatabaseTooNewError` — never writing, moving or
  deleting the file; the app then offers the newest snapshot through the
  ordinary restore. A config restore takes `backup_artifacts`,
  `undo_items` and the passwords of `network_shares` (`secret_blob` +
  `secret_scope` + user, per `unc_key` the live DB knows — review D4) from the
  LIVE database, never the snapshot — and only onto a restored row whose
  `unc_root` equals the live one case-insensitively; a row whose `unc_key` is
  not `parseUncPath(unc_root).key` is dropped (review S1). The history prune
  (`pruneHistoryChunk`, setting `historyRetentionDays`) names the finished
  statuses explicitly: a new `RunStatus` is decided there too, like the
  orphan sweep. A pause lifts itself 24 h after `runs.paused_at`.
- **A workflow step with several incoming edges runs ONCE, after all
  of them resolve.** `WorkflowExecutor` counts each step's incoming
  edges (`buildJoinState`) and `resolveOutgoingEdges` decrements that
  counter synchronously, starting the step only when it reaches zero
  with at least one satisfied edge. Do NOT go back to "start the
  successor as soon as a predecessor finishes, de-duplicating against
  steps that already finished": a Sicherung over two folders is
  `source-1 → backup`, `source-2 → backup`, and under the old rule
  BOTH sources started the `backup` step concurrently. The two runs
  raced for one artifact name and the survivor had been handed only
  the files of whichever source finished first — a GREEN run whose
  archive was missing half the user's data. A step that settles with
  no satisfied edge must still resolve its own outgoing edges, or the
  subgraph below it waits forever. Regression guards:
  `workflow-executor.spec.ts` `multi-predecessor join` describe block
  and `17-backup-action.spec.ts` (both two-source cases).
- **Retention only ever deletes ledger-recorded artifacts.** The
  `retention` workflow step reads `backup_artifacts` and runs every
  candidate past the five guards in
  `core/src/workflow/operations/retention.ts` (row exists, path inside
  the recorded `dest_dir`, basename matches the recorded `name_prefix`,
  older than the newest `keepCount`, still present with the recorded
  kind). Never replace this with a filename glob: a glob deletes a
  stranger's file that happens to share the prefix. The ledger row is
  removed only AFTER the deletion succeeded. Without a
  `BackupArtifactRepository` the step deletes nothing and warns —
  deleting without bookkeeping is the one failure mode a backup tool
  must not have. "Newest" is the RECORDING order (ledger `rowid`, `seq`),
  never wall-clock `created_at`: after a clock set back, every run deleted
  the previous run's backup (review 2026-11-12 #65). Regression guards:
  `retention.spec.ts` (one test per guard) and `17-backup-action.spec.ts`
  ("never touches a stranger file").
- **`retention` must never fail its step.** `WorkflowExecutor.execute`
  computes success as `results.every(r => r.success)`, so a blocked
  deletion would report a _successful backup_ as a failed run. Guard
  violations and delete errors go out as `step:log` warnings/errors and
  the step still returns success.
- **Unbounded Sicherungen are shown, never fixed silently (field feedback
  2026-12).** A `backup` step that no retention with keepCount ≥ 1 limits
  (same folder, or a retention without folder) warns on the job card, in the
  builder (keepCount 0) and in the pipeline editor
  (`renderer/utils/backup-retention.ts`). The fix (keep `DEFAULT_KEEP_COUNT`,
  the builder default) runs only on the user's click, on the card after a
  confirmation — setting a keepCount on its own would delete user backups.
  Guards: `backup-retention.spec.ts`, `JobCard.retention.spec.tsx`,
  `PipelineEditorPage.retention.spec.tsx`.
- **Reduced motion stops animations; it never shortens endless loops.**
  Under `prefers-reduced-motion: reduce`, `tokens.css` sets
  `animation: none !important`. Shortening to `animation-duration: 0.01ms`
  while `iteration-count` stays `infinite` restarts the loop every frame — a
  strobe (the "nervous" purple running dot, RDP reports reduced motion). The
  running dot has exactly one animation (`sv-status-breathe`, opacity only).
  Regression guards: `styles/motion.spec.ts`, `21-live-card.spec.ts`.
- **Speed is display-only; `throughput_bytes` is the only stored value; maths lives in `core/models/transfer-speed.ts`.**
  Regression guards: `transfer-speed.spec.ts`, `live-transfer.spec.ts`,
  `23-transfer-speed.spec.ts`.
- **No silent archive-format fallback.** `packFiles` rejects `'7z'`
  outright (`PACK_FORMAT_UNSUPPORTED`) and `createBackup` throws
  `SevenZipNotFoundError` when no binary is found. Before v0.9 a `.7z`
  request silently produced a ZIP. Never restore a fallback to "fix"
  a missing binary.
- **A packed Sicherung is written only when the destination's bytes hash
  right (0.10.4 §C).** The archive is built in a private per-run folder
  (`SyncVault-*` below the work folder `backup_staging_dir`; default
  `C:\temp` / `/tmp`, service mode `<data dir>\staging`), copied into
  `<dest>/<name>.tmp/` by `copyVerified` (hash while writing, `datasync`,
  re-open + re-hash), and only then `moveIntoPlace`d; the ledger row carries
  that `sha256`. A mismatch is `BACKUP_VERIFY_MISMATCH`: nothing recorded,
  retention not run. The free-space reservation (7-Zip's per-append rewrite
  and concurrent builds included) runs before ANY write. The private
  folder is locked down before anything is written into it (Windows: grant
  by SID, THEN `/inheritance:r`, both `/L`, never `/T`; owner checked before
  and after; POSIX `0700`) and is swept only by its `private-staging` marker.
  The stored folder goes only through `PUT /api/settings/backup-staging`
  (UNC, denylist and job folders refused) and is re-validated on every run.
  Regression guards: `backup-staging.spec.ts`, `backup-staging-dir.spec.ts`,
  `backup-private-staging.spec.ts`, `workflow-executor.staging.spec.ts`,
  `backup-staging-routes.spec.ts`, `22-backup-staging.spec.ts`.
- **An unpacked Sicherung reserves its bytes on the DESTINATION first (field
  feedback 2026-12: a daily 130 GB run folder filled a NAS).** Before the run
  folder exists, `reserveDestinationSpace` compares the pre-flight source
  bytes with `statfs` of the destination (shared per-folder reservation map
  with the work folder) and throws `BACKUP_DEST_NO_SPACE` (not retried): nothing
  written, nothing recorded, retention not run. Space retention would free is
  never counted. A volume whose `statfs` fails is not refused (ENOSPC then
  fails the copy loudly). Guard: `workflow-executor.dest-space.spec.ts`.
- **Failed runs go to the Windows Application event log** (source `SyncVault`,
  id 1001 job / 1002 workflow; `service/src/services/event-log.ts`, attached in
  `createServer`, so app and service mode). Status error only — no warnings, no
  cancels; one entry per run, burst-capped, fire-and-forget with a timeout,
  never throwing. Constant script, message and id via env vars. The source is
  registered by the setup (`customInstall`; removed on a real uninstall only)
  and by `service install`; unregistered = skipped, said once at debug.
- **Every workflow step `config` schema is `.strict()`.** An extra key
  is not stripped — it is a 400 for the whole workflow. Any code that
  BUILDS a step config (today: `simple-job-mapping.ts`) needs a test
  that parses its output with the real `WorkflowStepSchema`, not a
  shape assertion. A stray `type: 'local'` in the `source` step config
  made every workflow the simple builder produced unsavable, and every
  existing unit test was happy with it. Regression guard:
  `simple-job-mapping.spec.ts` "passes the real service schema".

- **The allowlist is reachable from the UI, and `PUT` replaces the whole
  list.** `Settings › Ordner & Zugriff` (`AllowedRootsSettings.tsx`) and the
  `FolderAccessNotice` under every folder field in the job builder, and the
  CLI's `syncvault allow|disallow` (WP5b), are the only way a user can grant a
  folder outside `~/Documents` & co. Two rules hold them together: (a) any
  caller of `saveAllowedRoots` (and the CLI) MUST send the
  full effective list — `GET` answers with the computed defaults while
  nothing is stored and the first `PUT` freezes whatever it receives, so a
  delta silently revokes Documents and Desktop; (b) the renderer must never
  decide allowlist membership itself — it asks
  `POST /api/settings/allowed-roots/check`, which calls `resolveSafePath`
  twice and returns `allowed` / `not-allowed` / `denied`. A second copy of
  the containment logic (case folding, symlink deref, drive letters) in the
  UI would drift from the engine's answer. `denied` exists so the UI does
  not offer a "grant" button for a path the OS denylist refuses regardless —
  the `PUT` rejects such a root with 400 for the same reason. Regression
  guards: `path-policy-routes.spec.ts`, `AllowedRootsSettings.spec.tsx`,
  `FolderAccessNotice.spec.tsx`, `cli-allow.spec.ts` and
  `18-allowed-roots.spec.ts` (grants from the UI, then asserts the file really
  lands in the destination). A folder picked in the folder dialog is granted
  on the spot (`autoGrant` — the pick is the consent); a typed path never is,
  and keeps the grant button. A folder on an unregistered share (`hint:
'register-share'`) gets "Freigabe einrichten" (the `NetworkShareForm`,
  prefilled with `\\server\share`), never drive-letter advice — the service
  does not see the user's mapped drives (WP10 10c).

### Windows Service mode — hard rules (review 2026-10-03)

The 0.10.0 installer could not update over a running service, and the
service died on every start after the first. Fixing that turned into a full
review (`planung/review-2026-10-03/findings.md`). These hold it together:

- **The installer stops the service itself** (`customCheckAppRunning` in
  `packages/app/build/installer.nsh`). electron-builder's stock check kills
  every process under `$INSTDIR`; winsw and the SCM restart them, so it never
  finishes. The old uninstaller deletes `resources\daemon`; the folder is
  carried in an admin-only sibling of `$INSTDIR` (never `$PLUGINSDIR`, the
  user's `%TEMP%`) and the service restarts if it was running — also on
  every abort path (Cancel, give-up, `.onInstFailed`). An update does NOT
  switch the service account (see next rule). `repo-tooling.spec.ts` compiles the real `installer.nsh`
  with the cached Linux `makensis -WX` — an NSIS error otherwise shows up only
  in a Windows build. Processes under `$INSTDIR` are found by our own
  `svFindProcess`, never electron-builder's `FIND_PROCESS`: that one asks
  `(…).Count -gt 0`, and in Windows PowerShell 5.1 a SINGLE CimInstance has no
  Count, so one leftover process read as "not running". The same query writes
  the list the "cannot be closed" dialog shows, and the dialog follows a check,
  never a kill. Before the old uninstaller runs, `svFindLockedFiles` names files
  in `$INSTDIR` that a program OUTSIDE it holds open without delete sharing:
  electron-builder's own uninstall loop otherwise shows the SAME "cannot be
  closed" text with no list and then fails with "Failed to uninstall old
  application files: 2" (0.10.2 in the field, probe run C). No `Add-Type` /
  Restart Manager in the installer: it would compile and load code in the
  elevating user's `%TEMP%` (SEC-9).
- **The setup's service option is for FRESH installs only (WP8).** A page after
  the folder choice ("Als Windows-Dienst einrichten (empfohlen für Server)",
  checked on Windows Server: `ProductOptions\ProductType` ≠ `WinNT`) runs
  `service install --migrate-desktop-jobs-if-present` last in `customInstall`
  (stdin `nul`, output `$INSTDIR.setup-log\service-install.log`; exit ≠ 0 →
  a box, the install stays; the call runs without the user's `NODE_OPTIONS`,
  `NODE_PATH` and `SYNCVAULT_DATA_DIR` / `_TOKEN` / `_CLIENT_ID` /
  `_TRUST_DATA_DIR`, round 2 R4). Silent: only `/SERVICE=1`, no OS default. Over an
  existing installation (`isUpdated`, the exe in `$INSTDIR`, InstallLocation)
  or a registered service it is neither offered nor run — decided in
  `customInit` (.onInit) before files land. Without a service the app shows
  "Sicherungen laufen nur, solange SyncVault geöffnet ist" (Windows only,
  hidden per session). Guards: `repo-tooling.spec.ts` "service option on a
  fresh install (WP8)", `EmbeddedModeNotice.spec.tsx`, `34-embedded-mode-notice.spec.ts`.
- **Service account: `NT SERVICE\syncvault.exe` for new installs, opt-in for
  existing ones.** `service install` switches a fresh service; an update
  leaves an existing one on LocalSystem (owner decision 2026-10-03), and the
  app offers "Dienst härten". `service reconfigure` prepares first (data dir
  created/locked atomically, repaired BEFORE the DB is read, admin-grantable
  folders granted) and switches LAST — and refuses (exit 3) while any job
  folder needs its owner's grant, lies on a network share NOT registered with
  user and password, or does not exist (`--force` overrides). A folder below
  a registered share with credentials is ready (10d, `networkShares`): reached
  as that user, never granted (`vetFolderForGrant` → `network-share`) and
  never probed — the elevated CLI cannot read the service's DPAPI password;
  the admin is pointed to "Verbindung testen". The app's "Dienst härten"
  list shows it as `network-share` (not blocking). A share whose password was
  protected under another account (`secret_scope` ≠ the service SID, or
  unknown) is `sharePasswordAgain` / `network-share-password`: named ("enter
  the password again after hardening"), NOT blocking, never re-protected
  across accounts (review A4). A failed switch returns to the previous state; a
  fresh install never falls back to LocalSystem automatically (that would be
  a downgrade anyone squatting port 7432 could force). The virtual account
  can change nothing about its own permissions: at runtime it only VERIFIES
  its data dir (`verifyPreparedDataDir`). winsw logs go to the data dir
  (`logs\winsw`) — the account must never be able to write the wrapper
  folder an administrator executes from.
- **The data dir's ancestors are vetted before any privileged ACL write**
  (review 2026-11-12 #62): `vetDataDirAncestors` (the `vetFolderForGrant`
  chain rule, from the parent up) runs in `reconfigure` before the dir is
  created or locked, in `service install` for an explicit
  `SYNCVAULT_DATA_DIR`, and in service-main (LocalSystem, explicit dir only;
  `SYNCVAULT_TRUST_DATA_DIR=1` skips it). An ancestor whose ACL cannot be read
  (Get-Acl timeout under load) is refused as `security-unreadable` ("could not
  read the permissions … try again"), never reported as `user-owned`. Every
  security read (CLI and service-main) allows 90 s and retries a timeout once
  (`readAclReportRetrying`); every caller turns a still-null read into
  `security-unreadable` / `SecurityUnreadableError` with folder and cause, never
  "not owned" (`vetFolderForGrant` → readiness `unchecked`, winsw log/daemon
  checks, admin-only and pairing folders, import strangers — an unreadable
  pairing entry is neither trusted nor deleted). A MISSING ancestor is refused
  (`missing`) unless the nearest existing one lets no unprivileged SID create
  entries (0x2/0x4, container-inheriting ACEs included); every existing
  ancestor must be its own realpath. `reconfigure` re-vets the chain
  (`requireExisting`) before each privileged write on the data dir.
- **icacls:** never `/T` on a command that grants `(OI)(CI)` — on a file the
  grant fails after `/inheritance:r` already stripped it (the empty DACL that
  killed 0.10.0). Every walk and grant carries `/L`. A data dir that is, sits
  below, or contains a link is refused; its owner is checked after EVERY
  `mkdir`.
- **Elevated grants never cross a privilege boundary.** `vetFolderForGrant`
  refuses a folder unless it and every ancestor are owned by SYSTEM /
  Administrators / TrustedInstaller and no one else may delete, re-own or
  re-permission them. User-owned folders are granted by their owner, from the
  app, without UAC. Nothing is granted silently or preselected: folders come
  from API-written jobs, so the app lists them and grants what the user
  ticks. The access probe (`probeAccess`) lists the folder and creates a
  probe file — `fs.access` ignores ACLs on Windows.
- **A job folder's right follows its role** (field feedback 2026-12 #8):
  `folderRights` + `rightFor` (`service/src/folder-rights.ts`, the ONE table —
  CLI `grant`/`reconfigure` and the app all use it) give `(OI)(CI)RX` to a
  folder every job only reads (backup / `sync-one` source, workflow `source`
  without move/delete), Modify to anything written, to a folder with a written
  folder BELOW it (children inherit, review B2) and to one no job uses —
  unsure means Modify. BOTH rights are an additive `/grant`, never `/grant:r`
  (review B1: it stripped a Modify a photo / config-backup destination needed),
  so least privilege holds for new grants only: a folder granted Modify before
  keeps it. The app's `service:grant` carries `{ path, needsWrite }` from the
  folder notice and grants max(role, need) (elevated: `service grant
--modify`). `--read-only` is refused on a written folder. `/remove:g` revokes
  both. Data dir and staging lock keep Modify. Regression guards:
  `folder-rights.spec.ts`, `windows-acl.spec.ts`, cli.spec `right by role`,
  `service-folder-access.spec.ts` `grantRightOf`.
- **The uninstall backup never touches the Desktop (#115).** A real uninstall
  runs `syncvault service uninstall-backup` (`uninstall-backup.ts`): every DB
  is copied, scrubbed like a config snapshot, into the admin-only
  `%ProgramData%\SyncVault-backup\<timestamp>` (both folders through
  `prepareAdminOnlyDir`), and the dialog names it. No raw `CopyFiles` of a DB
  in `installer.nsh`. A failed backup makes the purge ask (silent: keep).
- **PowerShell run with privileges:** values go in as environment variables
  or through `psSingleQuoted` (five quote characters, not one). Never
  `replace(/'/g, "''")`.
- **Pairing.** A standard user's app controls the service only with its own
  client token (`/api/auth/clients`, stored as a hash, revocable), minted by
  the elevated `syncvault service pair` and handed over in admin-only
  `%ProgramData%\SyncVault-pairing\<SID>.json` — never a user-chosen path.
  Before sending ANY token, app and CLI verify the listener with the HMAC
  challenge (`/auth/challenge`); only the verdict `verified` releases it,
  `/health` is never sent a credential, and the app re-verifies after every
  lost connection (and at least every 15 s). REST and WebSocket share
  `authenticateToken`; revoking a client closes its open sockets. Pairing
  delegates control of the WHOLE service — the UI and CLI say so. So the
  unsaved share test lets a paired user probe SMB reachability and credentials
  from the service host — accepted (round 2, R3): credentials mandatory, 10/min. With the
  service registered, the app never starts its own embedded server.
  **No pairing while the service runs as LocalSystem** (review 2026-11-12
  #1): a paired client would hold SYSTEM rights (an allowlisted
  `C:\Users\<Admin>` suffices). `POST /api/auth/clients` answers 409
  `harden-first`, `service pair` exits 7 (also on an unreadable account: 1),
  and the app offers "Jetzt härten" right in the pairing notice. An
  EXISTING client token does not authenticate either (`clientTokensSuspended`):
  REST and the `/ws` upgrade answer 401 `harden-first`; only the master token
  works, so revoking stays allowed. The app reads `serviceAccount` from
  `/health` and stays `needs-pairing` (stored token kept) until the service is
  hardened. The photo copy writes an exclusive temp file and places only that
  temp NAME, after lstat proves it is still the file its handle wrote — never
  a realpath-derived path (`routes/verified-copy.ts`).
  The hand-over file is trusted only when owned by SYSTEM/Administrators —
  owner and content read through ONE handle (`ownedFileReadScript`), never a
  check followed by a read by path. `verifiedServiceToken` runs one
  verification at a time, drops a result that started before a disconnect,
  and releases the token ONLY on `verified` — no grace on `unreachable`
  (a squatter on a restarting service's port answers 429).
- **The app keeps trying to reach the service.** `service-link-supervisor.ts`
  retries while the link is `unreachable` / `needs-pairing` (an app that
  autostarts before the service must not stay unauthenticated) and pushes
  `service:link-changed`; components use `useServiceLink`, never a one-shot
  `getLink`. In service mode config restore is refused (`service-mode` —
  it would overwrite a per-user DB nothing uses) and the quit confirmation
  is skipped (quitting the app does not stop the service's syncs).
- **"Running" in the SCM is not "started".** winsw is up long before
  `service-main` is; install/reconfigure count as successful only after
  `/health` answers `mode: 'service'` and still answers after a stability
  window. Rollback returns to the account read BEFORE the change and
  restores the winsw XML; every rollback failure is printed. winsw does not
  create its `<logpath>` — the folder is created (one level at a time,
  link + owner checked) before every start. `service install` exits 10 =
  running but incomplete (migration, folder list, owner grants), 11 =
  registered but not running (review B3); the setup shows one message per
  code and for any other asks `Get-Service` — "runs" never from `sc query`.
  Its migration reports failures, never exits (B5), and takes over the app's
  EFFECTIVE allowlist for the migrated folders (computed defaults of the app
  user's home, B4). The setup offers / applies the PATH entry only for an
  `$INSTDIR` below Program Files (`svInstDirTrusted`, D6).
- **NSIS `nsExec::ExecToStack` mixes stderr into the output**, where Windows
  PowerShell writes `#< CLIXML` progress records — never parse a value from
  it. Pass inputs via env vars, judge by exit code (`nsExec::Exec`).
- **In service mode the default allowlist is empty** (it resolves against the
  service profile): every job folder must be granted
  (`syncvault allow`, i.e. `PUT /api/settings/allowed-roots`; NTFS rights
  separately via `service grant`) before a sync runs — a VM job "doing
  nothing" is this. `GET` says `stored: true|false` beside `data`.
- **`service install` and the desktop app (WP7).** It refuses while the app
  answers on 7432 (never kills it; `--force` does not override). With
  `--migrate-desktop-jobs[=<db>]` (or "y" at the TTY prompt) the app DB is read
  BEFORE any change, as an in-memory image (no `-wal`/`-shm` beside it — never
  written), and its jobs/workflows go through the service API after the
  identity check (`importEntries`, the one mapping `import` uses); its stored
  allowlist is merged (full-list PUT), folders are checked and granted via
  `assessAndGrantFolders` (reconfigure's phase 2). Then the installing user
  (`whoami`) is paired via `pairUser` — never as LocalSystem; a failed pairing
  never fails the install, a failed migration entry exits 1 after the summary.
  An explicit `--migrate-desktop-jobs=<db>` that is not the installing user's
  own app DB (`getAppDbPath()`, canonical) is FOREIGN (round 2, R1): jobs and
  workflows only, imported SWITCHED OFF (T1), its roots never effective; its
  allowlist entries, job folders, entries to switch on and NTFS grants are
  listed and applied only after an interactive "y" (`foreignMigrationStep`;
  switched on before the grants), else named as not done, exit 10. Names and
  paths from a DB/API are printed via `cli/safe-text.ts` `shown` (S3); a
  listed item with a control/bidi character is refused, never applied. A DB
  on a network path (UNC, a link onto a share, a mapped drive: drive root
  resolved first, T3) is refused unread; a foreign DB is read ONLY as
  `<ProgramData>\SyncVault-import\<name>.db` (ProgramData = the known folder,
  never an env var, refused on a network drive — U6; `foreignDbImport`: lexical
  check with no I/O first — anything else is refused untouched, the open
  itself follows a planted junction; then `prepareAdminOnlyDir`, then a
  regular admin-owned file, no reparse point, no `-wal`/`-shm`; never a
  generic folder-chain vetting), then from a private copy made through one
  handle re-checked once open (`readDesktopDbCopy`). The summary names every allowlist entry added and
  every grant made. Grants and readiness count SWITCHED-ON entries only (T2:
  `readConfiguredFolders`, `collectConfiguredFolders`, the app's hardening /
  unreachable lists — the uninstall revoke reads all); switching one on says
  what it needs (`job set --enabled true` hint, app `service:recheckFolders`).
  Guards: `cli-migrate.spec.ts`, `cli.spec.ts` "desktop app hand-over (WP7)".
- **service-main ends itself when its wrapper dies** (`'disconnect'` on the
  IPC channel → `parent-lost`, quick shutdown without SystemShutdown jobs),
  and retries a taken port for 20 s (`listenWithRetry`). winsw's own stop is
  not reliable: in the VM it took a PID-reused `csrss.exe` for a child,
  failed to kill it ("Access is denied") and never reached service-main —
  the orphan held the port, every new start failed, and `/health` still
  answered. For the same reason install/reconfigure accept only a `/health`
  whose `uptime` is younger than their start command (`isFreshServiceHealth`).

- **node-windows traps (WP9).** It reads `workingDirectory` (camelCase); a
  lowercase key is ignored and winsw runs in the installer's cwd (field 0.11.2:
  `C:\Users\Administrator`). `windowsServiceOptions` always sets it: daemon
  root, else the data dir. Its `winsw.js` `console.log`s the whole service
  definition; `runServiceAction` mutes exactly that object (`muteWinswDebugLog`).
  Guards: `windows-service-options.spec.ts` (real `daemon.js` XML).
- **PATH entry (WP9):** optional on a fresh install (off by default, `/PATH=1`),
  removed by a real uninstall only. The entry is `$INSTDIR\bin` (only
  `bin\syncvault.cmd`, forwarding to the root shim; afterPack
  `verifyCommandFolder` refuses anything else there): with `$INSTDIR` on PATH,
  PATHEXT found `SyncVault.exe` first and `syncvault` opened the GUI. PATH is edited by `SV_PATH_PS` from env
  vars, never read into an NSIS string (NSIS_MAX_STRLEN truncates it), kind
  (REG_EXPAND_SZ) kept. Guard: `repo-tooling.spec.ts` "PATH option (WP9)".

### Security — hard rules from the v0.1.9 audit

- **Auth is mandatory** on the embedded service. `createServer()` without
  `enableAuth: false` is the default. Don't pass `false` in production.
  The decision follows the MATCHED route (`request.routeOptions.url`), never
  the raw URL — a raw-prefix test let `/%61pi/jobs` through (SEC-1). Requests
  whose `Host` is not a loopback name are refused (DNS rebinding, SEC-3).
- **Paths must go through `FilePathPolicy`**. `packages/core/src/models/file-path-policy.ts`
  exports `resolveSafePath(p, { allowedRoots })`. Enforced at:
  - Zod schema refine on `LocalLocationSchema.path` (structural only)
  - `SyncEngineService.executeSync()` and `executeSyncResume()` at runtime
  - Workflow executor `source`/`copy`/`move`/`delete`/`pack`/`destination` steps
  - `WorkflowStepSchema` path fields (via `workflow-schemas.ts`)

  **The policy must accept its own output.** Every destination is validated
  twice (`mkdirAndReverify`), so a canonical form the structural checks
  refuse fails every run. `realpathSync.native` answers a mapped network
  drive (`net use M: \\nas\backup`) in UNC form; `keepDriveForm` gives such
  a result back as `M:\…`. Before that, every backup to a network drive
  failed with "UNC/device paths are not allowed" (verified in the VM). A local
  link whose target is a share stays refused.
  Two forms, two jobs: the drive form is what the policy RETURNS (and what
  every fs op and every comparison against a returned path uses — the
  empty-folder cleanup takes its root from `resolveSafePath`, never from
  `fs.realpath`); containment (`isPathWithinRoot`, the overlap guards)
  compares the dereferenced UNC form, because two drive letters can name one
  share, and in the drive form a mirror from `N:\docs` into `M:\data` on the
  same share deleted its own source. Regression guards:
  `file-path-policy-platform.spec.ts` "mapped network drives",
  `sync-executor-root-form.spec.ts`.

  **UNC = registered network shares only (WP10).** `unc-path.ts` is the one
  parser: exactly `\\server\share\…` (backslashes), sane server name; device
  namespaces, `//` and mixed spellings, `C$`/`ADMIN$`/`IPC$`/`PRINT$` refused.
  WITHOUT an allowlist `resolveSafePath` refuses UNC unless the caller passes
  `allowUnc: true` — only the structural Zod refines, the allowlist `PUT` /
  `/check` and the executor's own validated root do; never a caller that does
  I/O on the result (security finding on 10a: the staging probe contacted any
  server a client named). Opted in, nothing is dereferenced. The staging work
  folder (route and `resolveStagingRoot`) refuses UNC before any fs call or
  drive probe. With an allowlist: only below an allowlisted UNC root, checked
  LEXICALLY before the first realpath — an unlisted server is never contacted
  (SEC-7: a realpath authenticates the machine account there). UNC roots and
  UNC containment (`isPathWithinRoot`, overlap guards) are compared lexically,
  case-insensitive. POSIX refuses every UNC path (mount the share).
  **No filesystem call on a UNC path before a credentialed `New-SmbMapping`
  for its share succeeded in this process (10c)** — before that Windows logs
  on as the process identity, in service mode the COMPUTER account (NTLM
  coercion on a DC). The connector marks held shares in `uncConnections`
  (`unc-connections.ts`); the policy refuses an unconnected share
  (`uncLexical`: lexical answer, only for callers that never touch it — the
  folder check, which never probes a share folder: `onShare: true`), the root
  prober skips it, the start-up temp sweep / own-write roots / staging probe
  skip share folders, and shares are never watched (file-watcher triggers
  refused). Routes that do fs on a share path outside a run (undo restore,
  config backup `destDir`, backup history / archive check, photo plan +
  execute) take the run's lease first (`routes/share-lease.ts`
  `withShareLease`, released in `finally`); a failed connect is 409 (503
  unreachable) with the connector's code, e.g.
  `NETWORK_SHARE_CREDENTIALS_MISSING`; a history row on an unconnected share
  is `exists: null`, never stat-ed (10d). A queued temp sweep for a folder on
  a share stays queued at start-up and runs after the connect of the next
  run of that job/workflow (`sweepQueuedTempAfterConnect`). A LOCAL link
  whose target is a network path is refused before any realpath: the policy
  walks the path one component at a time (`linkTarget`: lstat + readlink,
  never following; skipped on mapped drives) — a realpath through such a
  symlink opened SMB as the process identity before `refuseUncResult` saw
  the answer (10d). Fail closed (review A1): only a relative target, a plain
  `X:\…` (after `\\?\` / `\??\` stripping) or a volume GUID is followed;
  `\Device\Mup`, `\GLOBAL??\`, `\??\GLOBALROOT`, a rooted target without
  drive and an unreadable target are refused, never realpathed. Every
  policy, the run policy too, lstat's every component on every call, the
  root's own included (A6; S2 undid N2's once-per-run root walk, which let a
  root swapped for a share link mid-run reach every later copy's realpath):
  a mid-run link swap anywhere on the path is caught by the next call. Never
  cache the walk. Guard: `file-path-policy-run-walk.spec.ts`; numbers:
  `scripts/bench-path-policy.mjs`.
  Watch roots, `ownWriteRootsInside`, the save-time watch check and the temp
  sweep go through the policy (`watchableRoot`) and skip UNC / refused results
  (A2) — ASYNCHRONOUSLY (round 2, N1: `resolveSafePathAsync` /
  `linkLeadsOntoShareAsync` run the same policy code with every fs call
  through promises). A synchronous realpath on a sleeping NAS behind a mapped
  drive (the field's `M:`) froze the main process (embedded) / service loop:
  never call the sync policy there (the temp sweeps included, T4: drive probe
  first). Watch-root lookups go through ONE limiter (`resolveWatchRootLimited`:
  2 at a time, 1 per drive — hanging lookups took the 4-thread libuv pool,
  T5; each answers within 20 s, a drive that timed out is skipped 60 s, U1). A watcher is armed after its lookup, per
  generation (a job / workflow removed meanwhile gets none; specs await
  `watchersSettled()`). Guards: `file-path-policy-async.spec.ts`,
  `job-scheduler.spec.ts` "review N1", `sync-engine-service.triggers.spec.ts`. Guards: `unc-connections.spec.ts`,
  `sync-engine-service.unc-gate.spec.ts`, `share-lease-routes.spec.ts`,
  `sync-engine-service.network-shares.spec.ts` "leftover staging files",
  `file-path-policy-platform.spec.ts` "share not connected" and "a local link
  onto a share". The allowlist `PUT` and
  `/check` refuse a UNC folder outside a registered share (`network-path`,
  `hint: 'register-share'`); `POST /api/network-shares` adds the share root to
  the stored list itself (full list), `DELETE` removes every root on it and
  answers 409 `share-in-use` while a job/workflow path lies there. Guards:
  `unc-path.spec.ts`, `file-path-policy-platform.spec.ts` "registered network
  shares", `network-share-routes.spec.ts`.

- **The SFTP, S3 and OneDrive adapters, VSS and CryptoProvider were removed
  (2026-10-03)** — no sync path used them. The FTP adapter, `basic-ftp` and
  `POST /settings/test-ftp` followed (review 2026-11-12 #145); a declared
  core/service dependency nothing imports fails `dependency-hygiene.spec.ts`.
  The `ftp`/`sftp` location schemas followed (field feedback 2026-12):
  `LocationSchema` is local-only and the job routes refuse any other type from
  the raw body (400 `adapter-not-wired`, a sentence naming the type).
  `JobRepository` reads a STORED non-local location as
  `{ type: 'unsupported', adapter }` — listed, editable, never dropped, the row
  never rewritten, no credential leaves it — and a run ends as error
  `LOCATION_TYPE_UNSUPPORTED`. The redact paths and the snapshot scrub of
  FTP/SFTP credentials stay for those rows. Guards:
  `legacy-location-jobs.spec.ts`, `job-repository.spec.ts`.
  `KnownHostsRepository` and its
  routes remain (fingerprints are OpenSSH `SHA256:<base64-nopad>`). Re-adding a
  remote adapter means a real-sync e2e test first, per the stability rules.
- **Network share passwords (WP10)** live only in `network_shares.secret_blob`:
  Windows DPAPI (CurrentUser of the engine's account, constant entropy) via
  PowerShell `ProtectedData`, password and blob passed ONLY as env vars
  (`network-share-secrets.ts`, scripts are constants). No API answer carries
  the blob (`hasPassword`); config snapshots and the uninstall backup null it
  (`scrubbed-backup-worker.ts`), a config restore nulls it for every share
  the live DB does not know (the live one keeps its own, D4), exports and the
  desktop→service migration never contain shares (the summary says so, D7).
  `secret_scope` (schema 19) is the SID that protected the blob (answered by
  the protect script); a run under another account is
  `NETWORK_SHARE_SECRET_UNREADABLE` before any unprotect (A4).
  One share under two server names (`\\nas\s`, `\\192.168.1.5\s`): POST
  refuses 409 `share-duplicate` (same share name, a resolved address in
  common) and 409 `share-identity-unresolved` while an existing same-name
  share's server name does not resolve (fails closed, round 2); at run time
  `uncAliasRefusal` (jobs) and `workflowUncAliasRefusal` (Sicherungen: any
  target folder that is a source under another name) compare the resolved
  identity and refuse a deleting run when a name does not resolve (A5).
  A mapped drive is compared by its UNC target (`network-drive-target.ts`:
  async, limited, 10 s; no answer = unresolved): `M:\praxis\docs` mirrored
  into `\\192.168.1.5\data\praxis` deleted its own source until 0.12.1.
  Never compare raw UNC spellings only.
  A source step's folder is read ONLY via core `sourceStepPath`
  (`path ?? localPath`): the alias check missed a legacy `localPath` source
  and a move onto it ran (T8; drift guards in `local-paths.spec.ts`,
  `sync-engine-service.unc-alias.spec.ts`; the save-time watch check too, U3).
  Off Windows registration answers 400 `platform-unsupported`.
  A share on THIS machine (localhost, 127/8, 0.0.0.0, ::1 in every spelling,
  own names/addresses, `\\.\`, `\\?\`) is refused at POST/PUT/test with
  `loopback-share` (`network-share-self.ts`): its UNC form would bypass the
  OS denylist. A NAME is resolved too (`checkShareServer`, injected
  `networkShareServerCheck`): any address loopback/unspecified/own →
  `loopback-share`, no answer → 400 `share-unresolvable`; re-checked before
  every `New-SmbMapping` (`NETWORK_SHARE_UNREACHABLE`). Guards:
  `network-share-self.spec.ts`, route spec.
- **Runs connect their shares (WP10 10b, `network-share-connect.ts`).** A job
  run (`executeRun`, resume included), its preview and a workflow run
  (`startWorkflowRun`, over `collectWorkflowLocalPaths`) call
  `networkShareConnector.acquireForPaths` before the first file and release in
  `finally` / `.finally` (success, error, pause, cancel, shutdown). Shares
  connect only WITH user + password (10c: mandatory at POST / unsaved
  test, `PUT` cannot clear them, 400 `credentials-required`; a row without
  one fails the run `NETWORK_SHARE_CREDENTIALS_MISSING` before any connect):
  `New-SmbMapping` without `-LocalPath`,
  `-Persistent $false`, values ONLY as env vars; a stored user name without
  `\` / `@` goes in as `<server>\name` (`qualifiedShareUser`; the stored value
  stays) — in the service / SYSTEM session a bare name fails Win32 1312 and
  masks 1326 (VM, Samba, 0.12.0; 1312 = AUTH_FAILED with a hint); a mapping
  of ANY status that exists is never ours, never removed, and reused only under the registered
  user (UPN and `DOMAIN\user` compared as one account; else 1219-like
  `NETWORK_SHARE_AUTH_FAILED`) — except a drive-less mapping THIS process made
  and failed to remove: the registry remembers it, removes it before the next
  connect or adopts it (`reused`, removed at the end) (round 2, N3) — only
  while it still runs as the registered account (`SMB_MAPPING_USER_SCRIPT`;
  another account = a stranger's now, T7; an idle one naming no account
  keeps the mark and is adopted — dropping it failed every run with 1219, U2), also after a failed removal
  following the A8 refusal (T6); removal takes only the
  mapping without `LocalPath` (never the user's `M:`, A3). The name is
  resolved again right after the mapping (A8; mapped IPv4 unmapped). A module-level registry counts holders per share:
  one connect, removal after the last holder, a new connect waits for a
  removal in flight. Connect failure = run error before any file,
  `NETWORK_SHARE_AUTH_FAILED` (Win32 5/86/1219/1326…; 1219 explained as a
  competing connection under another user), `NETWORK_SHARE_UNREACHABLE`,
  `NETWORK_SHARE_SECRET_UNREADABLE` (DPAPI blob from another account/machine).
  Every text from the runner is scrubbed of the password. `STEP_PATH_FIELDS`
  is pinned against `WorkflowStepSchema` (`STEP_PATH_SCHEMA`) — a new path
  field the collector misses is a share never connected. The workflow staging
  probe skips every share path (asked by the executor after connect).
  `POST /api/network-shares/:id/test` and `/test` (unsaved) run connect, list,
  `wx` probe file, release in the engine process (10/min). The unsaved test
  refuses a registered root with 409 `share-exists` (round 2, R2: it took over
  that share's registry entry under a concurrent run). An existing
  connection is no proof (A7): saved → `ok` + `already-connected-not-verified`,
  unsaved → `already-connected`. A workflow run closes its row and emits
  `workflow:finished` BEFORE it lets the share go (C5). Guards:
  `network-share-connect.spec.ts`, `sync-engine-service.network-shares.spec.ts`,
  `network-share-test.spec.ts`, `local-paths.spec.ts`.
- **AI API keys live in the OS keyring** via `keytar`, NOT in the settings DB.
  Storage: `service='SyncVault'`, account=`'ai-key-' + provider`. One-shot
  migration runs on server start (skipped for `:memory:` DBs in tests).
- **External URLs in AI custom provider** must go through
  `assertSafeExternalUrl()` from `packages/service/src/routes/url-safety.ts`.
  Rejects non-https, private IP ranges, and cloud metadata endpoints.
  `fetch()` must use `redirect: 'error'`.
- **`shell.openExternal`** is allowlist-restricted to `https:`, `http:`,
  `mailto:`. Opening local files uses the dedicated `app:openDocs` IPC
  channel which routes through `shell.openPath` instead.
- **Every client talks to `http://127.0.0.1:7432` / `ws://127.0.0.1:7432`,
  never `localhost`** (review 2026-10-04, H-1). The service binds 127.0.0.1
  only; Windows resolves `localhost` to `::1` first, where any unprivileged
  process can listen, relay `/health` and the HMAC challenge to the real
  service — and then receive the bearer token. Renderer, main process, CLI
  and e2e `page.evaluate` all use the one constant
  (`packages/app/src/shared/service-endpoint.ts`, `SERVICE_BASE_URL` in
  `packages/service/src/constants.ts`); the CSP `connect-src` (prod and dev
  headers, `index.html` meta) and the CORS allowlist list only 127.0.0.1.
  `src/shared/service-endpoint.spec.ts` fails on any `localhost:7432`.
  `file://` is not in the CORS allowlist.
- **CSP prohibits inline script and `<style>` elements — in PRODUCTION.**
  The packaged renderer is a `file://` document and Electron adds NO
  response header to it: its only policy is the meta tag of the BUILT
  `index.html`. `vite build` rewrites that meta to `PROD_CSP`
  (`packages/app/src/shared/csp.ts`, `prodCspPlugin`; the build fails
  when the tag is missing). Until review 2026-11-12 #42 the loose dev meta
  shipped and the "strict header" never applied. `PROD_CSP` is
  `script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'`;
  React `style={{…}}` attributes work via `style-src-attr`. **Dev mode
  needs `'unsafe-inline'` on `style-src`** (and inline/eval script)
  because Vite's HMR client creates `<style>` elements at runtime —
  `DEV_CSP` in the same module is the electron-main header for the dev
  server, and the SOURCE `index.html` meta keeps the dev policy for
  `vite serve`. Do NOT remove `'unsafe-inline'` from `DEV_CSP` or the
  source meta without a verified HMR replacement such as CSP nonces.
  Regression guards: `src/shared/csp.spec.ts`,
  `e2e/tests/30-renderer-lockdown.spec.ts`.
- **Workflow step configs** are validated via a discriminated Zod union
  in `packages/core/src/models/workflow-schemas.ts`. `nameRegex` max 100
  chars + `safe-regex2` runtime check (ReDoS prevention).
- **Error reports are built and sent by Electron main only**
  (`error-report.ts` / `error-report-session.ts`). Text is scrubbed when
  collected, so the preview equals what is sent; the renderer never fetches
  the internet and never supplies log text. Since 0.12.1 they go to the
  central MRD intake (pzweb, protocol `mrd-report-1`, product `syncvault`,
  `main/mrd-report/`): `POST https://report.mr-development.de/v1/reports`
  as multipart, the chosen items as ONE `syncvault-bericht.txt` attachment,
  the fallback host `praxiszeit.mr-development.de` tried once and only on a
  DNS/TLS error, the answer's `ref` (`syncvault-N`) shown as the number.
  The protocol's cleaning (`sanitize.ts`) runs on the items AT COLLECT, over
  a copy of pzweb's `sanitize-vectors.json`; `sanitize.spec.ts` runs every
  case of it — when pzweb ships new vectors, copy the file and rerun.
  Title and finished description (context block included) are cleaned in
  `buildMrdReport`; size limits apply at collect (`capReportItems`); nothing is
  cleaned or cut after that. `report:preview` renders the very fields `send`
  posts (key masked), with meta, context and time from the collect snapshot.
  Only an IDENTICAL input shares a running send. A 201 without `ref` is a
  success (`id: null`); a timeout is `timeout` ("may have arrived"), never
  `offline`.
  The report key `mrk_syncvault_…` is baked in by predist
  (`write-report-config.mjs` → `dist/report-config.json`, from env
  `SYNCVAULT_REPORT_KEY` or `~/.config/syncvault/report-key`; the Windows VM
  build gets it via `.win-build/share/report-key.txt`). No key = predist
  fails (`SYNCVAULT_REPORT_KEY_OPTIONAL=1` for local test packages); never
  check it in, never log it. Keys are issued in pzweb `/admin/meldeschluessel`
  (max. 2 active). The old receiver (`website/report-api`, container
  `syncvault-report`) still takes reports from ≤ 0.12.0; the save-as-file
  JSON keeps its schema (`error-report.contract.spec.ts`).
- **Rate limiting** is global at 100/min via `@fastify/rate-limit`. Sensitive
  routes override with stricter limits (AI chat 10/min, test-email 5/min,
  job run 20/min). Pagination handlers clamp `limit` to `MAX_PAGE_LIMIT = 200`.
- **`autoDownload` is intentionally `false`** even with code signing — the
  renderer gates downloads behind a user button as defense-in-depth.
- **`SENSITIVE_KEYS` is the single source of truth for sensitive
  settings.** The forbidden-for-generic-PUT list in
  `packages/service/src/routes/settings-routes.ts` is DERIVED from
  `SENSITIVE_KEYS` (`new Set([...SENSITIVE_KEYS, 'file_path_allowed_roots'])`),
  and the response redaction in `GET /settings` reads from the same
  set. Do NOT maintain parallel hand-written lists — that was exactly
  the H2 audit finding that let `smtp_pass` and `ai_mistral_key` slip
  through the generic endpoint and bypass the keytar migration.
- **Pino `fast-redact` does NOT recurse.** Every nested credential
  path has to be listed explicitly in `LOGGER_REDACT_PATHS`
  (`logger-config.ts`): e.g. `req.body.source.password`,
  `res.body.data.destination.privateKey`, `res.body.data[*].source.passphrase`.
  `[*]` is the array-index wildcard. Adding a new credential-bearing
  field → extend `LOGGER_REDACT_PATHS` in the same PR, or it silently
  leaks into `app-*.log`.
- **Global Fastify `setErrorHandler`** is registered in `server.ts`.
  Unhandled 500 responses return `{ error: 'Internal server error',
code: <errno> }` — raw `err.message` leaks absolute filesystem
  paths (Node `ErrnoException.message` always includes the path).
  Routes wanting a custom client-facing 4xx message throw an error
  with `err.statusCode` set and a safe `err.message` (Zod errors,
  rate-limit, auth): the handler forwards those verbatim. Per-file
  operation errors (e.g. `photo-routes.ts` execute loop) return just
  `err.code`, not the full message.
- **Opt-in env flags (v0.4.2 audit):**
  - `SYNCVAULT_ALLOW_DOCS=1` — enables Swagger UI. Mounted at
    `/api/docs` so the bearer-auth hook covers it (SEC-H3). Off by
    default even in dev.
  - `SYNCVAULT_ALLOW_HTTP_OPEN=1` — re-allows `http:` URLs in
    `shell.openExternal`. Default allowlist is `https:` + `mailto:`
    only (SEC-H5). Renderer's API fetch is a direct `fetch()` and
    does not go through this IPC channel.
  - The companion PWA (`/companion`, `/api/mobile/*`) and the relay
    WebSocket (`/relay`, `/api/relay/*`, core `RelayServer`) were
    REMOVED (review 2026-11-12 #203), with their `enableCompanion` /
    `enableRelay` options: no shipped entry point ever mounted them.
    `server-gate.spec.ts` asserts every path answers 404 even on the
    test server.
- **Auto-update signature verification is strict (the 0.8.0 lesson).**
  `verifyUpdateCodeSignature: true` (`electron-builder.yml`) makes
  electron-updater reject a downloaded installer unless its Authenticode
  signature is **`Valid`** AND the signer cert's **CN exactly equals
  `publisherName` (`SyncVault`)** — see
  `windowsExecutableCodeSignatureVerifier.js` (`data.Status === 0` +
  CN match). Consequences: (a) an **unsigned** release fails auto-update
  _after_ the download finishes (`ERR_UPDATER_INVALID_SIGNATURE`) — this
  is what broke 0.6.2→0.8.0, and the failure is invisible unless surfaced
  (see the categorized error handling in `auto-updater.ts`); (b) a
  self-signed cert only passes where it is **trusted** (imported to
  `LocalMachine\Root`) on the target machine; (c) `create-test-cert.ps1`'s
  `CN=SyncVault Test` does NOT match `publisherName` — sign with
  `CN=SyncVault`. Never disable `verifyUpdateCodeSignature` to "fix" updates.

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

Enforced by the husky `commit-msg` hook (`.husky/commit-msg` →
`commitlint --edit`), checked against `.commitlintrc.json`'s
`type-enum`. Until v0.8.2 this statement was aspirational: only a
`pre-commit` hook existed, so no message type was ever validated and a
`build(app):` commit landed on a feature branch unnoticed. Regression
guard: `packages/app/src/main/repo-tooling.spec.ts`. A type outside the
list above fails the commit — pick one from the list rather than
reaching for `--no-verify`, which also skips prettier and eslint.

## Tech stack

Runtime Node 24+ · TS 6 strict · Electron 44.12.2 · React 19 · Fastify 5 ·
SQLite (better-sqlite3) · Zod 4 · Vitest 4 + Playwright + jest-axe ·
ESLint 10 + Prettier · node-cron · chokidar · keytar · electron-builder

- electron-updater. Full table (every dep + role):
  **see [`docs/tech-stack.md`](./docs/tech-stack.md)**.

## Current state & backlog

Current release: **v0.12.2** on `master`. **8582 vitest tests** +
**133 Playwright e2e tests**, all green locally. Path-policy tests
platform-aware (`itWin` + `ABS()`).

Full version history, audit headlines, completed highlights, and the
open backlog live in
[`planung/status-and-backlog.md`](planung/status-and-backlog.md).

## Patterns worth copying

Concrete code patterns for common tasks — real-sync e2e template,
locale smoke, performance reports, bundle-size guard, i18n startup
flow, `StructuredLogger` interface, external-script recipe,
`@syncvault/core` mock sync, workflow-step add/remove 7-file
checklist: **see [`docs/patterns.md`](./docs/patterns.md)**.

- Specs test build scripts (`packages/app/scripts/*.mjs`) via
  `await import('../../scripts/x.mjs')` plus a typed `x.d.mts` beside it;
  exercise an electron-builder hook for real with
  `npx electron-builder --linux dir -c.directories.output=release/x`.

<!-- pindex:start -->

## PindeX – Codebase Navigation

Dieses Projekt ist mit PindeX indexiert.

**PFLICHT-WORKFLOW** – bei jeder Codebase-Aufgabe:

1. **Unbekannte Datei?** → `mcp__pindex__get_file_summary` ZUERST, dann ggf. `get_context`
2. **Symbol suchen?** → `mcp__pindex__search_symbols`
3. **Abhängigkeiten?** → `mcp__pindex__get_dependencies`
4. **Wo wird etwas verwendet?** → `mcp__pindex__find_usages`
5. **Wie hängen A und B zusammen?** → `mcp__pindex__get_call_path`
6. **Projekt-Überblick?** → `mcp__pindex__get_project_overview`

**VERBOTEN** (solange PindeX verfügbar):

- `Read` auf Quellcode-Dateien ohne vorherigen `get_file_summary`-Aufruf
- `Glob`/`Grep` zur Symbol-Suche statt `search_symbols`

**Kontext auslagern:**

- Wichtige Entscheidungen / Muster → `mcp__pindex__save_context` speichern
- Zu Sessionbeginn → `mcp__pindex__search_docs` für gespeicherten Kontext

**Fallback:** Liefert ein PindeX-Tool kein Ergebnis oder einen Fehler → `Read`/`Grep` als Fallback.
<!-- pindex:end -->

### PindeX in Subagents

Subagents (Explore, general-purpose, Workflows) sehen die PindeX-Regeln oben nicht automatisch.
Jeder Subagent-Prompt mit Code-Erkundung MUSS enthalten: "Nutze zuerst `mcp__pindex__get_file_summary`,
`search_symbols`, `find_usages` und `get_context` (per ToolSearch laden). `Read`/`cat`/`sed -n`/`grep`
auf Quellcode nur, wenn PindeX kein Ergebnis liefert."
