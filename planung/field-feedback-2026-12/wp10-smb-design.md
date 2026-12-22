# WP10 — Network shares (SMB/UNC) as job and workflow folders

Status: design, 2026-12-08. Proposals 1 and 2 of
`docs/SyncVault-Verbesserungsvorschlaege.md`.

## Problem

A service (virtual account `NT SERVICE\syncvault.exe`) cannot reach a NAS:

- UNC paths are refused by `resolveSafePath` everywhere (structural refine and
  runtime).
- A mapped drive (`M:`) exists only in the logon session that mapped it; the
  service never sees it.
- On the network the virtual account appears as the computer account; a
  workgroup NAS refuses it. There is no way to give credentials.

The field case is a **workflow** (`backup` step, unpacked, `destDir` on the
NAS), not only a classic job, so a new location type for jobs alone would not
fix it.

## Decision: registered network shares, not a new location type

A user registers a **share** once — `\\host\share`, user name (with
domain, `NAS\backup` or `backup`) and password (both mandatory since 10c) — under
`Einstellungen → Ordner & Zugriff → Netzwerkfreigaben`. After that any path
below that share is a valid folder for jobs AND workflow steps, exactly like a
local folder.

Why: one place for credentials (not copied into every job, export and
snapshot), works for every step type without touching the eight path fields,
and matches how admins think ("the NAS share").

## Rules

1. **Path policy.** `resolveSafePath` accepts a UNC path only when
   (a) it is a plain `\\server\share\…` form (device paths `\\?\`, `\\.\`,
   admin shares `X$` and IPC stay refused), (b) its share is registered, and
   (c) it is inside the allowlist (a registered share is added to the
   allowlist as its root when it is registered — the registration is the
   consent, like `autoGrant` for a picked folder). Structural refine (Zod,
   no allowlist) accepts the plain UNC form; runtime enforces (b)+(c).
   Containment/overlap guards keep comparing canonical UNC forms
   (case-insensitive server and share).
2. **Credentials** never enter the jobs/workflows tables, exports, config
   snapshots or logs. Stored in a new table `network_shares`
   (`id, unc_root, username, secret_blob, created_at`); `secret_blob` is the
   password encrypted with Windows DPAPI in the scope of the process that
   runs the engine (service: the virtual account; embedded: the user), via
   PowerShell `ProtectedData.Protect` with the plaintext passed in an
   environment variable (never argv). Config snapshot and uninstall backup
   drop `secret_blob` (same scrub path as `smtp_pass`); restore asks to
   re-enter. `LOGGER_REDACT_PATHS` covers the request body fields.
   API: `GET` lists shares without secrets (`hasPassword: boolean`).
3. **Connecting.** Before a job/workflow run the engine collects the
   registered shares its paths fall under and connects each with
   `New-SmbMapping -RemotePath <root> -UserName … -Password $env:…`
   (no drive letter; the mapping belongs to the service's logon session and is
   visible to the engine process). Already connected with the same identity →
   reuse. After the run: `Remove-SmbMapping -Force` for mappings this run
   created. **Credentials are mandatory (10c, owner decision).** The earlier
   rule "a share without credentials is used as the process identity" is
   removed: the process identity is, in service mode, the COMPUTER account,
   so a password-less share made the service authenticate to a server a
   client named with machine-account NTLM — on a domain controller (the
   field machine) NTLM coercion, the start of a relay attack against the
   domain, triggerable by any paired standard user. `POST` and the unsaved
   test require user + password (400 `credentials-required`), `PUT` cannot
   clear them. A row without a password (10a/10b dev builds, a restore)
   fails every run touching it with `NETWORK_SHARE_CREDENTIALS_MISSING`
   ("enter the password again") before any connect or file. More generally:
   **no filesystem call on a UNC path before a credentialed `New-SmbMapping`
   for its share succeeded in this process** — the connector marks held
   shares in a process gate (`core/models/unc-connections.ts`); the path
   policy refuses an unconnected share (lexical answer only with
   `uncLexical`, for the folder check), the root prober skips it, the
   start-up temp sweep, the own-write-root resolution and the staging probe
   skip share folders, and a share is never watched (file-watcher triggers
   refused). The server name is resolved at registration, in the test and
   before every connect: a name pointing at this machine is `loopback-share`
   / `NETWORK_SHARE_UNREACHABLE`.
   Connect failure = run error `NETWORK_SHARE_UNREACHABLE` with the Windows
   message (access denied / host not found), nothing written.
4. **Test button.** "Verbindung testen" on a share runs, in the engine
   process (so in service mode AS THE SERVICE ACCOUNT): connect, list the
   root, create and delete a probe file, disconnect. Answers
   `ok | auth-failed | unreachable | read-only` — the check proposal 2 asks
   for ("does the service account reach it", not the GUI user).
5. **Platform.** Windows only. On Linux/macOS the settings section says so and
   UNC stays refused (mount the share and use the mount path).
6. **Stability (ENGINE-B1 rule).** Real-sync coverage: unit tests for policy,
   storage, scrubbing, connect orchestration (PowerShell mocked); a Windows VM
   check against `\\host.lan\Data` (the dockur share): register, job run to
   the share, file verified on the share, workflow `backup` step to the
   share, wrong password → loud error, nothing written.

## Out of scope

- `service install --account` (proposal 2, alternative). With per-share
  credentials the hardened virtual account suffices; a custom account would
  re-open the LocalSystem/custom-account paths the 2026-10-03 review closed.
- Linux CIFS mounting.
