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

(Add the install folder to `PATH` to type plain `syncvault …`.) In a dev
checkout: `npm run build && npm link packages/service`.

## Commands

| Command                                                     | What it does                                                                                       |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `list`                                                      | List the service's jobs                                                                            |
| `run <jobId>`                                               | Start a job now                                                                                    |
| `status`                                                    | Who answers on 7432 (service, app, nothing), job count, last run                                   |
| `logs [--job <id>] [--limit <n>]`                           | Recent log entries (default 20)                                                                    |
| `export [--output <file>]`                                  | All jobs and workflows as JSON (stdout without `--output`)                                         |
| `import <file> [--allow-duplicates]`                        | Add jobs and workflows from a JSON file (format below)                                             |
| `backup [-o <dir>]`                                         | Snapshot of the service configuration database                                                     |
| `restore <source> [--service]`                              | Replace the app's database (`--service`: the service's) from a snapshot folder or a `syncvault.db` |
| `service install\|uninstall\|start\|stop\|status`           | Manage the Windows service                                                                         |
| `service pair --user-sid <SID>` / `clients` / `unpair <id>` | Let a user's desktop app control the service; list / revoke                                        |
| `service reconfigure [--force]`                             | Switch an existing service from LocalSystem to its own account ("harden")                          |
| `service grant [--read-only] <folder…>`                     | Give the service account NTFS access to folders                                                    |
| `completion bash\|zsh\|powershell`                          | Shell completion script                                                                            |

`syncvault <command> --help` shows every option.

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
| `source`      | yes      | `{ "type": "local", "path": "…" }` — local folders and mapped drives only, no `\\server\share`                                                                                                        |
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

Import never replaces anything: an entry whose name already exists is
skipped (`skipped (exists): …`). `--allow-duplicates` creates it anyway — the
service then has two jobs with the same folders and schedule. The command
exits non-zero when any entry failed; the others are still imported.

Imported folders still need access in service mode (next section).

## Desktop app → Windows service

The service has its own database (`%ProgramData%\SyncVault\syncvault.db`). A
freshly installed service starts with **no jobs**; the app's jobs stay in
`%APPDATA%\@syncvault\app\syncvault.db` of the user who ran the app. Once the
service is installed, the app no longer runs its own jobs — it becomes a
window onto the service. Take the app's whole configuration over with
`restore --service`:

1. Install the service if not done yet, and let it start once (it creates its
   data folder): `& "C:\Program Files\SyncVault\syncvault.cmd" service install`.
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
- **The backup ledger and the undo history.** They describe the files on disk
  as the service sees them and come from the service's own database, so after
  the move retention keeps — never deletes — archives the app created
  earlier. Delete those by hand when they are no longer needed.
- **AI API keys.** They are in the Windows keyring of the app's user; enter
  them again. The SMTP password comes along when you restore the app's
  `syncvault.db` directly, but not from a snapshot folder (snapshots drop
  every password) — then enter it again under `Einstellungen → E-Mail`.
- **Folder access.** In service mode the folder allowlist starts empty (it
  would resolve against the service's own profile): allow every source and
  destination folder under `Einstellungen → Ordner & Zugriff` in the paired
  app. The service account also needs NTFS rights on them:
  `& $sv service grant "D:\Daten" "E:\Backup"` for admin-owned folders; a
  folder the user owns is granted from the app (the job builder offers it).
  Without both, a job "does nothing" or fails with an access error.

Then start one job by hand (`& $sv run <jobId>`) and check its destination.
