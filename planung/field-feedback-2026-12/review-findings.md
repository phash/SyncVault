# Review findings — feat/field-feedback before 0.12.0

## Review C (engine + app UI)

1. [medium, verified] job-scheduler.ts:321 / sync-engine-service.ts:2849 — watch trigger on a share source saved silently, never runs (default "Automatisch", NEW_JOB_DEFAULTS). Fix: refuse at save (job + workflow routes, builder forces schedule), visible. — **fixed 50d34ac0 3a8dd715 a33dc599**
2. [medium, verified] backup-retention.ts:117-123 — fix sets keepCount=3 on a workflow-wide retention (no destDir) with several backup folders → deletes more than promised. Fix: per-folder retention steps. — **fixed a33dc599**
3. [low] backup-retention.ts:54 covers() — exact string compare vs canonical in core → duplicate retention overriding user's keepCount. Fix: normalise (case/separators on Windows) or don't offer fix. — **fixed a33dc599**
4. [low] network-share-routes.ts:232-256 — allowlist read before await, written after → lost concurrent PUT. Fix: re-read inside transaction. — **fixed 8af1ae9d**
5. [low, verified] sync-engine-service.ts:2421 — share lease released before finishWorkflowRun → row stays running up to 20 s. Fix: finish first, then release. — **fixed 8af1ae9d**
6. [low a11y] FolderAccessNotice modal — Modal rAF steals focus from username field. Fix: Modal keeps focus if already inside. — **fixed a33dc599**

## Review A (UNC / share security)

A1. [medium] file-path-policy.ts:476-551 — link walk: NT-namespace targets (`\??\GLOBALROOT\Device\Mup\…`, `\Device\Mup\…`, `\GLOBAL??\UNC\…`) and unreadable targets fall back to native realpath → SMB as process identity. Fix: fail closed (any non-relative, non `X:\` target = network hop; unreadable target refused). — **fixed ddc8853a**
A2. [medium] watch-roots.ts:65-69, sync-engine-service.ts:214,223 ownWriteRootsInside — realpath of job folders w/o link walk/connection gate; watcher holds session. Fix: through policy walk; skip UNC/unconnected. — **fixed ddc8853a 8af1ae9d**
A3. [medium] network-share-connect.ts:64-66,76 — Remove-SmbMapping -RemotePath removes drive-letter mappings too (user's M:), and non-OK existing mapping treated as not existing. Fix: any existing mapping = not ours; remove only LocalPath-empty mapping we created. — **fixed 8af1ae9d**
A4. [medium] service-account.ts ~315, cli.ts:2995 — hardening LocalSystem→virtual account makes DPAPI blobs unreadable; reconfigure says ready. Fix: re-protect during switch, or flag shares needing re-entry and say so. — **fixed ddc8853a 8af1ae9d ee823781**
A5. [medium] network-share-routes.ts:223-229 + isPathWithinRoot — same share under two names (`\\nas\s`, `\\192.168.1.5\s`) bypasses overlap guard → mirror deletes own source. Fix: refuse registering a share whose resolved addresses + share name match an existing one (and compare resolved identity in overlap guard if cheap). — **fixed ddc8853a 8af1ae9d ee823781**
A6. [low] file-path-policy.ts:530 — per-run plain cache skips lstat of swapped link mid-run. Fix: no cache for the walk or re-lstat. — **fixed ddc8853a**
A7. [low] network-share-connect.ts:176-181,362 — unsaved test reuses existing connection → `ok` for wrong password. Fix: answer "already connected, not verified" or test with a fresh session. — **fixed 8af1ae9d ee823781**
A8. [low] network-share-self.ts:175-181 — IPv4-mapped IPv6 not unmapped before compare; DNS rebind window between check and New-SmbMapping (limited: attacker creds). Fix: unmap; optionally connect by resolved IP. — **fixed 8af1ae9d**
A9. [low] workflow-routes.ts:391 — history fallback probes share rows when lease failed. Fix: exists:null for share rows in fallback. — **fixed 8af1ae9d**

## Review B (CLI / service / installer)

B1. [medium, verified] windows-acl.ts:94-96, service-pairing-deps.ts:327, cli.ts:3636 — role table ignores non-job writers (photo destination, config backup destDir); `/grant:r RX` strips existing Modify; IPC drops `needsWrite`. Fix: pass needed right through `service:grant`, max(role, need); `service grant --modify`; RX via additive `/grant` (never `/grant:r`). — **fixed 46ed5967 49c9b21b**
B2. [low-medium] folder-rights.ts rightFor — parent folder granted RX via /grant:r strips inherited Modify for a child destination. Fix: Modify when any Modify-folder is it or below; never /grant:r a parent of one (moot if B1 drops /grant:r). — **fixed 46ed5967**
B3. [medium, verified] installer.nsh:1395-1400 + cli exit codes — "registered but stopped" reported as "runs as service". Fix: distinct exit codes (installed-not-running vs migration-incomplete); NSIS judges code / RUNNING state. — **fixed 46ed5967 49c9b21b**
B4. [medium] desktop-migration.ts:121, cli.ts afterInstall — app's computed default roots not migrated (service default list empty) → migrated Documents/Desktop jobs fail silently; exit 0. Fix: migrate the app's EFFECTIVE roots used by migrated jobs (folders the jobs use that the app allowed), and non-zero "incomplete" exit + setup message when notAllowed/needsUserGrant non-empty. — **fixed 46ed5967**
B5. [low, verified] cli.ts migrateDesktopConfig ~4497 — process.exit inside afterInstall skips pairing + summary. Fix: return errors. — **fixed 46ed5967**
B6. [low, verified] cli.ts:4875 job/workflow remove — DELETE without keepUndo deletes undo trash; prompt doesn't say. Fix: say so + `--keep-undo`. — **fixed 46ed5967**
B7. [low] cli.ts:1052/1637 + paths.ts — SV_MACHINE_DATA_DIR ignored by install path (redirected ProgramData). Fix: installer sets ProgramData for that nsExec or honour SV_MACHINE_DATA_DIR. — **fixed 46ed5967 49c9b21b**

## Review D (whole branch, independent) — new items only

(D1 = C1, D2 = B6, D3 ≈ A4, D5 ≈ A3/A7) — D5 fixed with A3/A7 (8af1ae9d)
D3+. Record the account that protected a blob (column) so reconfigure/hardeningStatus/migration treat foreign-account blobs as not ready. — **fixed ddc8853a 8af1ae9d ee823781**
D4. [low] config-backup-service.ts restore nulls every secret_blob even on the same machine → all NAS jobs fail after restore. Fix: keep live blob for unc_key present in live DB (same account), null only unknown rows. — **fixed ddc8853a**
D6. [low] installer.nsh svEditMachinePath — PATH entry for a user-writable $INSTDIR → planted syncvault.cmd. Fix: only when $INSTDIR is under $PROGRAMFILES (or ACL is admin-only). — **fixed 49c9b21b**
D7. [note] migration reads %APPDATA% of the elevating account; documented. Also: migrated jobs on UNC need the share registered IN THE SERVICE (shares are not migrated; DPAPI scope differs) — summary must say so. — **fixed 8af1ae9d**

## Security review (automated) on Fix-1

S1. [medium, valid] config-backup-service.ts restore keepSecret — matches on the snapshot's stored `unc_key`; a crafted snapshot row with `unc_root=\\attacker\x` and the live NAS's `unc_key` would bind the live password to the attacker server → password sent there. Fix: re-derive key from the snapshot row's `unc_root` (parseUncPath), drop/null rows where it differs from stored `unc_key`; copy the live secret only when live `unc_root` equals restored `unc_root` (case-insensitive) — also keep live `username`. — **fixed 50d34ac0**
P1. [low, from Fix-1 report] root prober `askNow` may still realpath a local link onto a share (A2 gap). — the prober itself only stats the volume root and the policy calls after it already walk links; the real gap was the temp sweep's async `stat` before the policy — **fixed 50d34ac0 3a8dd715**

Free space (small item): `bavail * frsize` (bsize fallback) — **fixed 50d34ac0**

## Round 2 — fresh security pass

R1. [medium] cli.ts:1798-1808, 4632-4694, desktop-migration.ts:135 — `--migrate-desktop-jobs=<foreign db>`: untrusted DB vouches for itself (effectiveRoots from same DB) → allowlist + NTFS grants on admin-owned folders without confirmation; UNC DB path → admin NTLM. Fix: explicit path that is not the installing user's own default DB → no allowlist extension / no grants unless interactive TTY "y" after listing every root/folder/grant (non-TTY: import jobs only, list what was NOT granted); never use a foreign DB's roots as effectiveRoots; refuse UNC DB path; summary lists every grant made. — **fixed 324e2b5b**
R2. [low] network-share-connect.ts:625 / routes ~405 — unsaved test on a registered root hijacks the registry entry for a concurrent run. Fix: 409 `share-exists` when findByRoot matches. — **fixed 7fb5e0d6**
R3. [low, accepted] unsaved test as reachability/credential oracle from DC position — credentials mandatory, rate-limited 10/min, paired user = delegated control (documented). No change; note in CLAUDE.md pairing rule. — noted in CLAUDE.md 324e2b5b
R4. [low] installer.nsh svInstallServiceIfChosen — clear SYNCVAULT_DATA_DIR, SYNCVAULT_TOKEN, SYNCVAULT_CLIENT_ID, SYNCVAULT_TRUST_DATA_DIR (like NODE_OPTIONS) before the elevated CLI call. — **fixed bdd30f5c**

## Round 2 — verification of fixes (28/32 complete)

N1. [medium] watch-roots.ts:51, job-scheduler.ts:342, sync-engine-service.ts:240/2917/2963 — A2 fix made watch-root/ownWriteRoots resolution synchronous (realpathSync.native) → sleeping NAS on a mapped drive (field: M:) freezes the main process / service event loop. Fix: async (thread pool) walk + resolve, or skip mapped-drive targets there and resolve async after the walk. — **fixed df9f706f** (async policy: resolveSafePathAsync)
N2. [medium] file-path-policy.ts:527-548 — A6 removed the cache → depth × validations lstat per copied file (100k files × depth 6 × ~5 ≈ 3M lstat). Fix: walk the run's ROOTS once per run (fresh at run start), walk only components BELOW the root on each call (fresh each call), keep the mid-run link-swap guarantee for components below the root; measure (05-performance + deep-tree bench vs welle-d baseline). — **fixed df9f706f** (roots walked once, re-walked before every delete batch; bench 600000→360005 lstat, 4264→3385 ms)
N3. [low-medium] network-share-connect.ts:83,455 — own stale drive-less mapping (failed disconnect) treated as foreign → every run 1219 until restart; UPN vs DOMAIN\user mismatch. Fix: registry remembers keys this process created and failed to disconnect → remove + recreate; normalise user names (UPN ↔ DOMAIN\user, case-insensitive) when comparing. — **fixed 7fb5e0d6**
A5-rest. workflow runs need the same alias check as job runs; registration check must fail closed when an existing share's name does not resolve (refuse 409 `share-identity-unresolved` unless no existing share has the same share name). — **fixed df9f706f (workflow runs) 7fb5e0d6 (registration)**
D6-rest: moot — PATH option is new in 0.12.0, no earlier entries exist.
C3-rest: accepted (drive vs UNC spelling of one folder; low).

## Security review (automated) on Fix-4

S2. [medium, valid] file-path-policy.ts — N2 root-walk cache: a root component swapped to a UNC link mid-run is not re-checked before realpath during copies (only before delete batches) → machine-account NTLM for the rest of the run. TOCTOU exists for any walk-then-realpath, but the cache widens the window from µs to the whole run. Lead decision: re-lstat the root's own components on every call (few, cheap); keep below-root fresh; keep the pre-delete re-walk. Re-measure bench + 05-performance. — **fixed cabd9ab2** (root components walked on every call; bench: N2 360005 lstat / ~3452 ms vs now 600011 / ~3090 ms)
S3. [medium, valid] cli.ts R1 confirmation — folder/root strings from the foreign DB printed raw: ESC/CR/bidi sequences can hide entries before the "y". Fix: refuse entries containing C0/C1 controls, DEL, bidi overrides (U+202A–202E, U+2066–2069) before listing; print every listed path via a visible-escaping formatter (JSON.stringify-like). Apply the same formatter to other CLI output of DB/API-sourced names where cheap (job names in remove prompt). — **fixed 6b79cfbb, 2b2e641f** (`safe-text.ts`: escapes + refuses \p{Cc}\p{Cf}\p{Zl}\p{Zp})

## Round 3 — verification of Fix-4 (new problems T1–T9)

T1. [medium] cli.ts:4868/4598 — foreign DB entries imported ENABLED with triggers even without "y" → e.g. foreign `delete` workflow on an already-allowed folder runs. Fix: foreign entries imported `enabled:false`, listed; enabled only after TTY "y". — **fixed 6b79cfbb**
T2. [low-medium] cli.ts:2744 / service-account.ts:434 — reconfigure/"Dienst härten" grants folders of all jobs incl. unconfirmed foreign ones. Fix: grant only folders of ENABLED entries (consistent everywhere: readConfiguredFolders/collectConfiguredFolders/app). — **fixed 6b79cfbb (CLI), 984eb8e8 (app; re-check on switch-on)**
T3. [low] cli.ts:1866 — mapped-drive DB path (`M:\x.db`) and junction swap pass the network check. Fix: refuse when drive root realpath (async) is UNC; read DB from a private copy via handle (copy file by fd to a temp admin-only file, verify the handle's final path is local before reading). — **fixed 6b79cfbb (drive root + private copy), 2b2e641f, 771540e8 (foreign DB only from `%ProgramData%\SyncVault-import`)**
T4. [low-medium] sync-engine-service.ts:1766/1873 — after-connect sweep still sync resolveSafePath over allowed roots, no reachability filter. Fix: async + isReachable filter like 1848. — **fixed c277b329**
T5. [low] file-path-policy.ts:1111 / watch-roots.ts Promise.all — hanging async realpaths exhaust libuv pool. Fix: limit concurrency (per drive letter, e.g. 1 in flight per drive, 2 total) for watch-root resolution. — **fixed c277b329** (drive limiter 2 total / 1 per drive)
T6. [low] network-share-connect.ts:469 — failed disconnect after A8 refusal not markLeftBehind. Fix as described. — **fixed 6c81ef47**
T7. [low] network-share-connect.ts:457 — leftover removal does not verify the mapping is still ours. Fix: compare mapping user with registered account before removing; otherwise treat as foreign. — **fixed 6c81ef47**
T8. [medium] sync-engine-service.ts:315 workflowUncPairs — ignores legacy `localPath` source key → alias check bypass → move onto itself = data loss. Fix: `path ?? localPath` (use the shared collector); add a drift guard that this function uses the same field list as the executor. — **fixed fc549c65**
T9. = S2 (root components re-lstat per call). — **fixed cabd9ab2** (= S2)

## Round 4 — verification of Fix-5 (all low; U1–U9)

U1. watch-roots.ts:43-89 limiter: no per-lookup timeout, queued M: jumps ahead of waiting C:. Fix: per-lookup timeout ~20 s (= unwatchable, logged), drive that timed out skipped 60 s; FIFO fairness. — **fixed c5f4698e** (FIFO part verified: with perDrive 1 a drive-blocked waiter already starts the moment its drive frees — spec pins it; strict head-of-line would undo T5)
U2. network-share-connect.ts:488-494 mappingUser '' (idle SMB connection closed, mapping kept) drops left-behind mark → 1219 every run until restart. Fix: '' keeps the mark; adopted path takes it. — **fixed 60c290bf**
U3. routes/watch-on-share.ts:68-74 sourcePathsOf reads only config.path → use sourceStepPath (drift guard list). — **fixed c249dc93**
U4. cli.ts:2496/2513 entries refused for unsafe name still contribute folders to allowlist/grants. Fix: drop their folders from pending folders and previewGrants. — **fixed 9906852b**
U5. cli.ts:4441 writtenByJobs (enabled only) lets `--read-only` on folder written by a disabled job. Fix: --read-only refusal checks ALL entries. — **fixed 9906852b**
U6. cli.ts:2141 machineProgramData trusts SV_MACHINE_DATA_DIR from env (HKCU) for import folder. Fix: import folder always from known folder (GetFolderPath CommonApplicationData), never env; reject mapped drive. — **fixed 9906852b**
U7. cli.ts:1831 dead sameFile clause; refusal text: "for your own database pass no path". — **fixed 9906852b**
U8. sync-engine-service.ts:1904 isPathWithinRoot sync realpath after probe → lexical compare of canonical results. — **fixed 2dc533b1** (core `isCanonicalPathWithin`)
U9. "Not done" text mentions `job set` but no `workflow set`: add `workflow set <id> --enabled true|false` (minimal, PATCH) or point to the app for workflows — choose minimal CLI command, docs/cli.md. — **fixed 9906852b** (`workflow set --enabled`)
