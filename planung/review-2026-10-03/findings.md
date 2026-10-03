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

Status: `done` (commit), `open`, `wontfix` (with reason), `dup` (→ id).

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
| SEC-1   | CRIT | service/auth.ts                | `/%61pi/...` bypasses auth (raw URL prefix check vs decoded routing)                                           | open                                     |
| SEC-3   | HIGH | service/server.ts              | No Host-header check → DNS rebinding                                                                           | open                                     |
| SEC-6   | HIGH | core executor/workflow ops     | Path checked as string, op later → oplock+junction redirect as SYSTEM                                          | open → virtual account + reparse refusal |
| SEC-7   | MED  | core/file-path-policy          | UNC/device check only on raw `\\` `//` prefix; mixed separators pass                                           | open                                     |
| SEC-8   | MED  | core/file-path-policy          | Denylist built from service's own profile; `C:\` hard-coded; packaged `%APPDATA%\SyncVault` not denied (TST-2) | open                                     |
| SEC-9   | MED  | installer.nsh                  | Daemon folder parked in user-writable `$PLUGINSDIR` before `net start` as SYSTEM                               | open                                     |
| SEC-10  | MED  | app main + cli                 | App/CLI trust any listener on 7432 (token sent to a squatter)                                                  | open → challenge in pairing              |
| SEC-11  | MED  | settings-routes                | Generic PUT accepts `smtp_host`, `ai_custom_url` … → secret exfiltration                                       | open                                     |
| SEC-12  | MED  | email-service                  | Port 587 without `requireTLS`                                                                                  | open                                     |
| SEC-13  | MED  | config-backup-service          | `pruneBackups` deletes any folder containing a DB-named file                                                   | open                                     |
| SEC-14  | MED  | backup-routes                  | Config backup copies token/SMTP secret in plaintext to user folders                                            | open                                     |
| SEC-16  | MED  | app electron-main              | `sandbox:false`, `file://` navigation incl. UNC, IPC sender unchecked                                          | open                                     |
| SEC-17  | LOW  | peer-routes                    | `.local` SSRF/open proxy; dead feature                                                                         | open → remove (dead)                     |
| SEC-18  | LOW  | verification/photo/undo routes | Paths not through FilePathPolicy / raw input after validation                                                  | open                                     |
| SEC-19  | LOW  | url-safety                     | Missing private ranges (100.64/10, NAT64, 6to4 …)                                                              | open                                     |
| SEC-20  | LOW  | server.ts                      | Rate limit keyed by IP (all 127.0.0.1) → local lockout                                                         | open                                     |
| SEC-21  | LOW  | cli, registry-helper           | `sc`/`net`/`powershell`/`reg` by bare name                                                                     | open                                     |
| SEC-22  | LOW  | installer.nsh                  | Uninstall Desktop copy of the ProgramData DB contains secrets                                                  | open                                     |
| SEC-DEP | HIGH | deps                           | `npm audit`: 1 critical, 12 high; shipped undici is 7.x not 8.x                                                | open                                     |

## Open — service

| ID     | Sev  | Summary                                                                                                                                     | Status          |
| ------ | ---- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| SVC-3  | HIGH | node-windows `stopparentfirst` sends IPC `shutdown`; service only handles signals → no graceful stop                                        | open            |
| SVC-4  | HIGH | Undo restore checks `backupPath` against the allowlist → always 403 in prod                                                                 | open            |
| SVC-5  | HIGH | Email settings keys mismatch (UI camelCase vs `smtp_*`), `smtpPassword` plaintext in GET, job emails never sent, test button dead (= APP-9) | open            |
| SVC-6  | HIGH | GUI cannot talk to a running service (no token) (= APP-1, TST-10)                                                                           | open → pairing  |
| SVC-7  | MED  | Watcher debounce timers never cleared; run after stop/disable                                                                               | open            |
| SVC-8  | MED  | Running workflow returns `202 {runId:''}` instead of 409                                                                                    | open            |
| SVC-9  | MED  | AI routes without rate limits; 500s echo `err.message`                                                                                      | open            |
| SVC-10 | MED  | Deleting a job doesn't cancel its run; FK errors; orphaned undo files (= CORE-28)                                                           | open            |
| SVC-11 | MED  | Paused run: not cancellable, new run allowed, stale-plan resume (= CORE-21)                                                                 | open            |
| SVC-12 | MED  | `service install` exits 0 without checking start; stale XML on reinstall                                                                    | open            |
| SVC-13 | MED  | `restore` always targets the ProgramData DB                                                                                                 | open            |
| SVC-15 | MED  | Unguarded log writes inside executor event handlers                                                                                         | open            |
| SVC-16 | LOW  | `stopped` never reset → ghost running rows                                                                                                  | open            |
| SVC-18 | LOW  | File log drops Error details (`JSON.stringify(Error)`)                                                                                      | open            |
| SVC-19 | LOW  | Error handler logs raw URL (token)                                                                                                          | open            |
| SVC-20 | LOW  | photo-routes: path in 403, raw paths to `/plan`, exists/copy race                                                                           | open            |
| SVC-21 | LOW  | Config backup to caller folder prunes recursively, secrets readable                                                                         | dup → SEC-13/14 |
| SVC-23 | LOW  | verify false 404 (last 50 runs), sync full-hash, no rate limit                                                                              | open            |
| SVC-24 | LOW  | test-ftp 422 echoes `err.message`                                                                                                           | open            |
| SVC-25 | LOW  | executeSync/Resume duplication; `resolveDataDir` twice; dead RegistryHelper; `wf-run-${Date.now()}` collisions                              | open            |
| INST-4 | LOW  | `net stop` exit 2 = not running OR failed → service not restarted after a failed stop                                                       | open            |

## Open — core

| ID      | Sev  | Summary                                                                                  | Status               |
| ------- | ---- | ---------------------------------------------------------------------------------------- | -------------------- |
| CORE-1  | CRIT | Unreadable source subfolder scanned as empty → mirror deletes backup copies, run green   | open                 |
| CORE-2  | CRIT | Workflow source: one locked subfolder → recursive readdir rejects → 0 files, green       | open                 |
| CORE-3  | CRIT | Case-only rename on Windows deletes the file from the destination                        | open                 |
| CORE-4  | HIGH | Undo trash on C: → `rename` EXDEV → overwrite/delete fail on every other drive (= TST-1) | open                 |
| CORE-5  | HIGH | Pack: header size from stat, bytes read later → corrupt ZIP/TAR if file grows            | open                 |
| CORE-6  | HIGH | One locked file fails the whole archive (7z exit 1, EBUSY)                               | open                 |
| CORE-7  | HIGH | Simple builder multi-source sync workflow unsavable/broken (= TST-11)                    | open                 |
| CORE-8  | MED  | V4/V5 migrations `DROP TABLE runs` with FKs on → cascade wipes logs/undo                 | open                 |
| CORE-9  | MED  | Cancel ignored in retry sleep, wait step, per-file loops                                 | open                 |
| CORE-10 | MED  | Cyclic workflow "succeeds" without running                                               | open                 |
| CORE-11 | MED  | Delete step swallows unlink errors; delete-condition no onError / safe() (= TST-14)      | open                 |
| CORE-12 | MED  | `sweepOrphanTempArtifacts` deletes any `prefix*.tmp` incl. concurrent staging            | open                 |
| CORE-13 | MED  | ZIP without UTF-8 flag → mojibake names                                                  | open                 |
| CORE-14 | MED  | ZIP CRC in JS blocks event loop; ~2 GiB peak                                             | open                 |
| CORE-15 | MED  | Linux copy doesn't preserve mtime → re-copy every run, SyncTwo reverse overwrite         | open                 |
| CORE-16 | MED  | Writes can follow a destination symlink out of destRoot                                  | open                 |
| CORE-17 | MED  | SystemStart job runs on every save                                                       | open                 |
| CORE-18 | MED  | DriveConnect trigger does nothing                                                        | open → remove (dead) |
| CORE-19 | MED  | Retention prunes complete backups to keep partial ones                                   | open                 |
| CORE-20 | MED  | Destination inside source → exponential growth                                           | open                 |
| CORE-22 | LOW  | `*.svtmp-*` leftovers synced (= TST-16)                                                  | open                 |
| CORE-23 | LOW  | Photo organizer: case-sensitive disambiguation; one bad file rejects all                 | open                 |
| CORE-24 | LOW  | Verifier ignores job filters / SyncTwo; no cancel                                        | open                 |
| CORE-25 | LOW  | Restore rollback loses WAL/SHM (= TST-23)                                                | open                 |
| CORE-26 | LOW  | >65,535 ZIP entries → RangeError                                                         | open                 |
| CORE-27 | LOW  | Path policy case-insensitive on Linux; `C:\` hard-coded                                  | dup → SEC-8          |
| CORE-29 | LOW  | Dead VSS/Crypto/remote adapters with latent bugs                                         | open → remove (dead) |

## Open — app / UI

| ID     | Sev  | Summary                                                                        | Status                           |
| ------ | ---- | ------------------------------------------------------------------------------ | -------------------------------- |
| APP-2  | CRIT | AllowedRoots: failed load still allows Add → PUT wipes the allowlist           | open                             |
| APP-3  | HIGH | "Restart service" = `app.exit` → no drain; no confirm                          | open                             |
| APP-4  | HIGH | No `session-end` handling → shutdown jobs never run on Windows logoff/shutdown | open                             |
| APP-5  | HIGH | Progress entry removed only on `job:finished` → stuck at 43 % after error      | open                             |
| APP-6  | HIGH | Jobs page never refetches runs                                                 | open                             |
| APP-7  | HIGH | Failed start silent (Jobs page, editor)                                        | open                             |
| APP-8  | HIGH | Sidebar always "Service läuft"                                                 | open                             |
| APP-10 | HIGH | Simple builder retry after partial save duplicates jobs                        | open                             |
| APP-11 | HIGH | Pipeline editor saves stale graph over another workflow after failed load      | open                             |
| APP-12 | HIGH | `lastEvent` single-slot state loses batched WS events                          | open                             |
| APP-13 | MED  | Ollama poll 2/s exhausts rate limit; no unmount cancel                         | open                             |
| APP-14 | MED  | Every job event blanks Dashboard/Logs                                          | open                             |
| APP-15 | MED  | Workflow runs shown as "Unbekannt"                                             | open                             |
| APP-16 | MED  | Failed settings load + save disables autostart                                 | open                             |
| APP-17 | MED  | Theme / desktop-notification settings do nothing                               | open → theme build, toast remove |
| APP-18 | MED  | Live log keeps first 200 lines; mid-run navigation blank                       | open                             |
| APP-19 | MED  | Adding a workflow-only node to a job can't be saved                            | open                             |
| APP-20 | MED  | LogConsole: failed run shows ✓, empty duration/count                           | open                             |
| APP-21 | MED  | Update events not surfaced outside Update page                                 | open                             |
| APP-22 | MED  | Config restore doesn't wait for running jobs                                   | open                             |
| APP-23 | MED  | ConfirmDialog no focus trap/return                                             | open                             |
| APP-24 | MED  | JobCard status color-only; nested interactive ARIA                             | open                             |
| APP-25 | MED  | FolderAccessNotice checks per keystroke                                        | open                             |
| APP-26 | MED  | Ctrl+Z in a text field undoes the graph                                        | open                             |
| APP-27 | MED  | Compare view unreachable                                                       | open → entry point               |
| APP-28 | MED  | Batch undo restore in parallel                                                 | open                             |
| APP-29 | LOW  | i18n gaps (Help page, tray, dialogs, missing keys, hard-coded ARIA)            | open                             |
| APP-30 | LOW  | Tray ignores paused/skipped; no warning on quit/update with running jobs       | open                             |

## Open — tests

| ID     | Sev  | Summary                                                                        | Status               |
| ------ | ---- | ------------------------------------------------------------------------------ | -------------------- |
| TST-3  | HIGH | Windows path semantics untested on the Linux CI host                           | open                 |
| TST-4  | HIGH | No wiring guard for `undoDir`/`allowedRoots`/`verifyAfterWrite` in the service | open                 |
| TST-5  | HIGH | `applyTestAllowlist` adds `/` → allowlist off in every service spec            | open                 |
| TST-6  | HIGH | e2e E4.3 parses the wrong WS shape; passes regardless                          | open                 |
| TST-7  | HIGH | e2e E3.1/E3.3 tautological assertions                                          | open                 |
| TST-8  | HIGH | `versionBackup`/`retryCount`/`retryDelayMs` stored but unused                  | open → remove (dead) |
| TST-9  | HIGH | SyncTwo `manual` conflicts silently skipped; untested                          | open                 |
| TST-12 | HIGH | Rollback failure after tmp→dest rename swallowed                               | open                 |
| TST-13 | HIGH | Undo restore EXDEV fallback untested                                           | open                 |
| TST-15 | HIGH | Cancel never proven to stop disk writes                                        | open                 |
| TST-17 | MED  | Perf spec asserts 15 s, not the 1.5 s budget                                   | open                 |
| TST-18 | MED  | E3.2 conditional click, weak assertion                                         | open                 |
| TST-19 | MED  | E3.4 reads status before run finalises                                         | open                 |
| TST-20 | MED  | Negative assertions after fixed sleeps (09, 18)                                | open                 |
| TST-21 | MED  | installer.nsh tests are string matches; compile stub with Linux makensis       | open                 |
| TST-22 | MED  | VM harness prints icacls without asserting; no job survival check              | open                 |
| TST-24 | MED  | 17-backup failure test skipped on Windows/root                                 | open                 |
| TST-25 | LOW  | Abort tests check counts only                                                  | open                 |
| TST-26 | LOW  | REL-03 verification after rename                                               | open                 |
| TST-27 | LOW  | Stale comment; workflow runId collisions                                       | dup → SVC-25         |
| TST-28 | LOW  | e2e never checks port 7432 is free                                             | open                 |
| TST-29 | LOW  | `vi.stubGlobal('window')` + `delete globalThis.window`                         | open                 |
| TST-30 | MED  | `tsc -b` does not type-check spec files (found while fixing)                   | open                 |
