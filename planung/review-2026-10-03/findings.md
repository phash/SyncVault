# Review 2026-10-03 — findings ledger

Trigger: the 0.10.0 installer aborted on machines with the Windows Service
installed ("SyncVault kann nicht geschlossen werden"). Fixing it on a real
Windows 11 VM uncovered that service mode died on every start after the
first (SQLITE_CANTOPEN). A full review followed: five parallel reviewers
(core, service, security, tests, app/UI), plus the automated commit
security review.

Scope rule from the owner: **fix everything down to LOW.**

Owner decisions (2026-10-03):

- **Service auth → admin pairing.** In service mode the GUI of a standard
  user gets the service token only after a one-time UAC-approved pairing;
  the token is kept per user. Nobody else gets it.
- **Service account → virtual account now.** The service runs as
  `NT SERVICE\syncvault.exe`, not LocalSystem.
- **Dead features → remove or hide.** Options with no backend go; only cheap
  wins (apply theme, entry point to the compare view) get built.

Status: `done`, `open`, `wontfix` (with reason), `dup` (→ id). The fixes
landed on `fix/installer-service-mode` (see `git log master..`); grouped
commits per package, then follow-ups from the automated commit security
review, which flagged and drove several further hardening rounds (move
content verification, delete link refusal, SSRF ranges, PowerShell quote
characters, elevated-grant ancestor rules, no silent grants).

## Already fixed on `fix/installer-service-mode`

| ID        | Sev  | Summary                                                                                            | Commit           |
| --------- | ---- | -------------------------------------------------------------------------------------------------- | ---------------- |
| INST-1    | CRIT | Installer aborts / leaves a dead service when updating over a running Windows Service              | 15921ce          |
| INST-2    | HIGH | Old uninstaller deletes `resources\daemon` during an update → service points at a deleted wrapper  | 15921ce          |
| SVC-ACL-1 | CRIT | `icacls … /T` left `syncvault.db` with an empty DACL → service dies on every start after the first | 89c714c          |
| INST-3    | LOW  | Every update dropped a `SyncVault-Backup-*` folder on the Desktop                                  | 843e805          |
| SEC-DD-1  | HIGH | icacls walks followed junctions out of the data dir                                                | 3b053af          |
| SEC-DD-2  | HIGH | Data dir that IS a junction protected the link, not the target                                     | 6737753, 102e22b |
| SEC-DD-3  | HIGH | TOCTOU: junction raced into the data dir / `logs` before hardening                                 | 986e3f7, 102e22b |
| SEC-2     | CRIT | `BUILTIN\Users:RX` inherited onto `syncvault.db` → any local user reads the auth token             | 102e22b          |
| SEC-4     | HIGH | Planted explicit ACE on a pre-created data dir survived hardening                                  | 102e22b          |
| SEC-DD-4  | HIGH | Hardening failure only warned (fail-open)                                                          | 102e22b          |
| SVC-14    | MED  | `/T` walk over the whole undo-trash on every start                                                 | 102e22b          |

## Open — security

| ID      | Sev  | Where                          | Summary                                                                                                        | Status                                   |
| ------- | ---- | ------------------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| SEC-1   | CRIT | service/auth.ts                | `/%61pi/...` bypasses auth (raw URL prefix check vs decoded routing)                                           | done                                     |
| SEC-3   | HIGH | service/server.ts              | No Host-header check → DNS rebinding                                                                           | done                                     |
| SEC-6   | HIGH | core executor/workflow ops     | Path checked as string, op later → oplock+junction redirect as SYSTEM                                          | done (virtual account + reparse refusal) |
| SEC-7   | MED  | core/file-path-policy          | UNC/device check only on raw `\\` `//` prefix; mixed separators pass                                           | done                                     |
| SEC-8   | MED  | core/file-path-policy          | Denylist built from service's own profile; `C:\` hard-coded; packaged `%APPDATA%\SyncVault` not denied (TST-2) | done                                     |
| SEC-9   | MED  | installer.nsh                  | Daemon folder parked in user-writable `$PLUGINSDIR` before `net start` as SYSTEM                               | done                                     |
| SEC-10  | MED  | app main + cli                 | App/CLI trust any listener on 7432 (token sent to a squatter)                                                  | done (pairing + HMAC challenge)          |
| SEC-11  | MED  | settings-routes                | Generic PUT accepts `smtp_host`, `ai_custom_url` … → secret exfiltration                                       | done                                     |
| SEC-12  | MED  | email-service                  | Port 587 without `requireTLS`                                                                                  | done                                     |
| SEC-13  | MED  | config-backup-service          | `pruneBackups` deletes any folder containing a DB-named file                                                   | done                                     |
| SEC-14  | MED  | backup-routes                  | Config backup copies token/SMTP secret in plaintext to user folders                                            | done                                     |
| SEC-16  | MED  | app electron-main              | `sandbox:false`, `file://` navigation incl. UNC, IPC sender unchecked                                          | done                                     |
| SEC-17  | LOW  | peer-routes                    | `.local` SSRF/open proxy; dead feature                                                                         | done (removed)                           |
| SEC-18  | LOW  | verification/photo/undo routes | Paths not through FilePathPolicy / raw input after validation                                                  | done                                     |
| SEC-19  | LOW  | url-safety                     | Missing private ranges (100.64/10, NAT64, 6to4 …)                                                              | done                                     |
| SEC-20  | LOW  | server.ts                      | Rate limit keyed by IP (all 127.0.0.1) → local lockout                                                         | done                                     |
| SEC-21  | LOW  | cli, registry-helper           | `sc`/`net`/`powershell`/`reg` by bare name                                                                     | done                                     |
| SEC-22  | LOW  | installer.nsh                  | Uninstall Desktop copy of the ProgramData DB contains secrets                                                  | done                                     |
| SEC-DEP | HIGH | deps                           | `npm audit`: 1 critical, 12 high; shipped undici is 7.x not 8.x                                                | done                                     |

## Open — service

| ID     | Sev  | Summary                                                                                                                                     | Status                          |
| ------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| SVC-3  | HIGH | node-windows `stopparentfirst` sends IPC `shutdown`; service only handles signals → no graceful stop                                        | done                            |
| SVC-4  | HIGH | Undo restore checks `backupPath` against the allowlist → always 403 in prod                                                                 | done                            |
| SVC-5  | HIGH | Email settings keys mismatch (UI camelCase vs `smtp_*`), `smtpPassword` plaintext in GET, job emails never sent, test button dead (= APP-9) | done                            |
| SVC-6  | HIGH | GUI cannot talk to a running service (no token) (= APP-1, TST-10)                                                                           | done (pairing + HMAC challenge) |
| SVC-7  | MED  | Watcher debounce timers never cleared; run after stop/disable                                                                               | done                            |
| SVC-8  | MED  | Running workflow returns `202 {runId:''}` instead of 409                                                                                    | done                            |
| SVC-9  | MED  | AI routes without rate limits; 500s echo `err.message`                                                                                      | done                            |
| SVC-10 | MED  | Deleting a job doesn't cancel its run; FK errors; orphaned undo files (= CORE-28)                                                           | done                            |
| SVC-11 | MED  | Paused run: not cancellable, new run allowed, stale-plan resume (= CORE-21)                                                                 | done                            |
| SVC-12 | MED  | `service install` exits 0 without checking start; stale XML on reinstall                                                                    | done                            |
| SVC-13 | MED  | `restore` always targets the ProgramData DB                                                                                                 | done                            |
| SVC-15 | MED  | Unguarded log writes inside executor event handlers                                                                                         | done                            |
| SVC-16 | LOW  | `stopped` never reset → ghost running rows                                                                                                  | done                            |
| SVC-18 | LOW  | File log drops Error details (`JSON.stringify(Error)`)                                                                                      | done                            |
| SVC-19 | LOW  | Error handler logs raw URL (token)                                                                                                          | done                            |
| SVC-20 | LOW  | photo-routes: path in 403, raw paths to `/plan`, exists/copy race                                                                           | done                            |
| SVC-21 | LOW  | Config backup to caller folder prunes recursively, secrets readable                                                                         | dup, done, done → SEC-13/14     |
| SVC-23 | LOW  | verify false 404 (last 50 runs), sync full-hash, no rate limit                                                                              | done                            |
| SVC-24 | LOW  | test-ftp 422 echoes `err.message`                                                                                                           | done                            |
| SVC-25 | LOW  | executeSync/Resume duplication; `resolveDataDir` twice; dead RegistryHelper; `wf-run-${Date.now()}` collisions                              | done                            |
| INST-4 | LOW  | `net stop` exit 2 = not running OR failed → service not restarted after a failed stop                                                       | done                            |

## Open — core

| ID      | Sev  | Summary                                                                                  | Status                  |
| ------- | ---- | ---------------------------------------------------------------------------------------- | ----------------------- |
| CORE-1  | CRIT | Unreadable source subfolder scanned as empty → mirror deletes backup copies, run green   | done                    |
| CORE-2  | CRIT | Workflow source: one locked subfolder → recursive readdir rejects → 0 files, green       | done                    |
| CORE-3  | CRIT | Case-only rename on Windows deletes the file from the destination                        | done                    |
| CORE-4  | HIGH | Undo trash on C: → `rename` EXDEV → overwrite/delete fail on every other drive (= TST-1) | done                    |
| CORE-5  | HIGH | Pack: header size from stat, bytes read later → corrupt ZIP/TAR if file grows            | done                    |
| CORE-6  | HIGH | One locked file fails the whole archive (7z exit 1, EBUSY)                               | done                    |
| CORE-7  | HIGH | Simple builder multi-source sync workflow unsavable/broken (= TST-11)                    | done                    |
| CORE-8  | MED  | V4/V5 migrations `DROP TABLE runs` with FKs on → cascade wipes logs/undo                 | done                    |
| CORE-9  | MED  | Cancel ignored in retry sleep, wait step, per-file loops                                 | done                    |
| CORE-10 | MED  | Cyclic workflow "succeeds" without running                                               | done                    |
| CORE-11 | MED  | Delete step swallows unlink errors; delete-condition no onError / safe() (= TST-14)      | done                    |
| CORE-12 | MED  | `sweepOrphanTempArtifacts` deletes any `prefix*.tmp` incl. concurrent staging            | done                    |
| CORE-13 | MED  | ZIP without UTF-8 flag → mojibake names                                                  | done                    |
| CORE-14 | MED  | ZIP CRC in JS blocks event loop; ~2 GiB peak                                             | done                    |
| CORE-15 | MED  | Linux copy doesn't preserve mtime → re-copy every run, SyncTwo reverse overwrite         | done                    |
| CORE-16 | MED  | Writes can follow a destination symlink out of destRoot                                  | done                    |
| CORE-17 | MED  | SystemStart job runs on every save                                                       | done                    |
| CORE-18 | MED  | DriveConnect trigger does nothing                                                        | done (removed)          |
| CORE-19 | MED  | Retention prunes complete backups to keep partial ones                                   | done                    |
| CORE-20 | MED  | Destination inside source → exponential growth                                           | done                    |
| CORE-22 | LOW  | `*.svtmp-*` leftovers synced (= TST-16)                                                  | done                    |
| CORE-23 | LOW  | Photo organizer: case-sensitive disambiguation; one bad file rejects all                 | done                    |
| CORE-24 | LOW  | Verifier ignores job filters / SyncTwo; no cancel                                        | done                    |
| CORE-25 | LOW  | Restore rollback loses WAL/SHM (= TST-23)                                                | done                    |
| CORE-26 | LOW  | >65,535 ZIP entries → RangeError                                                         | done                    |
| CORE-27 | LOW  | Path policy case-insensitive on Linux; `C:\` hard-coded                                  | dup, done, done → SEC-8 |
| CORE-29 | LOW  | Dead VSS/Crypto/remote adapters with latent bugs                                         | done (removed)          |

## Open — app / UI

| ID     | Sev  | Summary                                                                        | Status                     |
| ------ | ---- | ------------------------------------------------------------------------------ | -------------------------- |
| APP-2  | CRIT | AllowedRoots: failed load still allows Add → PUT wipes the allowlist           | done                       |
| APP-3  | HIGH | "Restart service" = `app.exit` → no drain; no confirm                          | done                       |
| APP-4  | HIGH | No `session-end` handling → shutdown jobs never run on Windows logoff/shutdown | done                       |
| APP-5  | HIGH | Progress entry removed only on `job:finished` → stuck at 43 % after error      | done                       |
| APP-6  | HIGH | Jobs page never refetches runs                                                 | done                       |
| APP-7  | HIGH | Failed start silent (Jobs page, editor)                                        | done                       |
| APP-8  | HIGH | Sidebar always "Service läuft"                                                 | done                       |
| APP-10 | HIGH | Simple builder retry after partial save duplicates jobs                        | done                       |
| APP-11 | HIGH | Pipeline editor saves stale graph over another workflow after failed load      | done                       |
| APP-12 | HIGH | `lastEvent` single-slot state loses batched WS events                          | done                       |
| APP-13 | MED  | Ollama poll 2/s exhausts rate limit; no unmount cancel                         | done                       |
| APP-14 | MED  | Every job event blanks Dashboard/Logs                                          | done                       |
| APP-15 | MED  | Workflow runs shown as "Unbekannt"                                             | done                       |
| APP-16 | MED  | Failed settings load + save disables autostart                                 | done                       |
| APP-17 | MED  | Theme / desktop-notification settings do nothing                               | done (removed)             |
| APP-18 | MED  | Live log keeps first 200 lines; mid-run navigation blank                       | done                       |
| APP-19 | MED  | Adding a workflow-only node to a job can't be saved                            | done                       |
| APP-20 | MED  | LogConsole: failed run shows ✓, empty duration/count                           | done                       |
| APP-21 | MED  | Update events not surfaced outside Update page                                 | done                       |
| APP-22 | MED  | Config restore doesn't wait for running jobs                                   | done                       |
| APP-23 | MED  | ConfirmDialog no focus trap/return                                             | done                       |
| APP-24 | MED  | JobCard status color-only; nested interactive ARIA                             | done                       |
| APP-25 | MED  | FolderAccessNotice checks per keystroke                                        | done                       |
| APP-26 | MED  | Ctrl+Z in a text field undoes the graph                                        | done                       |
| APP-27 | MED  | Compare view unreachable                                                       | done (preview entry point) |
| APP-28 | MED  | Batch undo restore in parallel                                                 | done                       |
| APP-29 | LOW  | i18n gaps (Help page, tray, dialogs, missing keys, hard-coded ARIA)            | done                       |
| APP-30 | LOW  | Tray ignores paused/skipped; no warning on quit/update with running jobs       | done                       |

## Open — tests

| ID     | Sev  | Summary                                                                        | Status                                |
| ------ | ---- | ------------------------------------------------------------------------------ | ------------------------------------- |
| TST-3  | HIGH | Windows path semantics untested on the Linux CI host                           | done (8.3 names only when resolvable) |
| TST-4  | HIGH | No wiring guard for `undoDir`/`allowedRoots`/`verifyAfterWrite` in the service | done                                  |
| TST-5  | HIGH | `applyTestAllowlist` adds `/` → allowlist off in every service spec            | done                                  |
| TST-6  | HIGH | e2e E4.3 parses the wrong WS shape; passes regardless                          | open (test agent)                     |
| TST-7  | HIGH | e2e E3.1/E3.3 tautological assertions                                          | open (test agent)                     |
| TST-8  | HIGH | `versionBackup`/`retryCount`/`retryDelayMs` stored but unused                  | done (removed)                        |
| TST-9  | HIGH | SyncTwo `manual` conflicts silently skipped; untested                          | done                                  |
| TST-12 | HIGH | Rollback failure after tmp→dest rename swallowed                               | done                                  |
| TST-13 | HIGH | Undo restore EXDEV fallback untested                                           | done                                  |
| TST-15 | HIGH | Cancel never proven to stop disk writes                                        | done                                  |
| TST-17 | MED  | Perf spec asserts 15 s, not the 1.5 s budget                                   | open (test agent)                     |
| TST-18 | MED  | E3.2 conditional click, weak assertion                                         | open (test agent)                     |
| TST-19 | MED  | E3.4 reads status before run finalises                                         | open (test agent)                     |
| TST-20 | MED  | Negative assertions after fixed sleeps (09, 18)                                | open (test agent)                     |
| TST-21 | MED  | installer.nsh tests are string matches; compile stub with Linux makensis       | done                                  |
| TST-22 | MED  | VM harness prints icacls without asserting; no job survival check              | open (test agent)                     |
| TST-24 | MED  | 17-backup failure test skipped on Windows/root                                 | open (test agent)                     |
| TST-25 | LOW  | Abort tests check counts only                                                  | done                                  |
| TST-26 | LOW  | REL-03 verification after rename                                               | done                                  |
| TST-27 | LOW  | Stale comment; workflow runId collisions                                       | dup, done, done → SVC-25              |
| TST-28 | LOW  | e2e never checks port 7432 is free                                             | open (test agent)                     |
| TST-29 | LOW  | `vi.stubGlobal('window')` + `delete globalThis.window`                         | done                                  |
| TST-30 | MED  | `tsc -b` does not type-check spec files (found while fixing)                   | open (test agent)                     |

## Added during the fixes

| ID          | Sev  | Summary                                                                                          | Status |
| ----------- | ---- | ------------------------------------------------------------------------------------------------ | ------ |
| SEC-DD-5    | HIGH | Owner/ACL hardening of a pre-created data dir raced by a standard user (check after every mkdir) | done   |
| SEC-PAIR-1  | HIGH | Elevated `service pair` must not write to a user-chosen path → admin-only ProgramData hand-over  | done   |
| SEC-GRANT-1 | HIGH | Elevated grant on user-owned trees (ancestor swap) → refused; owner grants with own rights       | done   |
| SEC-GRANT-2 | HIGH | Silent re-grant of API-written job folders = confused deputy → listed, user confirms             | done   |
| SEC-PS-1    | HIGH | PowerShell typographic single quotes break `'`-only escaping → psSingleQuoted / env vars         | done   |
| CORE-MOVE-1 | MED  | Move deleted the source when dest matched only on size+mtime → content hash                      | done   |
| CORE-DEL-1  | MED  | Delete step dereferenced a link leaf → resolveSafeWritePath                                      | done   |

## Second round — independent reviews of the fix branch (2026-10-04)

Regression review (13) and service-mode review (25), plus the automated
commit security review on every commit. Owner decisions: **update keeps
LocalSystem, switch is opt-in ("Dienst härten")**; **pairing = full
delegation, disclosed** (per-user isolation → backlog).

| ID     | Sev     | Summary                                                                    | Status                                                                                 |
| ------ | ------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| REG-1  | HIGH    | Source inside the backup destination silently dropped                      | done                                                                                   |
| REG-2  | MED     | Job delete / job→workflow conversion deletes Undo copies without saying so | done (confirmations)                                                                   |
| REG-3  | MED     | PATCH re-validated an untouched legacy graph (could not disable)           | done                                                                                   |
| REG-4  | MED     | Startup temp sweep could delete live staging files                         | done                                                                                   |
| REG-5  | MED     | foreign_key_check on every start                                           | done                                                                                   |
| REG-6  | MED     | Copy/move/destination into its own source nested forever                   | done                                                                                   |
| REG-7  | MED     | Workflow runs stuck "running" after a lost connection                      | done                                                                                   |
| REG-8  | LOW-MED | Email on every success (flood)                                             | done (failures-only default)                                                           |
| REG-9  | LOW     | Undo restore policy error returned 500                                     | done                                                                                   |
| REG-10 | LOW     | removeEmptyDirs vs linked destination (could remove the real root)         | done                                                                                   |
| REG-11 | LOW     | 1 s mtime tolerance re-copied FAT32 destinations                           | done                                                                                   |
| REG-12 | LOW     | Host check breaks opt-in companion LAN mode                                | wontfix (service binds loopback only; companion is opt-in and documented)              |
| REG-13 | LOW     | test-helper allowlist vs CLAUDE.md rule                                    | done (rule text)                                                                       |
| SVM-1  | HIGH    | Service account Modify on winsw's Program Files folder                     | done (logs → data dir, ACE revoked, untrusted XML refused)                             |
| SVM-2  | HIGH    | Paired users control each other's folders                                  | done (delegation disclosed) — isolation → backlog                                      |
| SVM-3  | HIGH    | Fresh-install race on the data dir                                         | done (atomic protected CreateDirectory)                                                |
| SVM-4  | HIGH    | No re-verification after a service restart                                 | done (re-verify on disconnect + 15 s TTL)                                              |
| SVM-5  | HIGH    | WebSocket rejected client tokens                                           | done                                                                                   |
| SVM-6  | HIGH    | Access probe ignored ACLs on Windows                                       | done (list + probe file)                                                               |
| SVM-7  | HIGH    | Installer abort paths left the service stopped                             | done                                                                                   |
| SVM-8  | HIGH    | Update to virtual account broke user-folder jobs silently                  | done (opt-in; reconfigure refuses until ready)                                         |
| SVM-9  | HIGH    | Network-share jobs after the switch                                        | done (listed; block the switch)                                                        |
| SVM-10 | MED     | reconfigure read the DB before repairing it                                | done                                                                                   |
| SVM-11 | MED     | Partial reconfigure left an unusable service                               | done (switch last, rollback)                                                           |
| SVM-12 | MED     | Predictable uninstall backup folder                                        | done                                                                                   |
| SVM-13 | MED     | 0.10.0 uninstaller's Desktop DB copy during the update                     | done (moved to admin-only folder)                                                      |
| SVM-14 | MED     | App could win port 7432 from the service                                   | done                                                                                   |
| SVM-15 | MED     | Rate limit / challenge 429 read as "foreign"                               | done                                                                                   |
| SVM-16 | MED     | Entra ID accounts could not pair                                           | done                                                                                   |
| SVM-17 | MED     | Declined UAC read as success                                               | done                                                                                   |
| SVM-18 | MED     | Logon-as-service policy failure                                            | done (reported; no auto-downgrade)                                                     |
| SVM-19 | MED     | Hand-over file not deletable                                               | done                                                                                   |
| SVM-20 | MED     | Grants broader than needed / missing dest parent                           | partial — Modify kept (sync modes write to sources); missing folders block the switch  |
| SVM-21 | LOW-MED | Upgraded installs keep their old winsw XML                                 | wontfix — `syncvault service install` regenerates it; logpath rewritten by reconfigure |
| SVM-22 | LOW     | AI keys invisible after the switch                                         | done (told on switch)                                                                  |
| SVM-23 | LOW     | 404 wiped stored client; 100 ms retry forever                              | done                                                                                   |
| SVM-24 | LOW     | Uninstall leftovers                                                        | done (stash, pairing dir); grant ACEs on user folders remain (harmless, documented)    |
| SVM-25 | LOW     | One untranslatable ACE aborted the ACL report                              | done                                                                                   |

## Third round — signed 0.10.1 build in the Windows 11 VM (2026-10-04)

`.win-test/upgrade-test.bat`: 0.10.0 with a running service, silent update to
the signed 0.10.1 build, opt-in hardening, real sync, uninstall.

| ID    | Sev  | Finding                                                                                                                                             | Status                                                                                                                 |
| ----- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| VM-1  | HIGH | winsw does not create its `<logpath>`; after the switch the service refused to start (`DirectoryNotFoundException`)                                 | done — folder created and vetted first (`pointWinswLogs`)                                                              |
| VM-2  | HIGH | Rollback restored only the account, not the XML: a failed "Dienst härten" left the service stopped, even as LocalSystem                             | done — `restore()` puts the original XML back before the LocalSystem rollback                                          |
| VM-3  | MED  | Log folder created with a recursive mkdir by the elevated CLI followed a junction at `logs` (security review of VM-1 fix)                           | done — service stopped first; one level at a time, link + owner check per level                                        |
| VM-4  | MED  | `service status` always said "not answering": it read `/health` through a `{ data }` envelope it does not have                                      | done                                                                                                                   |
| VM-5  | MED  | `sc config obj= "NT SERVICE\…" password= ""` refused on Windows 11                                                                                  | done — documented form without a password first; tool output now part of the error                                     |
| VM-6  | LOW  | Emptied `SyncVault-Backup-*` folder left on the Desktop after moving the 0.10.0 uninstaller's service DB copy                                       | done                                                                                                                   |
| VM-9  | HIGH | winsw's stop took a PID-reused `csrss.exe` for a child, aborted and left service-main running: port held, every start failed, `/health` still green | done — orphan ends itself on IPC disconnect; port retried 20 s; only a `/health` younger than the start command counts |
| VM-10 | MED  | Uninstall-backup folder created but left empty: `ExecToStack` mixed PowerShell's `#< CLIXML` stderr into the returned path                          | done — NSIS names the folder (date + GUID), the script is judged by exit code only                                     |
| VM-7  | INFO | In service mode the default allowlist resolves against the service profile: every job folder must be granted first                                  | by design — the app's folder notice grants it; the harness does the same through the API                               |
| VM-8  | INFO | Admin-created folders below `C:\` inherit `Authenticated Users: Modify`, so reconfigure correctly refuses to grant them                             | by design (`vetFolderForGrant`) — the owner grants from the app                                                        |

## Fourth round — intensive review of the whole branch (2026-10-04)

Four independent reviews (service lifecycle, auth/API, core engine, app);
every finding verified against the code, fixed test-first. Full
`npm run ci:local` green afterwards (72 e2e incl. `19-mirror-safety`).

| ID        | Sev      | Finding                                                                                     | Status |
| --------- | -------- | ------------------------------------------------------------------------------------------- | ------ |
| ENG-1     | CRITICAL | Destination containing the source: mirror deleted the source as "orphan", run green         | done   |
| ENG-2     | HIGH     | Per-side size filter: backup deleted / stale copy written over the newer file               | done   |
| ENG-3     | HIGH     | Reparse-point files (OneDrive, dedup) silently not backed up                                | done   |
| ENG-4     | MED      | Empty source emptied the destination                                                        | done   |
| ENG-5     | MED      | Two-way reverse copy over a file edited after the scan                                      | done   |
| ENG-6     | MED      | Undo rows batched (crash lost them); no fsync before rename                                 | done   |
| ENG-7..10 | LOW      | Temp sweep by name, partial copy left, retention leaf link, unused adapter, stale comments  | done   |
| AUTH H-1  | HIGH     | Clients used localhost (::1 first) while the service binds 127.0.0.1: token relay           | done   |
| AUTH H-2  | HIGH     | App never reconnected after starting before the service                                     | done   |
| AUTH H-3  | MED      | Challenge rate limit shared by everyone: lockout of paired users                            | done   |
| AUTH M/L  | MED/LOW  | Client tokens in the IP bucket, disconnect revived sockets, stale verify, re-pair, photo    | done   |
| SVC F1    | HIGH     | SCM "running" taken as started; rollback never fired                                        | done   |
| SVC F2    | HIGH     | Not-ready install started a service without its winsw log folder                            | done   |
| SVC F3/F4 | HIGH/MED | Installer: failing old uninstaller Quit without restore; stash deleted unverified           | done   |
| SVC F5/F6 | MED      | Rollback always to LocalSystem, failures swallowed; re-install downgraded a virtual service | done   |
| SVC F7/F8 | MED      | Uninstall-backup and pairing folders created non-atomically                                 | done   |
| SVC F9-11 | LOW      | FullControl for the service SID, read-only grant counted, stale texts                       | done   |
| APP F1    | HIGH     | Preload never exposed getHardening/harden: "Dienst härten" never rendered                   | done   |
| APP F3    | HIGH     | Config restore in service mode wrote an unused DB and reported success                      | done   |
| APP F4-11 | MED/LOW  | Mount race, elevated quoting, false quit warning, workflowId, scan polling, a11y/i18n       | done   |

Known limitation (documented in `installer.nsh`): cancelling while
electron-builder extracts the package Quits inside its own template with no
hook; the next setup run (or `syncvault service start`) restores the service.
