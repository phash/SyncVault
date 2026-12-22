# SyncVault command line (`syncvault`)

The command line controls the **SyncVault Windows service**. It talks to
`http://127.0.0.1:7432` and only acts when the service answers there. The jobs
of the **desktop app** (embedded mode, no service installed) live in the app's
own database and are managed in the app; when the app answers on 7432 the CLI
says so and does nothing. To move the app's jobs into the service, see
[Desktop app → Windows service](#desktop-app--windows-service).

On an installed SyncVault the command is `syncvault.cmd` in the install
folder. Run it from a PowerShell **as Administrator**:

```powershell
& "C:\Program Files\SyncVault\syncvault.cmd" status
```

Use `syncvault.cmd`, not `SyncVault.exe` with `ELECTRON_RUN_AS_NODE=1`:
`SyncVault.exe` is a Windows GUI program, so PowerShell does not wait for it
and its output never reaches the console (only `cmd /c` happened to show it).
`syncvault.cmd` sets the Node mode, clears `NODE_OPTIONS` and runs the CLI
inside the console.

To type plain `syncvault …`, put the `bin` folder of the install on `PATH`
(`C:\Program Files\SyncVault\bin`; it holds only a `syncvault.cmd` that hands
over to the one in the install folder — the install folder itself would not
do: `SyncVault.exe` there wins over `syncvault.cmd` and opens the app). Tick
**"SyncVault-Befehl zur PATH-Variable hinzufügen"** on the setup page after the
folder choice (fresh install only, off by default), or pass `/PATH=1` to a
silent setup (`"SyncVault Setup <ver>.exe" /S /PATH=1`). The entry goes into
the machine `PATH` (all users, new consoles); uninstalling removes it, an
update keeps it. By hand: System Properties → Environment Variables → system
variable `Path` → New → `C:\Program Files\SyncVault\bin`. (Not `setx` — it cuts `PATH` at 1024 characters — and
not `[Environment]::SetEnvironmentVariable`, which stores `PATH` as REG_SZ
with every `%SystemRoot%` already expanded.)

In a dev checkout: `npm run build`, then `node packages/service/dist/cli/cli.js <command>`.

## Commands

| Command                                                     | What it does                                                                                              |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `list`                                                      | List the service's jobs                                                                                   |
| `run <job>`                                                 | Start a job now (`<job>`: id, unique id start or exact name)                                              |
| `allow <folder…>` / `allow --list`                          | Add folders to the service's folder list / show the list ([below](#folder-access-allow-vs-service-grant)) |
| `disallow <folder…>`                                        | Remove entries from the service's folder list                                                             |
| `job add --name … --source … --dest … [options]`            | Create a job ([below](#single-jobs))                                                                      |
| `job remove <job> [--yes] [--keep-undo]`                    | Delete a job and its undo trash (asks first; `--keep-undo` keeps the trash)                               |
| `job set <job> [--enabled …] [--cron …] [--name …]`         | Switch a job on/off, change its schedule or name                                                          |
| `job show <job>`                                            | Print a job as JSON                                                                                       |
| `workflow remove <workflow> [--yes] [--keep-undo]`          | Delete a workflow (Sicherung) and its undo trash                                                          |
| `workflow set <workflow> --enabled true\|false`             | Switch a workflow (Sicherung) on or off                                                                   |
| `status`                                                    | Who answers on 7432 (service, app, nothing), job count, last run                                          |
| `logs [--job <id>] [--limit <n>]`                           | Recent log entries (default 20)                                                                           |
| `export [--output <file>]`                                  | All jobs and workflows as JSON (stdout without `--output`)                                                |
| `import <file> [--allow-duplicates \| --replace]`           | Add jobs and workflows from a JSON file (format below)                                                    |
| `backup [-o <dir>]`                                         | Snapshot of the service configuration database                                                            |
| `restore <source> [--service]`                              | Replace the app's database (`--service`: the service's) from a snapshot folder or a `syncvault.db`        |
| `service install\|uninstall\|start\|stop\|status`           | Manage the Windows service (`install --migrate-desktop-jobs[=<db>]`, `--no-pair`: see below)              |
| `service pair --user-sid <SID>` / `clients` / `unpair <id>` | Let a user's desktop app control the service; list / revoke                                               |
| `service reconfigure [--force]`                             | Switch an existing service from LocalSystem to its own account ("harden")                                 |
| `service grant [--read-only\|--modify] <folder…>`           | Give the service account NTFS access to folders                                                           |
| `completion bash\|zsh\|powershell`                          | Shell completion script                                                                                   |

`syncvault <command> --help` shows every option.

## Single jobs

`<job>` is the job's id, the 8 characters `list` shows (any unique start of
the id, 4 characters or more), or its exact name. A name two jobs share is
refused with both ids — give the id then.

```powershell
$sv = "C:\Program Files\SyncVault\syncvault.cmd"
& $sv job add --name "Praxisdaten" --source "D:\praxisdaten" --dest "M:\Backup" --cron "0 1 * * *"
& $sv job set Praxisdaten --enabled false
& $sv job show Praxisdaten
& $sv job remove Praxisdaten --yes
```

`job add` options and what a job gets without them — the same defaults the
app's job builder uses for a new job (one definition in core,
`NEW_JOB_DEFAULTS` in `packages/core/src/models/types.ts`):

| Option                                       | Default                                                                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `--type backup\|sync-one\|sync-two`          | `backup` (copy, never deletes in the destination). `sync-one` = mirror, `sync-two` = two-way               |
| `--cron "<expr>"`                            | none: the job runs when a file in the source changes or is added; required for a source on a network share |
| `--conflict newer-wins\|source-wins\|manual` | `newer-wins`                                                                                               |
| `--delete-orphans` / `--no-delete-orphans`   | on for `sync-one` (a mirror), off otherwise                                                                |
| `--disabled`                                 | off: the job is created switched on                                                                        |

Files and folders whose name starts with a dot are copied by `backup` and
skipped by `sync-one` / `sync-two` (as in the app). The cron expression is
checked with the scheduler's own validator before anything is sent. A job the
service refuses (source and destination nested, a system or network path, a
drive that does not answer) prints the service's message and code and exits with
code 1. After creating the job the command checks both folders: one outside the
service's folder list is named with the two commands that fix it:
`syncvault allow "<folder>"` and `syncvault service grant "<folder>"`
([below](#folder-access-allow-vs-service-grant)) — without them the job
does not run.

`job remove` and `workflow remove` ask `[y/N]`; without an interactive
console (a script, a scheduled task) they refuse unless `--yes` is given. A
running run of the job is stopped first; its run history goes with it, and so
does its **undo trash** (the files its runs replaced or deleted — the question
names how many). `--keep-undo` keeps the trash: its entries stay on the
`Wiederherstellen` page without their job.

`job set` changes only what it is given. `--cron` replaces the job's schedule
and keeps its other triggers (file events, system start); `--enabled false`
switches the job off without touching anything else.

## Folder access: `allow` vs. `service grant`

Two separate permissions; a job folder in service mode usually needs **both**:

| Command                              | What it changes                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `syncvault allow "<folder>"`         | SyncVault's own folder list: which folders jobs may use at all (the app's `Einstellungen → Ordner & Zugriff`). Stored in the service. |
| `syncvault service grant "<folder>"` | Windows (NTFS) rights of the service account on the folder. Without them the service may use the folder but cannot read or write it.  |

```powershell
& $sv allow "D:\praxisdaten" "M:\Backup"
& $sv service grant "D:\praxisdaten" "M:\Backup"
& $sv allow --list
& $sv disallow "M:\Backup"
```

- The list is replaced as a whole. `allow` and `disallow` read the current
  list and send it back complete, so the default folders (Documents, Pictures
  … of the account the service runs as — none for a hardened service) stay in
  it. Until the first change, `allow --list` says the list is the computed
  default; after it, the stored list.
- Whether a folder is covered is the service's answer (the same check the
  app's job builder uses), not the CLI's. A folder inside an entry is already
  allowed and is not added again. A system folder, or a network path on a share
  that is not registered (`Einstellungen → Ordner & Zugriff →
Netzwerkfreigaben`), is refused with the reason,
  and nothing is changed when any named folder is refused.
- `disallow` takes entries as `allow --list` prints them and names the jobs
  that used the removed entry — they stop running unless another entry covers
  their folders.

`service grant` gives the right the folder's role in the service's jobs and
workflows needs: read & execute (RX) for a folder they only read (a backup
source), modify (M) for one they write — or one with a written folder below
it, which inherits the grant — and for a folder no job uses. `--read-only`
asks for RX and is refused for a written folder; `--modify` asks for Modify
regardless (a folder something other than a job writes into: a photo
destination, a config backup — the app passes it for such folders). Both
rights are ADDED to what the folder has: RX never takes away a Modify granted
earlier, so a folder granted Modify by an older version keeps it.

## Export / import format

`syncvault export` writes:

```text
{ "formatVersion": 1, "jobs": [ … ], "workflows": [ … ] }
```

`syncvault import <file>` reads that file, or a bare JSON array of jobs (the
format of versions before 0.10). Every job is sent unchanged to
`POST /api/jobs`; every workflow is sent with only `name`, `description`,
`steps`, `edges`, `triggers` and `enabled`.

A minimal file you can write by hand — one job that copies
`C:\Users\Public\Documents` to `D:\Backup\Dokumente` every night at 02:00
(the same example `syncvault import --help` prints; a test sends it through
the real create schema):

```json
{
  "formatVersion": 1,
  "jobs": [
    {
      "name": "Dokumente sichern",
      "type": "backup",
      "source": { "type": "local", "path": "C:\\Users\\Public\\Documents" },
      "destination": { "type": "local", "path": "D:\\Backup\\Dokumente" },
      "triggers": [{ "type": "schedule", "cron": "0 2 * * *" }],
      "options": { "conflictStrategy": "newer-wins", "deleteOrphans": false }
    }
  ],
  "workflows": []
}
```

Job fields:

| Field         | Required | Values / default                                                                                                                                                                                      |
| ------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | yes      | non-empty; also the duplicate key on import                                                                                                                                                           |
| `type`        | yes      | `backup` (copy, never deletes in the destination), `sync-one` (one-way), `sync-two` (two-way)                                                                                                         |
| `source`      | yes      | `{ "type": "local", "path": "…" }` — local folders, mapped drives (not in service mode) or a folder on a registered network share                                                                     |
| `destination` | yes      | as `source`; must not be the source or lie inside / around it                                                                                                                                         |
| `options`     | yes      | `conflictStrategy`: `newer-wins` \| `source-wins` \| `manual`; `deleteOrphans`: `true` \| `false` (`sync-one` only: delete what is gone from the source); `verifyIntegrity` optional, default `false` |
| `triggers`    | no       | default `[]` (start by hand only). `{ "type": "schedule", "cron": "…" }`, `file-watcher`, `file-added`, `file-deleted`, `system-start`, `system-shutdown`                                             |
| `filters`     | no       | default `{}`; `include` / `exclude` (glob arrays), `minSize` / `maxSize` (bytes), `includeHidden`                                                                                                     |
| `description` | no       | default `""`                                                                                                                                                                                          |
| `enabled`     | no       | default `true`                                                                                                                                                                                        |

`id`, `createdAt`, `updatedAt` (and anything else unknown) are ignored: the
service assigns them, so an exported file imports as new jobs. In JSON a
Windows path needs doubled backslashes (`"D:\\Backup"`). Both drives must be
reachable when you import, or the job is refused (`409`).

By default import never replaces anything: an entry whose name already
exists is skipped (`skipped (exists): …`). `--allow-duplicates` creates it
anyway — the service then has two jobs with the same folders and schedule.

`--replace` replaces a job whose name exists, in place: it keeps its id, so its
run history stays attached, and becomes exactly what the file says (fields the
entry leaves out get the create defaults above, not their old values; the
entry needs `type`, `source`, `destination` and `options`). It is refused for a
job that is running at that moment — run the import again when it has
finished — and for a name that two jobs share. Workflows whose name exists are
still skipped. `--replace` and `--allow-duplicates` cannot be combined.

The command exits non-zero when any entry failed; the others are still
imported.

Imported folders still need access in service mode (next section).

## Desktop app → Windows service

The service has its own database (`%ProgramData%\SyncVault\syncvault.db`). A
freshly installed service starts with **no jobs**; the app's jobs stay in
`%APPDATA%\@syncvault\app\syncvault.db` of the user who ran the app. Once the
service is installed, the app no longer runs its own jobs — it becomes a
window onto the service.

### At install: `service install --migrate-desktop-jobs`

1. Close the SyncVault app (tray icon → Beenden; also in other users'
   sessions). `service install` refuses while the app answers on port 7432 —
   `--force` does not change that; the app is never killed.
2. In a PowerShell **as Administrator**:

   ```powershell
   & "C:\Program Files\SyncVault\syncvault.cmd" service install --migrate-desktop-jobs
   ```

   Without the option, an interactive console asks
   (`Take them over into the service? [y/N]`) when the app has jobs or
   workflows; a script (no console) is never asked and only gets a hint.
   `--migrate-desktop-jobs=<path>` reads another `syncvault.db`. The default
   is `$env:APPDATA` of the account running the elevated prompt.
   Another user's database (or any other file) is **foreign** and is read
   ONLY from the administrators-only folder `C:\ProgramData\SyncVault-import\`
   (the machine's ProgramData; the CLI creates and locks it down, and a refused
   run prepares it). Close that user's app first, then copy the database there
   — the `.db` file alone, directly in that folder:

   ```powershell
   Copy-Item "C:\Users\<name>\AppData\Roaming\@syncvault\app\syncvault.db" C:\ProgramData\SyncVault-import\
   & "C:\Program Files\SyncVault\syncvault.cmd" service install --migrate-desktop-jobs=C:\ProgramData\SyncVault-import\syncvault.db
   ```

   Any other foreign path (a user folder, `C:\Temp`, a subfolder, a network
   path or mapped drive) is refused before it is touched — opening it could
   follow a planted link to another computer and log the administrator on
   there. So is a file in the import folder that is a link (reparse point),
   is not owned by SYSTEM or Administrators, or has a `-wal` / `-shm` file
   beside it (copy a closed database), and every run while the import folder
   holds a link or an entry not owned by SYSTEM or Administrators (remove it;
   nothing is deleted for you). Its jobs and
   workflows are imported **switched off**; its folders, the entries to switch
   on and the NTFS grants are listed (names shown escaped; an entry with
   control or direction characters is refused, and so are the folders only it
   uses) and applied only after `y` at an interactive console. Without that,
   nothing is switched on, allowed or granted, and the install ends with exit
   10 (switch entries on later with `job set <job> --enabled true` /
   `workflow set <workflow> --enabled true`). The import folder is always the
   machine's ProgramData known folder — never an environment variable.
   `--migrate-desktop-jobs-if-present` (what the setup's "Als Windows-Dienst
   einrichten" option runs) takes them over the same way, but a missing app
   database is no error — a fresh install has none.

What happens: the app database is only **read** (never written), before the
service is touched — a database that cannot be read stops the install with
nothing changed. Once the service runs and has proven its identity, the jobs
and workflows are created **through its API** (as `import` does: names the
service has already are skipped; a job of a removed type such as FTP is
refused and reported). The app's stored folder list (`Ordner & Zugriff`) is
added to the service's list. The service's default list is empty, while the
app without a stored list allows Documents, Pictures, Music, Videos, Desktop
and Downloads of its user: a folder a migrated job uses that the app allowed
that way is added to the service's list as that folder (not the whole
Documents). Every folder the jobs use is then checked:
the summary names the folders still outside the list (with the
`syncvault allow …` command), grants the service account the NTFS rights an
administrator may grant (as `service reconfigure` does), and names folders
only their owner can grant (from the app).

Not taken over — it stays in the app's database: the app's **settings**
(e-mail, language, …), its **run history**, its **undo trash** and its
**backup ledger** (so archives the app's Sicherungen wrote are no longer
pruned by retention; delete old ones by hand). **Network shares and their
passwords** are not taken over either (a share password belongs to the app
user's Windows account and the service cannot read it): the summary names the
shares the migrated jobs use — register each one in the service (app:
`Einstellungen › Ordner & Zugriff › Netzwerkfreigaben`), or those jobs fail.
A share user name without `\` or `@` is connected as `<server>\<name>`
(`backup` on `\\nas\daten` → `nas\backup`; a service session cannot log on
with a bare name); enter a domain account as `DOMAIN\user` or `user@domain`.
The service token and pairing are the service's own. If some entries could not be taken over, a folder
is still outside the service's list or only its owner can grant it, or a step
failed, the install ends with exit 10 after the pairing and the summary (the
service is installed and running); running the same command again is safe.

**Exit codes of `service install`.**

| Code | Meaning                                                                                                   |
| ---- | --------------------------------------------------------------------------------------------------------- |
| 0    | The service runs (start confirmed), and everything asked for was done                                     |
| 10   | The service runs, but not everything was set up (jobs, folder list or grants — see the summary)           |
| 11   | The service is registered but did not start (or its start could not be confirmed) — `service start` later |
| 1    | A check refused or a step failed (the message says which); the service may be registered but stopped      |

The setup's "Als Windows-Dienst einrichten" shows one message per code; for
any other code it asks Windows whether the service is running now.

**Pairing.** After a successful install as `NT SERVICE\syncvault.exe`,
`service install` pairs the account that ran the elevated prompt (`whoami
/user`; for an administrator with UAC that is the same user as their desktop
session — started with "Run as different user", it pairs THAT account).
`--no-pair` skips it; a failed pairing does not fail the install and the
summary prints `syncvault service pair --user-sid <SID>`. As LocalSystem
(folders not ready) nobody is paired until the service is hardened.

**Working directory.** The service runs in `<install>\resources` (winsw
`<workingdirectory>`), never in the folder the elevated prompt happened to be
in. Services registered by 0.11.2 or earlier run in that folder (often
`C:\Users\Administrator`, which the service account cannot read). An update
keeps the existing registration; running
`syncvault.cmd service install` once more rewrites it (it keeps the account
and the jobs).

### Manual alternative: `restore --service`

Takes the app's **whole** database over and **replaces** the service's —
including settings and run history:

1. Install the service if not done yet, and let it start once (it creates its
   data folder): `& "C:\Program Files\SyncVault\syncvault.cmd" service install --no-pair`.
2. Close the SyncVault app (tray icon → Beenden). The restore refuses while
   anything answers on port 7432.
3. In a PowerShell **as Administrator**:

   ```powershell
   $sv = "C:\Program Files\SyncVault\syncvault.cmd"
   & $sv service stop
   & $sv restore "$env:APPDATA\@syncvault\app\syncvault.db" --service
   & $sv service start
   & $sv list
   ```

   `$env:APPDATA` is the folder of the account that runs the elevated
   PowerShell. If the app ran under a different (non-admin) account, give
   that user's path: `C:\Users\<name>\AppData\Roaming\@syncvault\app\syncvault.db`
   (older installs: `…\AppData\Roaming\SyncVault\syncvault.db`). A snapshot
   folder from `Einstellungen → Konfigurationssicherung` works as the source
   too.

The restore **replaces** the service database (the previous one is renamed
`syncvault.db.pre-restore-<time>`, not deleted). It takes over jobs, workflows,
settings (including the folder list of `Ordner & Zugriff` if one was saved in
the app) and the run history. It does **not** take over:

- **The service token and paired apps.** The service issues a new token at its
  next start; pair each desktop app again — in the app ("Mit Dienst
  verbinden") or with `& $sv service pair --user-sid <SID>` (the user sees
  their SID with `whoami /user`). A service still running as LocalSystem
  refuses pairing: harden it first (app: "Dienst härten", or
  `& $sv service reconfigure`).
- **Network share passwords** of shares the service database does not know
  (the service keeps the passwords of shares it has registered itself). Enter
  them again under `Einstellungen › Ordner & Zugriff › Netzwerkfreigaben`.
- **The backup ledger and the undo history.** They describe the files on disk
  as the service sees them and come from the service's own database, so after
  the move retention keeps — never deletes — archives the app created
  earlier. Delete those by hand when they are no longer needed.
- **AI API keys.** They are in the Windows keyring of the app's user; enter
  them again. The SMTP password comes along when you restore the app's
  `syncvault.db` directly, but not from a snapshot folder (snapshots drop
  every password) — then enter it again under `Einstellungen → Benachrichtigungen`.
- **Folder access.** In service mode the folder allowlist starts empty (it
  would resolve against the service's own profile): allow every source and
  destination folder with `& $sv allow "D:\Daten" "E:\Backup"` (or under
  `Einstellungen → Ordner & Zugriff` in the paired app). The service account
  also needs NTFS rights on them:
  `& $sv service grant "D:\Daten" "E:\Backup"` for admin-owned folders; a
  folder the user owns is granted from the app (the job builder offers it).
  Without both, a job "does nothing" or fails with an access error.

Then start one job by hand (`& $sv run <job>`) and check its destination.
