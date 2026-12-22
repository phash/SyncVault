# Follow-ups after the second fix run

Items found while the second fix workflow ran. Handle them in the fix-up after
the workflow ends.

## Security: path-based chmod can follow a planted link (TOCTOU)

**Done — f1e9070.** `core/src/sync-engine/plain-file.ts`: open once (O_NOFOLLOW +
O_NONBLOCK on POSIX), prove the handle is the plain file at the name (regular
file, lstat dev/ino = handle's, nlink 1), chmod/datasync on the handle, mask
0o777. Used by the SyncExecutor flush and by copy.ts (`stageCopy`,
`replaceWith`). Specs: symlink + hard-link swap before the chmod (executor and
copy), read-only destination that is a hard link / swapped after the lstat.
Not verified on Windows (fchmod through a read-only handle): VM gate.

Flagged by the automated commit security review.

- `packages/core/src/sync-engine/sync-executor.ts` ~554-596 (commit 1ef9fdb,
  fix for #6): `chmod(tmpPath, (srcStat.mode & 0o7777) | 0o200)` and the
  `datasync`/`chmod` after it act on the path.
- `packages/core/src/workflow/operations/copy.ts` (fix for #106):
  `lstat(dest)` then `chmod(dest, mode | 0o200)` act on the path.

Risk: whoever can write into the destination folder swaps the file for a link
between the check and the `chmod`. A service running as LocalSystem then
clears the read-only flag (or changes the mode) of a file outside the job. The
mask `0o7777` also keeps the setuid/setgid/sticky bits.

Fix:

- Open the file once and act on the handle (`fh.stat`, `fh.chmod`,
  `fh.datasync`).
- POSIX: open with `O_NOFOLLOW`.
- Windows: compare `lstat` against `fh.stat` (`ino`/`dev`) and refuse a
  mismatch or a link. Alternatively, rename the destination aside first,
  because rename never follows links.
- Mask with `0o777`.
- Spec: replace the temp/destination file with a symlink to an outside file
  right before the chmod (inject through the fs seam). Assert the outside file
  keeps its mode and the step reports an error rather than success.

## Security: config restore scrub can be defeated by triggers inside the snapshot

**Done — d85a3a2.** Triggers/views of the copy are compared with those of a
freshly migrated `createDatabase(':memory:')` (today none); anything else is
refused as `not-a-syncvault-db`. Reset keys are read back after the DELETE.

Flagged by the automated commit security review, in
`packages/core/src/backup/config-backup-service.ts` (fix for #45/#97).

The restore copies the snapshot and then runs
`DELETE FROM settings WHERE key = ?` for `RESTORE_RESET_SETTINGS`. A crafted
snapshot can carry its own `BEFORE DELETE ON settings` trigger with
`RAISE(IGNORE)`, so the master token and paired-client hashes survive the
scrub. Any foreign trigger or view then also lives on in the live DB.

Fix:

- Before the scrub, compare `sqlite_master` of the copy against what
  SyncVault creates for that schema version (tables, indexes, the triggers
  and views SyncVault itself creates). Refuse with
  `ConfigRestoreRefusedError` on any extra trigger or view, or at least drop
  every trigger and view that is not ours.
- After the DELETE, re-read the reset keys and refuse if any is still there.
- Spec: snapshot with a `BEFORE DELETE` trigger that does `RAISE(IGNORE)` is
  refused (or scrubbed). The live DB has no foreign trigger afterwards and no
  restored token.

## Security (HIGH): elevated regrant of the staging lock folder skips vetFolderForGrant

**Done — 6cd7209 (lock vet, skip blocked work folder, revoke) + 9ec52a0**
(relative stored work folder refused, `vetFolderForGrant(workDir)`, ACL read
BEFORE icacls: only SYSTEM / Administrators / service SID, else no grant).

Flagged by the automated commit security review, in
`packages/service/src/cli/cli.ts` `regrantStagingLockFolder` (fix for #92).
This breaks the CLAUDE.md hard rule "Elevated grants never cross a privilege
boundary".

`reconfigure` runs elevated and grants the service account on
`<workDir>\SyncVault` after only `lstat` and an owner check on that one
folder. A user-owned parent, or a junction swapped in anywhere on the path
(the parent included), is not checked. The verify-after-grant also returns
without rolling back.

Fix:

- Run `vetFolderForGrant(lock)` and `vetFolderForGrant(workDir)` with
  `grantVetDepsNow()`. These check the policy, link-in-path (realpath equals
  `path.resolve`), and that the ancestor chain is owned by
  SYSTEM/Administrators/TrustedInstaller with no deletable or re-ownable ACE.
- Refuse on any verdict other than null, and on 'missing'.
- Regrant only when `classifyFolders` classified the work folder as granted
  or grantable.
- Reject a relative stored staging dir.
- Read the ACL BEFORE icacls and require only SYSTEM, Administrators and the
  service SID.
- If the check after the grant fails, revoke with
  `revokeServiceAccessArgs(lock)`.
- Specs:
  - a user-owned parent is refused with no icacls call;
  - a link on the path is refused;
  - a failed verify after the grant leads to a revoke call.

## Security (HIGH): config restore checks only triggers and views of the snapshot schema

**Done — 515c0116.** A restore builds a fresh database with `createDatabase()` and
copies only the data of known tables.

Flagged by the automated commit security review on the security-followups
cluster of fix run 4 (`config-backup-service.ts`, `triggersAndViews` and
`assertNoForeignSchemaObjects`).

Only `type IN ('trigger','view')` is compared. A crafted snapshot can still
carry its own DDL in tables and indexes. Examples: a `settings` table whose
column DEFAULT, CHECK or generated column re-creates a reset key, extra
columns, or an extra table. That DDL then becomes the live schema, and a
token can survive the scrub or come back later.

Fix (preferred): never let DDL from the snapshot reach the live file. Create a
fresh DB with the real migrations (`createDatabase()`), then copy the data of
the known tables column by column (`ATTACH` the snapshot read-only and run
`INSERT INTO main.t(cols) SELECT cols FROM snap.t`). Leave out the reset keys
and the tables a restore must not touch (ledger and undo, owner decision #96).
Refuse a snapshot whose `schema_version` is newer than the code. For an older
version, migrate a temp copy first.

Specs:

- A snapshot whose `settings` column carries a DEFAULT or CHECK that plants a token.
- An extra table.
- An extra trigger.
- An index with a WHERE clause.

In each case, the live DB afterwards has exactly SyncVault's own
`sqlite_master` (compare it with a fresh `createDatabase()`) and no token from
the snapshot.

## Workflow copy read side (#2, workflow half)

**Done — 1471227.** copy / move / destination inputs inside a configured
source root go through `resolveSafeReadPath` (executor `safeRead`), and
copy.ts re-checks the read path (`resolveSource`) before the mkdir and right
before the read. Spec: `workflow-executor.read-confinement.spec.ts` (a move
used to delete the outside file too).

## Temp sweep: temps left by finished runs, workflow folders

**Done — b2f3f35.** SyncExecutor `temp-left-behind` / copy.ts
`onTempLeftBehind` (WorkflowExecutor `temp:left-behind`) queue the job or
`workflow:<id>`; interrupted workflow runs and a one-time full pass queue
workflows; their copy/move/destination folders go through the existing guards.

## Fix run 5 — security follow-ups (automated commit security review)

### HIGH: verified-copy.ts deletes a path derived from realpath

Done — 98929bf4

In `packages/service/src/routes/verified-copy.ts`, the catch block runs
`fs.unlink(landed)` with `landed = await fs.realpath(temp)`. If `temp` was
swapped for a link, this deletes the link's TARGET (any file, as LocalSystem).

Fix:

- Never unlink a path derived from realpath. Unlink only `temp`, which removes
  the link itself.
- Before acting, check that `temp` is still the file that was written: lstat
  dev/ino equal to `out` handle.stat ino, and not a link or reparse point.
  Otherwise refuse.
- Final placement uses the handle-verified identity.
- Spec: swap `temp` for a symlink to an outside file before the check. The
  outside file still exists afterwards.

### MEDIUM: harden-first gate covers only new pairings

Done — a1d3f937

The gate in `packages/service/src/auth.ts` refuses only NEW pairings while the
service runs as LocalSystem. Clients paired before that keep full control.

Fix (decision R3 #1 applies): while `serviceAccount === 'localsystem'`,
client tokens do not authenticate, in REST and in the `/ws` token check. Only
the master token works. The app shows "Dienst härten" as the next step,
through the existing needs-pairing / harden UI. Revoking a client stays
possible.

Specs:

- A client token gets 401 with code `harden-first` on REST and on WS in
  LocalSystem mode.
- The same token works under the virtual account.

### MEDIUM: ancestor vetting skips missing ancestors (service-account.ts, R3 #62)

Done — 6ba48ede

The data-dir ancestor walk skips an ancestor whose lstat returns null. If a
missing ancestor sits below a folder where users may create subfolders, a user
can plant a junction there between the vet and the privileged ACL write.

Fix:

- Treat a missing ancestor as a refusal, unless the nearest EXISTING ancestor
  gives no non-privileged SID the right to create subfolders or add files
  (0x4 / 0x2, including inherited ACEs that apply).
- After the chain is created (one level at a time, as today), vet every
  ancestor again (owner, replace rights, realpath equal to path.resolve)
  immediately before each privileged write.

Specs:

- A missing ancestor below a user-creatable folder is refused, with no
  icacls/Set-Acl call.
- A missing ancestor below a protected folder passes.
- A junction planted after creation is refused at the re-vet.

### MEDIUM: tree-hardened marker can be planted as a hard link (cli.ts, R3 #64)

Done — 49b689ba (+ 4f4c1d0f: reconfigure always walks; marker skip only in service-main)

`markerTrusted` in `packages/service/src/cli/cli.ts` trusts the marker if it is
no symlink and its owner is SYSTEM or Administrators. A user who could write
into the data dir before lock-down can hard-link an admin-owned file there.
The recursive walk is then skipped, and user-owned entries stay in the tree.

Fix:

- Trust the marker only as a regular file with `nlink === 1`.
- Read it after the directory lock-down, not before.
- Before skipping the walk, check that no top-level entry of the data dir
  belongs to an untrusted SID.
- Apply the same checks to the `treeHardened` callback in service-main.

Specs:

- A hard-linked marker leads to the full walk.
- A user-owned top-level entry leads to the full walk.

## 5. MEDIUM pack archive name escapes the destination (security review, 2026-11-13)

Done — 7aea135f

`workflow-executor.ts` `case 'pack'` passes `outputName`/`archiveName` unchecked to
`packEntries`; `pack.ts` builds `path.join(destDir, outputName + ext)`. A name like
`../../Users/x/evil` writes the archive outside the validated `safeDest`.
Fix: `PackConfigSchema` refines both fields (no `/` or `\`, no `..`, no drive/colon,
no control chars, not empty after trim); `pack.ts` refuses a name whose
`path.basename` differs from itself and checks `path.dirname(archivePath) === destDir`
(defense in depth for stored workflows saved before the refine). Specs: schema 400,
executor step fails with a clear error, nothing written outside dest.

## 6. MEDIUM run-folder copy failure judged by lstat (security review, 2026-11-13)

Done — 38b00fc4

`backup.ts` `sourceStillReadable` uses `fsp.lstat` + `isFile()`. A source that is a
link to a readable file (the pre-flight follows links) reads as "not readable", so a
DESTINATION failure (ENOSPC, dropped share) is reported as a source skip and the
run folder is kept short instead of failing with `BackupWriteFailedError`.
Fix: open the file, `handle.stat()` must be a regular file, read to the end; only an
open/stat/read failure means "source unreadable". Spec: linked source + failing
destination copy -> `BackupWriteFailedError`, nothing recorded.
