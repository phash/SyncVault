# Changelog

All notable changes to SyncVault are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.12.2] — 2026-12-22

A safety fix for mirrors onto network shares, and error reports that clean
and show your own text too.

### Fixed

- **A mirror no longer deletes its own source over a mapped drive.** When
  source and destination were the same network share, once as a drive letter
  and once under another server name (`M:\praxis\docs` with M: =
  `\\nas\data`, into `\\192.168.1.5\data\praxis`), or two drive letters under
  two server names, SyncVault did not notice the overlap: a mirror could
  delete the source files as extra files and report success. Such jobs, and
  backup jobs that write into their own source this way, are now refused
  before any file is touched.
- **Error report: your own text is cleaned too.** Passwords, user names and
  addresses typed into the description were sent and saved unchanged, although
  the dialog promised their removal. The dialog now also shows title,
  description and all other fields exactly as they are sent.
- **Error report: no lost second report.** A different report sent while the
  first was still on its way was dropped and shown with the first one's
  number. It is now sent after the first.
- **Error report: honest result.** A report the server accepted without
  naming a number counts as sent, and a missing answer says that the report
  may have arrived instead of "server not reachable".
- **Verlauf without sideways scrolling.** With a wide system font (some Linux
  desktops) the table no longer runs past the window edge.
- **`semver` 7.8.6.** The library in the updater had a denial-of-service flaw in
  range parsing (GHSA-rfgr-cjwv-66j6).
- **Help and manual match the app again.** The in-app help names registered
  network shares as the way to a NAS in service mode. The offline manual
  describes the simple job builder, all settings tabs and the real keyboard
  shortcuts.
- **NAS in service mode.** The notes under a folder field and in "Dienst
  härten" no longer tell NAS users to give up the Windows service; they point
  to Einstellungen › Ordner & Zugriff › Netzwerkfreigaben.

## [0.12.1] — 2026-12-12

Error reports and feedback now go to the central MR Development intake,
where they are tracked together with the other products.

### Changed

- **Error reports go to the central intake.** "Fehler an den Entwickler
  schicken" sends to `report.mr-development.de` (protocol `mrd-report-1`)
  instead of SyncVault's own receiver; if that name cannot be resolved or its
  TLS connection fails, `praxiszeit.mr-development.de` is tried once. The
  chosen log items travel as one text attachment. The report number shown
  after sending now reads `syncvault-N`.
- **Fehler or Feedback.** The dialog asks whether you report a fault or give
  feedback; the first line of the description becomes the title. A link
  opens the public list of known problems.
- **Stricter cleaning.** Before the preview, user names in paths, e-mail
  and IP addresses, passwords, keys and tokens are removed with the intake's
  shared rules — the preview still shows exactly what is sent.
- **Clearer answers.** A too-old version, a refused or too-large report, too
  many reports in a short time and an unavailable server each get their own
  message, with the server's reason where it gives one.

Reports from 0.12.0 and earlier still reach the old receiver. The privacy
statement on the website describes both.

## [0.12.0] — 2026-12-09

Feedback from a real installation — a Windows Server acting as domain
controller, backing up every night to a NAS, with SyncVault as a Windows
service — turned into this release: network shares with their own user and
password, a setup that installs the service, more of the service reachable
from the command line, and protection against a backup filling its
destination. Two security reviews of the new share and installer code were
fixed before release.

### Added

- **Network shares with credentials.** A NAS or server folder
  (`\\server\share`) is set up once under Einstellungen › Ordner & Zugriff ›
  Netzwerkfreigaben, with the NAS user and password (both required).
  "Verbindung testen" checks before saving that SyncVault — in service mode:
  the service — reaches the share with these credentials and may write there.
  Folders below it can then be used in jobs and Sicherungen like any other
  folder; SyncVault connects at the start of each run and disconnects
  afterwards, without a drive letter. Typing or picking a folder on a share
  that is not set up yet offers "Freigabe einrichten" right under the field.
  The password is stored encrypted for the account that runs the backups and
  is never shown again. Windows only; on Linux mount the share and pick the
  mounted folder.
- **A hardened service writes to a registered share.** `service reconfigure`
  and "Dienst härten" count a folder on a share with credentials as ready and
  point to "Verbindung testen"; a share whose password was stored under
  another account is named ("enter the password again after hardening").
- **Setup option "Als Windows-Dienst einrichten (empfohlen für Server)".** On
  a fresh install the setup can install the service right away (pre-selected
  on Windows Server; silent: `/S /SERVICE=1`), take over the app's jobs and
  pair the installing administrator. An update never changes the service.
  Without a service the app says "Sicherungen laufen nur, solange SyncVault
  geöffnet ist" and leads to the command that sets it up.
- **Setup option "SyncVault-Befehl zur PATH-Variable hinzufügen"** (fresh
  install into Program Files only, off by default; silent: `/PATH=1`). A new
  console then takes plain `syncvault …`; uninstalling removes the entry. The
  entry is `<install folder>\bin`, which holds only the command — with the
  install folder itself on PATH, `SyncVault.exe` won over `syncvault.cmd`.
- **`service install --migrate-desktop-jobs`** takes the desktop app's jobs,
  Sicherungen and allowed folders into a new service, grants the folders the
  service needs and pairs the installing user. It refuses while the app is
  running instead of killing it. A database from another user or machine is
  imported switched off and allows or grants nothing until confirmed.
- **More command line for the service:** `job add`, `job set` (on/off,
  schedule, name), `job show`, `job remove`, `workflow set --enabled`,
  `workflow remove`, `allow` / `allow --list` / `disallow` for the service's
  folder list, `run` by name, `import --replace`, and a `status` that says
  whether the service, the app or nothing answers. `docs/cli.md` documents
  the export/import format and the move from desktop app to service.
- **Failed runs in the Windows event log** (Windows-Protokolle › Anwendung,
  source `SyncVault`, ID 1001 for jobs, 1002 for workflows and Sicherungen) —
  also without mail notifications.
- **Warning for Sicherungen that never delete old copies.** A Sicherung
  without retention fills its destination over time; the job card, the job
  builder and the pipeline editor say so, and "Nur die neuesten 3 behalten"
  adds the retention after a confirmation. Nothing is changed without your
  click.
- **Free-space check on the destination.** An unpacked Sicherung checks
  before writing that the destination has room for the whole run; if not, it
  stops with a clear error and writes nothing.

### Changed

- **Folder rights follow the folder's role.** `service grant`,
  `service reconfigure` and the app give the service account read-only access
  to folders its jobs only read from and change access only where it writes.
  Rights granted earlier are kept (never reduced); `--read-only` and
  `--modify` override.
- **Jobs that still name an FTP or SFTP folder** (removed in 0.11.0) are
  listed as "not supported" instead of being hidden; they stay editable and
  a run ends with a clear error. Their stored credentials are never shown.
- **A file-change trigger on a network share is refused** when saving; the
  builder offers a schedule instead ("Automatisch" is not available for a
  share source). Such a job stored earlier ends with a clear error instead of
  silently never running.
- **The folder picker** starts in Documents and then in the last folder
  picked.
- **Electron 44.12.2** (Electron 42 is no longer supported) and dependency
  updates that clear the open security advisories.

### Fixed

- **A service installed by an earlier setup ran in the administrator's
  profile folder** and printed its whole configuration to the console.
  `service install` writes the right working folder; run it again on a
  service from 0.11.x to correct an existing one.
- **The command line said "run as administrator"** when the desktop app, not
  the service, was answering; it now says who answers.
- **"Nur die neuesten 3 behalten" on a Sicherung with several destination
  folders** adds one retention per folder instead of one that could delete
  more than promised; an existing retention with its own count is
  recognised.
- **A Sicherung row stayed "running"** up to 20 s after it ended on a share.
- **A sleeping NAS behind a drive letter** no longer freezes the app or the
  service while file-change triggers are set up; a drive that does not answer
  is skipped for a minute.
- **A config restore on the same machine** keeps the share passwords instead
  of making every NAS job fail.
- **The setup reports what `service install` really did:** "installed but not
  running" and "running, but not everything could be set up" each get their
  own message.
- **The share dialog** keeps the keyboard focus in the user field.

### Security

- **No network access to a share before SyncVault has connected to it with
  its own credentials,** so the service never logs on to a NAS — or any other
  server — as the computer account. Folder links that lead onto a network
  path are refused before they are followed, and are re-checked on every
  access during a run.
- **Shares on this computer, and one share registered under two names,** are
  refused; a mirror can no longer delete its own source through an alias.
- **SyncVault never takes over or removes a share connection it did not
  make**, including a drive letter the user mapped.
- **Share passwords are bound to their share and their account:** a crafted
  config snapshot cannot redirect a stored password to another server; a
  password protected by another account is reported, not used.
- **The setup's privileged steps ignore the user's SyncVault environment
  variables**, and the PATH entry is offered only for an install folder
  administrators alone can write to.
- **Taking over another user's desktop database** reads it only from an
  administrators-only folder, never from a network path, and shows its
  folder names safely before asking for confirmation.

## [0.11.2] — 2026-11-15

### Added

- **"Fehler an den Entwickler schicken".** Under Hilfe, Settings › Info and on
  a failed update, a dialog sends the developer a report: your description,
  an optional reply address, program info and — each one shown in a preview
  and deselectable — the last lines of the app and setup logs, the service
  status and the last runs. Passwords, keys and tokens are removed before the
  preview; nothing is sent without ticking "Ich habe geprüft, was gesendet
  wird". The app shows a report number to quote. Without internet the report
  can be saved as a file instead. Reports are stored on the project server
  without the sender's IP address and deleted after 90 days.

### Fixed

- **No "SyncVault kann nicht geschlossen werden" on a domain controller.**
  0.11.1 updated there only after this box was answered with "Abbrechen". The
  setup now runs the old uninstaller itself first and moves the old version
  aside right away when it refuses, so the box no longer appears. A desktop
  shortcut you deleted stays deleted.

## [0.11.1] — 2026-11-15

### Fixed

- **Updates on a domain controller.** On Windows Server acting as a domain
  controller the previous version's uninstaller refused to run (code 1223)
  and every update stopped with "uninstall failed". The setup now moves the
  previous version aside itself, installs, and deletes it afterwards; if the
  install fails, the previous version is put back. The setup log also records
  whether Windows counted the setup as administrator.

## [0.11.0] — 2026-11-13

Three full reviews of the app, the sync engine and the Windows service, and
everything they turned up fixed: about 500 changes, most of them small, some
of them runs that ended green while a file was missing. The portable build,
the FTP target and the unused companion/relay code are gone. Some behaviour
changes on purpose: read **Changed** before updating.

### Fixed

- **Runs that reported success without the data.** A Sicherung over two
  folders with the same file name, names that differ only in case on a NAS,
  read-only source files, files grown since the scan, very long names, one
  protected file failing a whole Sicherung, a pack step that dropped the
  folder paths, copy/move/pack steps that did nothing when their destination
  was not the next step, and an unpacked Sicherung that could leave a half
  folder after a crash (now built as `.tmp` and renamed when complete).
- **Large folders.** Sources with 120 000+ files no longer crash the run or
  freeze the process in the filter step; scans skip excluded folders instead
  of walking them; tar.gz takes files of 8 GB and more.
- **Triggers and scheduling.** Every automatic trigger fires, a change during
  a run gets one follow-up run instead of being dropped, a 02:00 schedule runs
  on the spring-forward night, and Pause holds against automatic starts.
- **Stop and cancel** reach the scan, the drive probe, the packing step and a
  move's verify phase; a cancelled job no longer comes back as "running".
- **Network drives.** A drive that wakes up slowly is asked again instead of
  failing the run, a silent share no longer freezes the window, and checks of
  a sleeping NAS no longer block the main thread.
- **The job builder and the advanced editor** no longer turn a copy job into a
  deleting mirror, drop fields the form does not show, or refuse to save an
  existing job. A second filter pattern can be typed, folders are checked
  before a save, and the editor says why a save was refused.
- **Photo-Sync** handles libraries of thousands of photos, no longer copies
  the whole library again as `-1` files on a re-run, and never copies into its
  own folder.
- **Undo.** The cleanup settings on the Wiederherstellen page are applied, the
  newest entries are listed first, and a restore never replaces a file
  written since the deletion.
- **The Windows service.** Install, update, reconfigure, start and uninstall
  report only what really happened, roll back cleanly, keep a custom service
  account, check subfolders with their own permissions and remove the folder
  grants on uninstall. An update no longer runs the shutdown jobs, and the
  shutdown drive probe takes at most 5 s.
- **Granting a folder to a freshly installed, hardened service.** With nothing
  stored yet the service offered its own profile folders under `C:\Windows`
  as defaults; the app sent them back with every grant and the service
  refused the whole list. Defaults the folder policy refuses are left out.
- **Restoring an exported backup from a folder** works, and a config restore
  the service cannot start on is taken back.
- **App start and recovery.** The app reconnects quickly, recovers a crashed
  or hung window, keeps a page usable when it fails to render, and shows the
  saved language and theme reliably.
- **Mails and notifications.** A warned run is mailed as a warning with its
  reason, mails speak the UI language, SMTP trusts the Windows certificate
  store, and the tray names the job that failed until it succeeds again.
- **Texts and accessibility.** German texts say "Sie" throughout, counts have
  a singular, sizes use the decimal comma, the focus ring and muted text reach
  WCAG contrast in both themes, and dialogs, the run log and the pipeline
  canvas work by keyboard and screen reader. The Verlauf table and the
  Settings tabs fit the default 1200x800 window again.
- **Speed.** Live progress no longer re-renders the whole app, a hidden window
  does no live work, and every page but Dashboard and Jobs loads on demand.

### Added

- **Switch a job or Sicherung off and on** from its card.
- **"Prüfen" in Letzte Sicherungen** re-checks an archive against the hash
  recorded when it was written; the list flags an archive whose size changed.
- **A desktop notification for a failed or warned run,** at most one per job
  until it succeeds again.
- **The Undo page filters by job or workflow.**
- **The run log tells a Sicherung's steps in your language** and opens a
  warned run on its problems.
- **Update checks back off on an offline machine** and can be switched off.

### Changed

- **A pause lifts itself after 24 hours.** "Pausieren" no longer stops every
  automatic run for good when it is forgotten; the job card says when a pause
  has already run out, and the tray drops it.
- **The history is pruned after 90 days by default.** Runs and their log rows
  older than that are removed, and the database file shrinks afterwards. Set
  the period under Einstellungen › "Verlauf aufbewahren".
- **New copy jobs include files and folders whose name starts with a dot**
  (`.git`, `.ssh`, `.env`). The option now says exactly that ("Dateien und
  Ordner auslassen, deren Name mit einem Punkt beginnt") instead of suggesting
  Windows' hidden attribute. New mirror and two-way jobs keep leaving them out
  (a NAS's `.@__thumb` or `.snapshot` folders), and existing jobs keep their
  setting.
- **No pairing while the Windows service runs as LocalSystem.** A paired
  standard user would have controlled a service with SYSTEM rights. Pairing
  answers "harden first", and the pairing notice offers "Jetzt härten".
  Existing client tokens stop working until the service is hardened.
- **The uninstaller backs up to `%ProgramData%\SyncVault-backup`**, readable
  by administrators only, with passwords and tokens removed — never to the
  Desktop. The uninstall dialog names the folder.
- **No in-app update install on Linux.** The `.deb` and AppImage builds report
  a new version and open the download page.
- **SyncVault refuses to start on a damaged database or one written by a
  newer version,** without touching the file, and offers the newest snapshot
  through the ordinary restore. A locked, full or read-only database is named
  as such, not as damaged.
- **A config restore keeps the live backup list and Undo entries,** and
  refuses snapshots from other programs or newer versions.
- **"Bedingtes Löschen" deletes only files that meet every condition you set**
  (a value of 0 means "not set", name patterns ignore case on Windows), and
  every deleted file goes to the Undo page first.
- **A workflow step that replaces or deletes a file keeps the old version on
  the Undo page,** like a sync job does.
- **The compare view is a read-only preview** that names each action. Its
  checkboxes did not change what the run did.
- **Service mode says plainly that your own network drives do not work
  there** and recommends app mode for a NAS destination. Language and theme
  belong to each user; mails have their own language setting.
- **Include and exclude patterns of copy, mirror and two-way jobs ignore
  letter case** (`*.pdf` matches `SCAN0001.PDF`), as a Sicherung's filter
  already did. On an existing mirror, a wider pattern can make a file that
  exists only in the destination an orphan; it goes to the Undo page.

### Removed

- **The portable `.exe` build.** Only the installer is published for Windows.
- **The FTP target** and the "Verbindung testen" endpoint for it
  (`POST /settings/test-ftp`), with the `basic-ftp` dependency. A job or
  workflow that still names an FTP/SFTP folder is refused before save.
- **The companion web page, the mobile API and the relay WebSocket** —
  nothing in the shipped app ever started them.
- **`zod-to-json-schema`**, the local GGUF AI backend (`node-llama-cpp`), the
  job verify route nothing could reach and the unused workflow wizard.

### Security

- **Pairing and client tokens are refused while the service runs as
  LocalSystem** (see above); a photo copy or undo restore can no longer be
  turned into a file write as SYSTEM through a junction.
- **The packaged app enforces its strict Content Security Policy** (the loose
  development policy had shipped), ignores `NODE_ENV` and the test flags, and
  grants the window no browser permission.
- **Privileged steps no longer trust the user's environment:** `service
install` ignores `SYNCVAULT_SERVICE_MAIN` and takes 7-Zip and `ProgramData`
  from the installation and the known folder; the parents of the data folder
  are vetted before any elevated permission change.
- **The service token goes only to a verified service,** never while the
  embedded server is down; the WebSocket refuses a bad token before the
  upgrade and caps frames at 64 KiB; a local flood can no longer cut the app
  off `/health`.
- **Auto-update refuses a signed but older installer.**
- **minimatch 11** (GHSA-g3hv-75wg-m249), and moderate advisories in shipped
  code now fail the security gate.

## [0.10.8] — 2026-11-01

SyncVault looks for updates on its own again while it runs, and a slow
network drive no longer freezes the window at startup.

### Fixed

- **Update check runs while the app keeps running.** Before, SyncVault looked
  for updates once, 30 s after start. An app that lives in the tray for weeks
  never looked again. It now checks every 6 hours. A failed check (for example
  at boot, before the network is up) is retried after 5 minutes instead of
  blocking every check for 6 hours.
- **"Nach Updates suchen" no longer spins forever.** A check that gets no
  answer within 30 s ends with a network error message.
- **Startup no longer resolves job folders on the main thread.** The startup
  clean-up of leftover staging files first waits for each job folder
  asynchronously. A mapped network drive that is still waking up can no
  longer freeze the window while the embedded service starts.

### Added

- **"Zertifikat einrichten" on a signature error.** When an update is refused
  because Windows does not trust the SyncVault certificate, the Update page
  links to the one-time setup guide (`download.html#zertifikat`).
- **Startup diagnostics in `app-*.log`.** The embedded service logs how long
  each start phase took ("Embedded service started") and every main-process
  freeze of 1 s or more in the first 3 minutes ("Main process was blocked").

## [0.10.7] — 2026-10-31

Jobs that copy data now show how fast they are going: right now, on average
over the whole run, and as a small curve.

### Added

- **Transfer speed on the job card.** A running Sicherung or sync shows the
  current speed and the run average ("Jetzt 48.2 MB/s · Ø 41.7 MB/s") with a
  small speed curve. While 7-Zip packs, the current speed is an estimate and is
  marked with "≈"; a large file in flight and a stall are named in words.
- **Transfer speed on the dashboard.** "Läuft gerade" lists every running job
  with its phase, current speed, average and progress.
- **Average speed in the history.** Each finished run stores its byte count;
  the job card ("Letzter Lauf") and the Verlauf table show the run's average.
  Older runs show "—".

## [0.10.6] — 2026-10-31

The tray icon opens SyncVault with a single click, and an update that cannot
replace the old version now says why.

### Added

- **Setup log.** Setup and uninstaller write what they do to
  `C:\Program Files\SyncVault.setup-log\setup.log`: closing a running
  SyncVault, files another program holds open, and the result of the old
  version's uninstaller. Only administrators can write there, an update keeps
  the file, and a real uninstall removes it.
- **Diagnosis when the old version cannot be removed.** An update that stops
  at "SyncVault kann nicht geschlossen werden" without naming a program means
  the old version's uninstaller failed. After "Abbrechen" the setup now checks
  why — programs still running from the install folder, files that cannot be
  deleted and the reason, uninstall entries for all users and for the current
  user — writes it to the setup log and names the log in its message. Nothing
  is changed by the check.

### Fixed

- **A single click on the tray icon opens the window.** Until now only a
  double-click did, although the hint under "Beim Systemstart im
  Infobereich starten" promised a click. The double-click still works.
- **A window minimized to the tray is restored.** Minimizing hides the
  window but leaves it minimized, and showing it again did not restore it.
  The tray icon, its "Anzeigen / Ausblenden" entry, a second start and a
  `syncvault://` link now restore it before bringing it to the front.
- The German label of the option says "Infobereich" like its hint, and the
  Italian label no longer calls the notification area the taskbar.

## [0.10.5] — 2026-10-29

SyncVault no longer opens its window at every Windows login.

### Added

- **Start in the tray at system startup.** When SyncVault starts with
  Windows, the window stays hidden and only the tray icon appears; the
  service and scheduled jobs run as usual. The option is on by default and
  lives in Einstellungen › Dienst next to "Beim Systemstart ausführen". A
  start by the user (Start menu, desktop icon) always shows the window. A
  startup entry registered by an older version is updated once, and a
  startup entry disabled in Task Manager stays disabled.

### Security

- **Electron 42.11.18** (GHSA-jr5w-w6x2-84p9: compromised eMudhra
  intermediate certificates are no longer trusted).
- **Zod 4.6.7** (GHSA-mrhx-c7xc-m3w5: validating an oversized collection
  could exhaust memory) and **undici 8.12.3** (GHSA-xjj6-f33q-929c: denial of
  service via excessive content encodings), both shipped in the service.
- **nodemailer 10.2.1** (GHSA-8c8m-p3m8-cjg8, GHSA-m943-m63m-w62w,
  GHSA-85x2-q946-cp5h: the address parser could read display text as an
  extra recipient), **fastify 5.12.7** (GHSA-389g-gv7q-r4x8: header schema
  bypass) and **fast-uri 3.1.9 / 4.2.3** (four URI parsing advisories),
  all shipped in the service.
- **The e-mail From address must name exactly one mailbox.** A display name
  containing an address, a comment, a quote or a list separator is refused
  when the e-mail settings are saved — independent of what the mail library
  makes of it. A quoted name such as `"Praxis, Dr. Müller" <…>` stays
  allowed.
- The startup-entry switch in the settings accepts only a true/false value
  from the window, like the "start in the tray" switch next to it.
- Build and development tools: Vitest 4.1.12 (GHSA-qxg6-89mg-rqv8,
  GHSA-xp26-3454-mjgp), Vite 8.3.5, Storybook 10.6.3, undici in
  node-gyp / jsdom / @electron/get. None of them are shipped.

## [0.10.4] — 2026-10-11

A failed Sicherung can no longer go unnoticed, a running job shows what it is
doing, and packed backups are built locally and only count once the copy on
the destination matches by SHA-256.

### Fixed

- **Runs of a Sicherung did not appear anywhere** — not in the history
  (Verlauf), not on the Dashboard, not in the tray. A Sicherung that failed
  every night was invisible in the app; that is how the network-drive failure
  fixed in 0.10.2 went unnoticed for weeks. Every Sicherung run now has its
  own entry with status (success, warning, error, cancelled, skipped),
  duration, files, archive size, the cause of an error and the full run log.
  The job card and the Dashboard show the latest run of every job and
  Sicherung, however old it is, and a run that was merely skipped never hides
  a failed one. Deleting a Sicherung removes its runs; the list of archives on
  the destination stays.
- **The live log of a running job was nearly unreadable in the light theme**
  (contrast 1.07:1). The log and the run summary are now a dark console with
  readable colours in both themes; every text colour is checked against
  4.5:1 by a test.
- **The status dot of a running Sicherung flickered.** With "reduce motion"
  (common in remote-desktop sessions) every animation was shortened to almost
  nothing but kept repeating, which turned it into a strobe. Under reduced
  motion animations now stop; otherwise the dot pulses calmly.
- **"Aktive Jobs" on the Dashboard counted enabled jobs and led nowhere.** It
  is now "Aktivierte Jobs" and opens the job list filtered to them.

### Added

- **A running Sicherung shows what it is doing:** "Läuft seit 02:14 · Schritt
  2 von 3: Archiv packen (7z)", a progress bar with real percent and the file
  being packed (from 7-Zip), and "Letzte Aktivität vor n s" so it is clear it
  is alive. The Dashboard has a "Läuft gerade" card and lists running
  Sicherungen with the same live view.
- **Work folder for archives** (Einstellungen › Ordner & Zugriff). A packed
  Sicherung (7z, zip, tar.gz) is built locally — by default in `C:\temp`
  (Windows) or `/tmp`, in service mode in `%ProgramData%\SyncVault\staging` —
  then copied to the destination in one piece, read back there and compared by
  SHA-256 before it counts. The hash is stored with the backup. A copy that
  fails or does not match is retried from the local archive (never packed
  again); if it still fails, the run ends as an error and older backups stay
  untouched. Free space is reserved before anything is written. SyncVault
  works in its own locked subfolder (only the account, SYSTEM and
  Administrators; `0700` on Linux) and never deletes anything it did not
  create.

## [0.10.3] — 2026-10-11

Updates that stopped with "SyncVault kann nicht geschlossen werden" now say
what is in the way, and in one case found in the field they no longer stop
at all without saying why. Background (German):
<https://syncvault.mr-development.de/blog.html>.

### Fixed

- **An update stopped with "SyncVault kann nicht geschlossen werden" and then
  "Failed to uninstall old application files: 2"** when another program —
  a virus scanner, a backup or sync tool, Explorer — held a file in the
  SyncVault folder open. SyncVault itself was not running at all. The
  installer now checks for such files before it removes the old version,
  tries again for a few seconds, and then names the files and explains how
  to find the program (Resource Monitor). Reproduced and tested in a Windows
  11 VM with a file held open from outside the folder.
- **A single program left running in the SyncVault folder was overlooked.**
  The update check counted the programs with a method that, in Windows
  PowerShell 5.1, reports nothing for exactly one program. The installer
  then carried on into files that were still in use. Tested in a Windows 11
  VM with one and with two blocking programs.
- **"SyncVault kann nicht geschlossen werden" named no program**, although
  0.10.2 was meant to list them. The list came from a second, later search
  that could fail or come up empty. The search that decides now also
  writes the list, and the message appears only right after a search that
  still found something. When there is no list, the message says so, with a
  code — so a screenshot shows which check stopped the update.
- **Closing SyncVault for an update could hang** when it ran under another
  user account: the installer's first attempt asked for a confirmation that
  nobody could give. It now ends the program without asking, never its own
  process, and only programs in the SyncVault folder itself.
- **A Linux package could be built without its database module.** When
  compiling it for Electron failed, the build logged the error and carried
  on. A failed compile now stops the build, and every package is checked
  for its native modules (present, built for the right system and for
  Electron) before it is finished. The 0.10.2 packages on the website were
  checked by hand and are complete.

### Known issues

- **Runs of a Sicherung do not appear in the history (Verlauf), failed ones
  included.** Workflows have no `runs` row; the backup list shows only
  archives that were written. A Sicherung that fails every night is
  therefore invisible in the app — check the destination folder after an
  update. This is how the network-drive failure fixed in 0.10.2 went
  unnoticed.

## [0.10.2] — 2026-10-10

Backups to a network drive work again, a folder picked in the dialog is
ready to use, and every job card says in plain words what the job does.

### Fixed

- **Every backup to a network drive failed** with "UNC/device paths are not
  allowed" — even with the folder granted. Affected: every Sicherung to a
  mapped drive since 0.9.0, which re-checks the destination before writing;
  copy and mirror jobs there ended as Warning with an error per file. Windows reports a path on a mapped
  drive (`net use M: \\nas\backup`) in its network form, and SyncVault
  refused its own answer when it checked the destination a second time
  before writing. The drive letter is now kept. A network path typed as
  `\\server\share` stays refused, and so does a local link that points to a
  network share. Tested in a Windows 11 VM with a share mapped to `M:`.
- **A folder picked with "Durchsuchen" still had to be granted** with a
  second click nobody mentioned, or the job failed at night. Picking a folder
  in the dialog now grants it; a typed path keeps the grant button.

### Changed

- The job cards on the Jobs page show a short summary in small print, for
  example "Spiegeln von D:\daten nach M:\backup" and "Täglich um 03:00".
- When the installer cannot close SyncVault ("SyncVault kann nicht
  geschlossen werden"), the message now names up to five programs that are
  still running from the SyncVault folder.

### Security

- `simple-git` is pinned to 4.0.2, and `concurrently` and `source-map-js` are
  updated, for new `npm audit` advisories.

## [0.10.1] — 2026-10-04

Fixes the update that could not be installed while SyncVault ran as a Windows
Service, and everything a full review of the service mode, the sync engine
and the app turned up afterwards. Tested by updating a running 0.10.0 service
in a Windows 11 VM: update, hardening, real syncs before and after, restarts,
uninstall.

### Fixed

- **"SyncVault kann nicht geschlossen werden" — the update over a running
  service failed.** The installer now stops the service itself, keeps its
  files across the old uninstaller, and starts it again — also when the
  update is cancelled or fails.
- **The service died on every start after the first** (its database was left
  with no permissions). Folder permissions are now set without that trap.
- **A sync could delete your source folder.** With the source inside the
  destination folder, a mirror took the source files for leftovers in the
  destination and deleted them — and reported success. Such jobs are now
  refused when saved and when run, and the form says why.
- **A size filter could delete a backup** or copy an old small copy over a
  newer file. A file the filter leaves out is now left alone on both sides.
- **An empty source no longer empties the destination** (an unplugged drive
  whose folder still exists). The deletions are held back and the run ends
  with a warning.
- A two-way sync no longer overwrites a file that was edited while the sync
  ran; undo entries survive a crash; files are flushed to disk before they
  replace the old version.
- The service could be left running unnoticed by Windows after a restart,
  blocking every new start. It now ends itself when Windows' service wrapper
  goes away.
- `syncvault service status` no longer reports a running service as not
  answering.

### Security

- The app and the command line talk to the service only through
  `127.0.0.1`. Through `localhost` another program on the same PC could
  answer first and obtain the access key.
- New installs run the service under its own restricted account
  (`NT SERVICE\syncvault.exe`) instead of SYSTEM. Existing installs keep
  their account; the app offers **Dienst härten** once every job folder is
  reachable for the restricted account.
- Standard users connect their app to the service once, with an
  administrator's approval (pairing); every paired user can be listed and
  revoked.
- Backup copies of the service database are kept in a folder only
  administrators can read, no longer on the Desktop.

### Changed

- The app keeps reconnecting to the service instead of giving up when it
  started first, and no longer warns that quitting stops running syncs when
  the service runs them.
- Removed the unused SFTP, S3 and OneDrive adapters, the volume shadow copy
  provider and the encryption provider; no sync path used them.

## [0.10.0] — 2026-09-22

Makes the folder allowlist reachable. SyncVault has only ever been allowed to
read and write inside a fixed set of folders under your user directory, and
until now nothing in the app could change that set — so a backup onto an
external drive could not be set up at all.

### Added

- **Einstellungen › Ordner & Zugriff.** Lists the folders SyncVault may use,
  adds one through the normal folder dialog, and removes one behind a
  confirmation that names the jobs which will stop working. A folder the
  operating system protects is refused with an explanation rather than
  accepted and quietly ignored.
- **A folder that needs access says so in the job form.** Choosing a folder
  SyncVault may not use — an external drive, a second partition, a network
  share mapped to a drive letter — now shows a note with a _Ordner freigeben_
  button right under the field, while the job is still being written.

### Fixed

- **A job could be created that was never able to run.** The folder picker
  accepted any folder without comment and the job saved cleanly; the refusal
  appeared only afterwards, in the live log of a run that failed. The message
  then suggested picking a folder inside the user directory, which is the
  wrong advice for the most ordinary backup there is.
- **A protected folder can no longer be added as an allowed folder.** It used
  to be stored and listed as though it had been granted, while every path
  inside it was still refused.

## [0.9.1] — 2026-09-07

A review pass over everything 0.9.0 shipped, plus the Windows Service work that
followed it. No new features; seven defects closed, each with a regression test.

### Fixed

- **Saving a job could fail without saying so.** In the advanced job editor, a
  failed save was caught and discarded: the page navigated away on success and
  simply sat there on failure, so the only hint that the job had NOT been
  created was the absence of a navigation you had no reason to expect. A job you
  believe exists but does not is a backup that never runs. The editor now says
  plainly that nothing was created.
- **"Starten" on the dashboard could fail without saying so.** Same shape: the
  card looked unchanged and you walked away believing a run was in progress. It
  now says the run could not be started.
- **`syncvault service status` reported a running service as stopped** on any
  Windows whose display language is not English. It parsed `sc query` output,
  which is localised (`STATUS : 4  WIRD AUSGEFÜHRT` on a German install); it now
  asks WMI, whose service state is language-independent.
- **`syncvault service install` reported a failed install on a successful one**
  and exited before starting the service. It asked the Service Control Manager
  about the display name `SyncVault`, but the service is registered as
  `syncvault.exe`, so the check always came back "no such service".
- **The service now refuses to start with a clear message when its port is
  taken** — usually because the desktop app is open — instead of dying with a
  bare error in a log file. It deliberately does not fall back to the instance
  holding the port: that instance serves a different database, and running the
  wrong backups while reporting success is worse than not starting.
- **The service's refusal message is readable in a Windows console again.** It
  used typographic dashes that arrived as `?"` in the service log, and its
  remedy command contained a `<dir>` placeholder instead of the real path.
- **A 7-Zip backup can no longer be pointed above its own source folder.** The
  archive list refused absolute paths but not `../`.

### Security

- **The AI licence key is no longer returned in clear** by `GET /api/settings`,
  and can no longer be written through the generic settings endpoint, bypassing
  the one that validates it.

### Changed

- Notification dismiss buttons are labelled in the app's language rather than
  always in English.

## [0.9.0] — 2026-09-07

Adds **Sicherung**, a backup job mode built for the case the sync modes never
covered well: several folders, one destination, a dated archive per run, and
only the last N kept.

### Added

- **Sicherung job mode.** Pick one or more source folders and one destination,
  choose 7-Zip / ZIP / tar.gz / unpacked, give the archive a name pattern with
  date placeholders (`meinesicherung_%YYYY%MM%DD`), and say how many backups to
  keep. A run at 03:00 produces `meinesicherung_20260905.7z`; the fourth run
  removes the oldest. Unpacked runs produce a dated folder with one subfolder
  per source, so a run stays one unit.
- **7-Zip ships with the app.** A `.7z` backup works on a machine with no 7-Zip
  installed. The binary is downloaded at build time against a pinned SHA-256
  cross-checked against two independent sources, and verified again on every
  build.
- **"Letzte Sicherungen" list** in the job detail: when each backup ran, what it
  is called, how big it is, whether the file is still there, and which entries
  the next run will remove. It also states plainly that a failed run leaves no
  entry, so an unchanged list is not a clean bill of health.
- **Name collisions never overwrite.** A second run on the same day produces
  `_2`, `_3`, … The first archive is left untouched.

### Changed

- The old **"Zip-Backup" mode is now "Sicherung"**. Existing zip jobs keep
  running unchanged and open in the builder as a Sicherung with unlimited
  retention.
- **Exclude patterns now match the folder path in a Sicherung.** Excluding
  `node_modules` excludes the folder's contents, not just a file of that name.
  Copy and mirror jobs still match on the file name alone — aligning them
  changes what `deleteOrphans` removes on the next run and needs its own
  release.
- **Cold start is faster.** Only the active language is loaded at startup; the
  other four load when selected. The main bundle went from 135 KB to 87 KB gzip.
- **Archive entry names are sanitised.** A file whose name would resolve outside
  the extraction folder on Windows (`..\`, trailing dots or spaces, a
  drive-letter prefix) is stored under a safe name, and the run reports how many
  were renamed.
- **Windows service mode refuses to start** when `%ProgramData%\SyncVault`
  already exists and is owned by neither SYSTEM nor Administrators, rather than
  adopting a database it cannot trust. `SYNCVAULT_TRUST_DATA_DIR=1` overrides.

### Fixed

- A backup that could not finish writing no longer reports success. Previously a
  full disk or a disconnected destination mid-run produced a partial folder that
  counted as a good backup — and retention then deleted a complete older one to
  make room for it.
- A source folder that is gone, unreadable, or not a folder now fails the run
  instead of quietly producing an empty backup.
- `tar.gz` no longer truncates entry names at 99 bytes, which silently collided
  two files inside one archive.
- A `.7z` request no longer falls back to writing a ZIP under a `.7z` name.
- **Windows Service mode works in an installed SyncVault.** It never had:
  `syncvault service install` resolved its own location from a URL path
  (`\C:\Program%20Files\...`), then died with `ENOTDIR, not a directory`
  because `node-windows` tried to create its wrapper folder inside `app.asar`.
  The wrapper, the service XML and the service logs now live in
  `<install>\resources\daemon`, the registered service is started as a Node
  process rather than the GUI, and the install is verified against the Service
  Control Manager instead of being reported as successful unconditionally.
- **There is now a `syncvault` command.** The installer ships `syncvault.cmd`
  next to `SyncVault.exe`, so
  `& "C:\Program Files\SyncVault\syncvault.cmd" service install` works from an
  Administrator PowerShell. Previously the documented command existed nowhere
  on disk.

## [0.8.1] — 2026-06-27

Bugfix release focused on how the auto-updater reports failures.

### Fixed

- **Update failures are now actionable.** A failed update used to show
  "Update fehlgeschlagen" with no useful detail: the renderer's
  download/check error handlers overwrote the real `update:error`
  message with a generic string, and the underlying electron-updater
  failure (e.g. a post-download code-signature rejection) was never
  written to `app-*.log`. Update errors are now categorized
  (signature / checksum / network / not-found), shown with a friendly,
  actionable message plus the raw technical detail, and persisted to the
  log via the injected logger.

### Added

- **Manual download link on the Update page.** When the auto-updater
  cannot finish (e.g. the downloaded build is rejected by signature
  verification), the Update page now links to the website download page —
  both as a recovery action in the error card and as a persistent footer
  link — across all five locales.

## [0.8.0] — 2026-06-23

Feature release. Headline is the **SimpleJobBuilder** — a sentence-style,
template-driven job-creation flow that becomes the default way to create
a sync job, keeping the node/pipeline editor available as an opt-in
"advanced" mode. This release also folds the config backup/restore line
(developed across the local v0.6.x cuts) onto the public master together
with the v0.7.0 dependency-refresh / node-cron 4.5 maintenance work. Full local
gate green (vitest 2257 passed / 11 skipped, lint 0 errors, 58/58 Playwright
e2e passed, `npm audit --omit=dev` clean).

### Added

- **SimpleJobBuilder as default job creation.** Sentence-/template-style
  form that maps directly to the job payload, with starter templates and
  full i18n across the five locales. The node/pipeline editor is retained
  as an opt-in advanced mode. Covered by a real-sync e2e that creates a
  job through the builder and asserts against the destination filesystem.
- **Config backup & restore.** `ConfigBackupService` (create / list /
  prune / restore with manifest + schema-version guard) in core; `POST
/api/backup` create + list routes (rate-limited, auth-gated) and
  `syncvault backup` / `syncvault restore` CLI commands in the service; a
  Backup & Restore settings section with IPC in the app. The config is
  snapshotted before an update is installed, and the embedded server is
  always restarted after a restore.

### Changed

- **NSIS uninstall** now offers an opt-in backup and opt-in data removal
  instead of unconditionally leaving or wiping app data.

### Fixed

- **Pipeline canvas zoom** is capped and re-fits when a node is added, so
  the advanced editor no longer over-zooms on the first node.
- **Restore safety** — restore prevents stale-WAL replay and rolls back on
  copy failure; `listBackups` is hardened against corrupt manifests.

### Internal

- Merges origin's v0.7.0 maintenance line: Dependabot production + dev
  groups, `node-cron` 4.5 `ScheduledTask` named-export compatibility fix,
  Electron 42.4.1, and the self-hosted download/marketing website.

## [0.7.0] — 2026-06-22

Dependency-refresh / maintenance release. Folds both Dependabot groups
(production + dev) into a single cut and adapts the code to a breaking
TypeScript API change in node-cron 4.5. No product-facing feature
changes relative to v0.6.2. Full local gate green (vitest 2208,
lint 0 errors, e2e 55 passed, `npm audit` HIGH+ clean).

### Changed

- **Production dependencies** — `undici` 7 → 8, `@aws-sdk/client-s3`
  → 3.1074, `node-cron` 4.2 → 4.5, `nodemailer` → 9.0.1,
  `@xyflow/react` → 12.11, `cron-parser` → 5.6.
- **Dev dependencies** — `@types/node` 25 → 26, `@types/minimatch`
  5 → 6, `typescript-eslint` → 8.62, Storybook → 10.4, `electron`
  → 42.4.1, `lint-staged` → 17.0.8, `memfs` → 4.57.

### Fixed

- **node-cron 4.5 type compatibility.** node-cron 4.5 moved
  `ScheduledTask` from a property of the default-export namespace to a
  standalone named type export. `job-scheduler.ts`,
  `sync-engine-service.ts`, and the scheduler spec now import the named
  `ScheduledTask` type instead of `cron.ScheduledTask`. Runtime cron
  scheduling/validation behaviour is unchanged (`cron.schedule` /
  `cron.validate` still resolve on the default export).

### Internal

- ESLint now ignores the gitignored `.remember/` local tooling
  directory so stray handoff artifacts no longer break the lint gate.

## [0.4.2] — 2026-04-17

Audit-response release. Two passes of intensive review (UI/UX,
Security, Functional, Clean-Code, Tests) produced 55 findings; the
20 highest-priority ones closed here. Follow-up re-review fixed a
symlink-race in the fix itself + hardened unrelated paths.

### Security

- **SEC-C1/C2** — Companion PWA and relay WebSocket default OFF.
  New `enableCompanion` / `enableRelay` server options. Identity-
  pairing flow (SEC-L09) still has to land before these protocols
  are shippable by default.
- **SEC-C3** — `/ws` fails closed when `auth_token` is unset.
  Uses `timingSafeEqual` for the token comparison.
- **SEC-H1** — FTP/SFTP credentials scrubbed from every API
  response, Pino log record, and the peer-export payload.
- **SEC-H2** — `PUT /api/settings` derives its forbidden-keys list
  from `SENSITIVE_KEYS`, closing the back-door where `smtp_pass` or
  `ai_mistral_key` could be written via the generic endpoint.
- **SEC-H3** — `/docs` (Swagger UI) moved under `/api/docs` so the
  bearer-auth hook covers it. Defaults to disabled unless
  `SYNCVAULT_ALLOW_DOCS=1` is set.
- **SEC-H4** — Legacy AI scrypt ciphertext is overwritten with ''
  on decrypt failure. Previously the blob survived in SQLite and
  remained recoverable via COMPUTERNAME-derived key.
- **SEC-H5** — `shell.openExternal` rejects `http:` by default;
  only `https:` and `mailto:` pass. Opt-in via
  `SYNCVAULT_ALLOW_HTTP_OPEN=1`.
- **A-1 (re-review)** — `POST /api/photo-sync/execute` uses
  realpath-canonicalised paths for every fs op and re-validates
  after mkdir, closing a TOCTOU symlink-race window.
- **A-3 / B-3 (re-review)** — Global Fastify `setErrorHandler`
  strips raw `err.message` from 500 responses. Clients receive
  `{ error, code }` — full stack only in the server log.
- **B-7 (re-review)** — `/api/peers/:id/jobs` uses
  `redirect: 'error'` to close an SSRF chain where a compromised
  peer could 302 to a public URL.

### Fixed

- **B1** — `POST /api/undo/:id/restore` physically restores the
  backup file (was a silent no-op). Handles cross-volume rename via
  copy+unlink fallback, recreates parent directories, validates
  paths against the runtime allowlist. **409 `target-exists`**
  guard for `action='delete'` undos prevents silent clobber when
  the user recreated a file at the same path.
- **B2** — Non-local jobs (FTP/SFTP/S3/OneDrive) are rejected at
  the API with `400 adapter-not-wired`. JobEditor hides non-local
  options for new jobs and shows a warning banner on legacy ones.
- **B4** — Removed stub workflow step types `compare`, `encrypt`,
  `version-backup`, `email`. `encrypt` was an active safety lie
  (files copied in clear). Legacy workflows get annotated with
  `legacyStepTypes[]` on GET — Pipeline Editor renders a warning
  banner.
- **B3** — AI chat renamed "AI Job Creator" → "AI Assistant"
  across 5 locales. Welcome message clarifies the feature does not
  auto-create jobs.
- **FS1** — `PhotoOrganizer.organize()` scans subdirectories
  recursively. Camera imports under `DCIM/100MSDCF/…` were silently
  ignored before.
- **FS2** — New `POST /api/photo-sync/execute` endpoint + "Organize
  files" button. Applies the computed plan on disk with per-file
  result reporting and an overwrite toggle.
- **S4 (re-review)** — Startup sweeps orphan `status='running'`
  run rows. After a crash the Dashboard no longer shows a ghost
  active job.
- **FU1/FU2/FU3** — AI system prompt no longer mentions removed
  workflow steps; CLAUDE.md "Release build" section version-neutral;
  `[gelöscht]` German log string replaced with language-neutral
  `(deleted)`.

### UX

- **K1** — Wired the orphaned Help page into navigation + sidebar
  with Ctrl+8. Sidebar shortcut numbers re-aligned with visible
  order.
- **K2** — Settings "Restart service" button triggers
  `app.relaunch()` via a new `service:restart` IPC channel.
- **K3** — Activity feed status labels use i18n keys.
- **K4** — `ConfirmDialog` focuses Cancel on mount for
  `variant='danger'` (WCAG 3.3.4).

### Tests

- +150 new tests across audit + re-review scope.
  `workflow-routes.spec.ts` (last route without an integration
  spec) added. New `server-gate.spec.ts`, `ConfirmDialog.spec.tsx`.
  Photo-sync execute, undo path-policy / overwrite / EXDEV fallback,
  legacy-workflow annotation, orphan run sweep, and global error
  handler all have regression guards.
  2056 vitest + 53 Playwright e2e green.

### Dependencies

- `npm audit fix` moved `@fastify/static`, `basic-ftp`, and
  `fastify` to patched versions. Three HIGH advisories cleared.

## [0.4.1] — 2026-04-14

Patch release. Wires up the "Beim Systemstart ausf\u00fchren" checkbox
on the Settings page to Electron's `app.setLoginItemSettings()` API
so toggling it actually registers (or removes) SyncVault as a Windows
login item. Previously the checkbox only persisted the value to the
settings DB — nothing read it back to set the OS-level autostart.

### Fixed

- **Autostart checkbox was a no-op.** `SettingsPage` saved
  `autostart: 'true'` to the settings DB, but no code called
  `app.setLoginItemSettings({ openAtLogin: true })`. The checkbox
  now calls a new `app:setAutostart` IPC handler on save, and reads
  the actual OS login-item state via `app:getAutostart` on page load
  so it stays in sync even when the user toggles autostart through
  Windows Task Manager.

### Added

- **IPC channels `app:setAutostart` / `app:getAutostart`** in the
  Electron main process (`ipc-handlers.ts`, `preload.ts`,
  `preload.d.ts`). `setAutostart` delegates to
  `app.setLoginItemSettings()`; `getAutostart` reads
  `app.getLoginItemSettings().openAtLogin`.
- **2 new unit tests** in `ipc-handlers.spec.ts` covering both
  channels (enable/disable round-trip + getAutostart returns OS
  state).

## [0.4.0] — 2026-04-11

Minor release focused on the live sync-progress feedback loop. Fixes
a latent "X / X MB" byte counter bug in the Dashboard running-jobs
card, adds a rolling 3-second transfer-speed display, makes the
running-jobs card visibly live via a pulsing border glow, and extends
live progress to every JobCard on the Jobs page so you don't have to
flip to the Dashboard to see what a specific job is doing.

### Fixed

- **`SyncProgress.bytesTotal` was mis-emitted as the running
  `bytesCopied` counter** in `SyncExecutor.emitProgress` since the
  event was introduced. Both fields got the same value on every
  emission, so the Dashboard showed `X / X MB` (same number on both
  sides) for every running job — no way to tell how much of the run
  was done. `execute()` now computes `bytesPlanned` once from
  `plan.toCopy.reduce((s, a) => s + a.fileInfo.size, 0)` and passes
  it through as a distinct, run-constant total. Regression guards in
  `sync-executor.spec.ts`.

### Added

- **`SyncProgress.bytesPerSecond`** — a rolling 3-second average of
  transfer throughput, computed from a `{ts, bytes}` sample deque
  trimmed to `SPEED_WINDOW_MS` on every emission. Returns 0 when the
  window hasn't filled yet or no byte delta was observed — never
  NaN / Infinity.
- **Dashboard running-jobs card** now shows the speed in the stats
  row (accent color, `tabular-nums` so digits don't dance) and the
  progress bar percentage is now derived from bytes instead of file
  count, so a single large file doesn't tank the bar. The whole
  "Laufende Jobs" section card gets a pulsing box-shadow glow
  (`sv-glow-running` 2.4 s ease-in-out infinite) so it's immediately
  identifiable as live. Respects `prefers-reduced-motion`.
- **Jobs page JobCards render a compact live progress strip** when
  the job is currently running. Smaller vertical footprint than the
  Dashboard card (4 px bar, tighter stats row), but same data: bar,
  percent, files, speed, bytes, current file. The running status
  dot pulses faster (1.6 s) on the live card so the active job
  stands out in a dense grid. `JobsPage` subscribes to the same
  `jobProgress` map from `useWebSocket` as the Dashboard and builds
  a memoised `liveProgressByJob: Map<jobId, SyncProgress>` to avoid
  an O(n) scan per card.
- **New i18n key `dashboard.runningSpeed`** in all 5 locales
  (de/en/fr/it/es) for the speed label.

### Assets

- **Windows-only** (NSIS installer + Portable). Built locally on
  a Windows host, every `.node` inside `app.asar.unpacked/`
  verified as Windows PE32+ x86-64 via the hard-rule recipe in
  CLAUDE.md. Linux artifacts were not rebuilt — v0.2.3 AppImage /
  .deb cover the beta Linux audience and are unaffected by this
  renderer-focused change.

### Documented

- **Post-v0.3.0 CLAUDE.md learnings** (separate commit): no
  cross-build Windows hard rule + `file` verify step, both-taskkills
  before release build, `gh release upload` gotchas
  (`--repo` from outside a git repo, GitHub's spaces→dots filename
  normalization), real-sync test allowlist seed requirement, CI-M2
  e2e.sh rationale (do not delete the `copy-workspace-deps.mjs`
  invocation), and the `test-helpers.ts` drive-root assumption.

## [0.3.0] — 2026-04-11

Small, blocking-bug fix release. Fixes the Pipeline Editor inline
config flow, which had been broken since it shipped in commit
`f7065985` (2026-03-02): clicking a node to expand its inline config,
typing in a field, or selecting a folder via the browse button all
silently did nothing — every keystroke and every
`dialog:openDirectory` IPC result was dropped, making it impossible
to create or edit jobs via the inline UI. The side-panel variant
(`NodeConfigPanel`) was unaffected. Version bumped to 0.3.0 (not a
patch) to signal a fresh baseline for users moving from 0.2.x, since
the bug has been present in every 0.2.x release.

### Fixed

- **Pipeline Editor inline config is now functional.** Extracted an
  `InlineNodeConfig` subcomponent inside `PipelineNode.tsx` that
  owns a `localConfig` useState initialized from `nodeData.config`
  on mount, wires `onChange` to update it, and forwards the edited
  object to `onNodeConfigUpdate` on save. Mirrors exactly the
  pattern used by the working `NodeConfigPanel` (side panel). The
  folder-picker (`…` button) now populates the Pfad field, typed
  text now persists through to save, and nodes actually flip to
  "configured" once filled.

### Added

- **4 regression tests** in `PipelineNode.spec.tsx` under the new
  "inline config editing (expanded mode)" describe block:
  - Reflects typed path in the input value (state is bound, not
    read-only).
  - Passes the edited path to `onNodeConfigUpdate` when "Übernehmen"
    is clicked.
  - Captures a folder-picker result from mocked
    `window.syncvault.dialog.openDirectory` and persists it on save.
  - Does NOT call `onNodeConfigUpdate` when validation fails (path
    still empty).

  3 of the 4 tests were red against the pre-fix code and are green
  against the fix.

### Process / Lesson

- **TEST-GAP-8 (informational, for future hardening):** every new UI
  component that composes another stateful component should have at
  least one integration test that renders it through its real parent
  usage, not in isolation. The inline-config bug was invisible to
  `NodeConfigFields.spec.tsx` because that spec supplies its own
  onChange mock and never observes the pinned-config antipattern.

### Assets

- **Windows-only.** NSIS installer + Portable `.exe` rebuilt locally
  on a Windows host (not cross-built from Linux), with every native
  `.node` inside `app.asar.unpacked/` verified as Windows PE32+
  x86-64. Linux artifacts are NOT re-shipped — the v0.2.3 AppImage /
  .deb cover the beta Linux audience and are unaffected by this
  fix.

## [0.2.3] — 2026-04-11

Features + stability. Closes all 4 STABILITY-HIGH items from the
v0.2.1 closing-of-session review AND adds two user-requested features:
SystemShutdown trigger (run sync jobs on graceful exit) + Windows
Service install (register SyncVault as a background service that
autostarts with the machine).

### Added

- **SystemShutdown trigger** — new `TriggerType.SystemShutdown`. Any
  enabled job with this trigger runs once during the Electron
  `before-quit` handler, bounded by a 13 s hard deadline. The
  SystemStart trigger was already wired; with this commit and the
  Windows Service install, the two bookend the service's lifecycle.
- **Windows Service install** — new `syncvault service install`
  and `syncvault service uninstall` CLI commands. Registers a
  standalone Fastify service (`packages/service/src/service-main.ts`)
  as a Windows Service via `node-windows`, running under LocalSystem
  so sync jobs fire even without a logged-in user. `node-windows` is
  an optional dependency — only installed on Windows.
- **`runShutdownJobsWithDeadline(ms)`** public method on
  `SyncEngineService`. Enumerates enabled jobs with a SystemShutdown
  trigger, runs them concurrently via `runJob`, and drains with a
  polling loop bounded by the deadline. Deadline expiry aborts
  remaining jobs via their H1 AbortSignal paths.
- **Standalone service entry point** at
  `packages/service/src/service-main.ts`. Resolves its own data dir
  (`%ProgramData%\SyncVault` on Windows, `~/.local/state/syncvault`
  on Linux, `~/Library/Application Support/SyncVault` on macOS),
  handles SIGTERM/SIGINT/SIGBREAK for graceful shutdown, uses the
  same `createServer()` factory as the Electron-embedded server.
- **`SyncResult.cancelled`** field — distinguishes cancelled-mid-run
  from paused-mid-run. Cancelled runs are marked `Cancelled` in the
  runs table; paused runs are marked `Paused` and can be resumed.
  Both carry a `remainingPlan` for audit visibility.
- **`npm run rebuild:electron`** script + `scripts/rebuild-for-electron.sh`
  wrapper. Runs `@electron/rebuild` against the Electron version in
  `packages/app/package.json`. Needed when the host Node ABI
  differs from Electron's bundled Node ABI (common on Node 25 hosts).

### Fixed

- **STABILITY-H1 (HIGH)** — `SyncExecutor.execute` now accepts an
  `AbortSignal` parameter. Copy + delete loops check `signal?.aborted`
  at each iteration and break early with `cancelled = true`. Before
  v0.2.3 `SyncEngineService.cancelJob` set an internal abort
  controller but the executor's for-loop ran to completion anyway —
  on a 10k-file plan, a cancel took as long as the run. Also broke
  the shutdown guarantee when the service was stopping.
- **STABILITY-H2 (HIGH)** — Electron `before-quit` handler is now
  properly async. Uses `event.preventDefault()` + re-call pattern
  so `await embeddedServer.close()` actually drains Fastify before
  the process exits. Wrapped in `Promise.race` against a 2 s
  deadline to prevent hung route handlers from blocking the quit.
- **STABILITY-H3 / ENGINE-B2 (HIGH)** — `SyncEngineService` now
  instantiates `SyncExecutor` WITH `undoDir` (read from the new
  `ServerOptions.undoDir` field). The executor's
  `backupIfExists` actually runs now instead of being guarded out.
  A new `undo-backup-created` event fires after each successful
  backup rename, and the service listens for it and inserts an
  `undo_items` row via `UndoRepository.create()` with a 30-day
  retention. The Undo page UI is now functional out of the box.
- **STABILITY-H4 (HIGH)** — `fileLogBuffer` in `executeSync` +
  `executeSyncResume` is now flushed on EVERY exit path (normal
  return, abort, error). Before v0.2.3 up to 99 per-file log
  entries were silently lost per cancelled or failed run.
- **STABILITY-M3 (MEDIUM)** — `DiffCalculator.isSameFile()` now
  uses a 1-second mtime tolerance window instead of exact equality.
  Cross-filesystem backups (NTFS → SMB, ext4 → exFAT) no longer
  re-copy every file on every run due to filesystem timestamp
  rounding. FAT32 (2 s precision) remains an edge case — users on
  FAT32 should set `conflictStrategy: source-wins` to avoid
  occasional mismatches.
- **STABILITY-M4 (MEDIUM, documented)** — the `NewerWins` strategy's
  `>=` tie-break on equal mtimes is now documented inline. Combined
  with M3's tolerance window, true tied-mtime cases are rare and
  the source-wins bias is deterministic.
- **STABILITY-M6 (MEDIUM)** — `chokidar.watch()` calls now pass
  `atomic: true` explicitly so editor write-tmp-then-rename bursts
  are coalesced into a single event regardless of future chokidar
  default changes.
- **STABILITY-L3 (LOW)** — `LocalFsAdapter.list()` now surfaces the
  count of entries that disappeared between `readdir` and `stat`
  via a `console.warn` line, instead of silently swallowing.
- **STABILITY-L5 (LOW)** — `migrateAiKeysToKeytar()` is now
  awaited before `createServer()` returns. Before v0.2.3 requests
  that hit AI routes in the first ~100 ms of server uptime saw
  `null` keys from an unfinished fire-and-forget migration.
- **ABI drift helpers** — new `scripts/rebuild-for-electron.sh` +
  `npm run rebuild:electron`. `scripts/ci/ci.sh` now leaves the
  native modules in Electron ABI state after vitest so
  `npm run dev` works immediately. `scripts/ci/e2e.sh` runs
  `@electron/rebuild` before Playwright to handle host Node drift.

### Changed

- **`SyncExecutor.execute()` signature** — added optional
  `signal?: AbortSignal` as the sixth parameter. Fully backward
  compatible; callers without a signal work exactly as before.
- **`SyncEngineService` constructor** — now takes an options bag
  `{ undoDir?: string }` as the third argument. Existing callers
  without the bag still work (undoDir defaults to undefined).
- **`JobScheduler.scheduleJob()`** — the switch over trigger types
  now has an explicit `case TriggerType.SystemShutdown: break;`
  with a comment pointing at the service-level handler.
- **Native module ABI strategy** — `ci:local:ci` leaves the modules
  in Electron ABI state (was: host Node ABI) so dev sessions work
  immediately after running the test suite. Self-healing both
  directions.

### Not in v0.2.3 (tracked for v0.2.4+)

Five stability items from the v0.2.1 closing review remain deferred:

- **STABILITY-M1** — error-code propagation to runs table (needs
  new DB column, migration)
- **STABILITY-M2** — empty intermediate dirs cleanup on copy failure
  (cosmetic)
- **STABILITY-M5** — VSS provider wired into sync engine execute
  flow (Windows-only substantive refactor)
- **STABILITY-L1** — monotonic `startedAt`/`finishedAt` via
  `performance.now()` (observability)
- **STABILITY-L2** — transactional `markAsFinished` + final
  `logs.create` (needs cross-repo helper)
- **STABILITY-L4** — scanner unbounded RAM via `Promise.all` (perf
  refactor)
- **TEST-GAP-1/2/5/6/7** — non-local adapter e2e, partial-write
  tests, reverse+encryption, concurrent runs, Unicode / long paths
- **Windows Service NSIS auto-install hook** — users currently run
  `syncvault service install` manually after the .exe setup

Full list in
[`planung/audit-v0.2.1/review-findings.md`](planung/audit-v0.2.1/review-findings.md).

### Metrics

- **+74 unit tests** (1984 → 2001 unit + some reorganisation)
- 53 Playwright e2e unchanged, all green
- `npm audit --audit-level=high` → **0 findings**
- No performance regression

### Commits

- `2ef0b53` — STABILITY-H1 + H4 (AbortSignal + buffer flush)
- `bca814f` — STABILITY-H2 + H3 (awaited before-quit + undoDir)
- `8b297b5` — SystemShutdown trigger + before-quit sync
- `92a869c` — Windows Service install + standalone service-main
- `ea02409` — Batch B: M3/M4/M6 + L3/L5 quick wins
- `46c5cf6` — ABI rebuild helpers (build infra)
- `2699d47` — ci.sh trailing state fix

## [0.2.2] — 2026-04-11

Security + stability hotfix release on top of v0.2.1. Closes 1 HIGH
and 6 MEDIUM findings from the v0.2.1 closing-of-session audit, plus
2 CRITICAL silent-failure modes in the sync engine that pre-dated
v0.2.1 but were first surfaced by this audit. No new user-facing
features — this is pure safety work.

**If you installed v0.2.1 on Linux, please upgrade.** FILE-POLICY-H1
gave Linux users zero allowlist enforcement on a fresh install.

### Fixed

- **FILE-POLICY-H1 (HIGH)** — fresh install had no allowlist
  enforcement on any OS. Three compounding bugs: (a)
  `getAlwaysDeniedPaths()` was Windows-only (no `/etc`, `/proc`,
  `~/.ssh` etc. protection on Linux/macOS), (b)
  `getDefaultAllowedRoots()` read `USERPROFILE` only and returned
  `[]` on POSIX, (c) `SyncEngineService.executeSync()` interpreted
  an unset settings entry as "skip allowlist" instead of "use the
  defaults". Fixed by extending `getAlwaysDeniedPaths()` with POSIX
  entries, rewriting `getDefaultAllowedRoots()` to use
  `os.homedir()`, and adding `resolveAllowedRootsForSync()` which
  never returns `undefined`.
- **STABILITY-C1 (CRITICAL)** — `FileScanner` silently swallowed
  `readdir` / `stat` / hash errors with a single `console.warn`
  line and no runs-table entry. A backup source with a permission-
  denied subtree completed as Success with a falsely-low
  `filesScanned` count (silent subset data loss). Fixed by routing
  all error sites through `StructuredLogger` and exposing an
  optional `ScanOptions.onError` callback for downstream wiring.
- **STABILITY-C2 (CRITICAL)** — `SyncExecutor` wrote directly to
  `destPath` via `copyFile(readPath, writePath)`. If the process
  was killed mid-copy the destination had a half-file whose mtime
  was newer than both sides; the next `sync-two` run with
  `newer-wins` silently reverse-overwrote the good source with the
  half-file. Fixed by introducing atomic
  `copyFile + rename` via `writePath + .svtmp-<runId>`.
- **SEC-M4 (MEDIUM)** — `resolveSafePath()` was purely lexical and
  could be bypassed with a symlink inside an allowed root pointing
  at `/etc` or `C:\Windows`. Combined with ENGINE-B1 reverse-copy
  this was a write-escape vector. Fixed by new
  `dereferenceSymlinks()` helper that calls `fs.realpathSync.native()`
  on the longest accessible ancestor.
- **SEC-M5 (MEDIUM)** — `POST /api/known-hosts` silently overwrote
  existing fingerprints with `ON CONFLICT DO UPDATE`. Attacker with
  auth token could replace a production SFTP fingerprint with no
  audit trail. Fixed by looking up existing entry first and
  emitting a structured `host_key_replaced_via_api` warn log if
  the fingerprint differs.
- **SEC-L12 (LOW)** — relay WebSocket had a fail-open check for the
  server auth token (`if (currentToken && ...)`). If the settings
  DB ever returned a falsy value, the check was skipped and the
  relay became unauthenticated. Fixed by splitting into an explicit
  `if (!currentToken)` branch that closes with `4401 Server not ready`.
- **ENGINE-B3 (MEDIUM)** — `SyncExecutor.deleteAction()` ignored
  `action.direction`, asymmetric with the copy path. Latent (no
  current mode emits reverse deletes) but a future refactor would
  re-create the ENGINE-B1 bug class. Fixed by narrowing
  `SyncAction` into a discriminated union where only
  `SyncCopyAction` carries `direction`.
- **ENGINE-B4 (MEDIUM)** — `DiffCalculator.makeSkipAction()`
  returned `type: 'copy'` (semantic mislabel). A refactor that
  iterated across `plan.toCopy.concat(plan.toSkip)` would have
  silently executed skipped files. Fixed by adding a proper
  `'skip'` variant to the new `SyncAction` discriminated union.
- **CODE-C4-GAP (LOW)** — workflow Zod schemas were `.strict()` on
  the inner config schemas but NOT on the discriminated-union
  members. Unknown top-level keys on a workflow step config were
  silently stripped instead of rejected with a 400. Fixed by
  appending `.strict()` to every union member.
- **CI-M1 (MEDIUM)** — GitHub Actions YAMLs still had live
  `on: push` / `on: pull_request` triggers even though the
  workflows were `disabled_manually`. Moved the four files out of
  `.github/workflows/` to `.github/workflows-disabled/` entirely
  so there is NO way to accidentally flip a soft-disable.
- **CI-L1 (LOW)** — `scripts/ci/e2e.sh` spec-filter bash quoting
  was fragile. `E2E_SPEC='foo bar'` split into two grep args.
  Fixed by pushd/popd + direct array invocation.
- **TEST-B1 (LOW)** — e2e test asserted against a non-existent
  `'completed'` status value. Fixed.

### Added

- **New platform-aware POSIX denylist** in `getAlwaysDeniedPaths()`:
  `/etc`, `/boot`, `/proc`, `/sys`, `/dev`, `/root`, `/var/lib/sudo`,
  `/private/etc`, `/private/var/db`, `$HOME/.ssh`, `$HOME/.gnupg`,
  `$HOME/.config/SyncVault`, `$HOME/.local/share/SyncVault`,
  `$HOME/Library/Application Support/SyncVault`,
  `$HOME/Library/Keychains`.
- **`resolveAllowedRootsForSync()`** — new core helper that never
  returns `undefined`. Falls back to `getDefaultAllowedRoots()`
  when the settings value is unset or malformed. Now used by both
  `SyncEngineService.executeSync` and the GET allowed-roots route,
  so the UI and the engine report the same answer.
- **`SyncCopyAction` / `SyncDeleteAction` / `SyncSkipAction` /
  `SyncConflictAction`** — new discriminated union exports from
  `@syncvault/core`. Replace the old flat `SyncAction` interface.
- **`FileScanner` constructor** now accepts an optional
  `StructuredLogger`. `ScanOptions.onError` callback added.
  `ScanError` type exported.
- **`TEST-GAP-3`** — 19 new negative tests in
  `workflow-schemas.spec.ts` assert that `.strict()` rejects
  unknown top-level AND config-level keys for every step variant.
- **`TEST-GAP-4`** — 3 new tests in `server.spec.ts` assert that
  `createServer()` without an explicit `enableAuth` key returns
  401 on unauthenticated requests (auth is mandatory by default).

### Changed

- **Workflows moved out of `.github/workflows/`** — the 4 YAML
  files are now at `.github/workflows-disabled/`. This closes
  CI-M1. Re-enable via `git mv`, never via `gh workflow enable`.
  See the README.md in that directory.
- **`SyncAction` is now a discriminated union.** `SyncCopyAction`
  is the only variant that carries `direction`;
  `SyncConflictAction.conflictInfo` is now required (not optional).
  Downstream consumers that need the old flat shape can still
  `import type { SyncAction }` — the union type is narrower but
  compatible at the `type` discriminator level.

### Security — verified still closed

The security reviewer spot-checked v0.1.9 / v0.2.0 findings:
SEC-1 auth mandatory ✓, SEC-C2 path policy at runtime ✓, SEC-C3
SSRF guard ✓, SEC-H1 SFTP TOFU ✓, SEC-H2 allowlisted openExternal ✓,
SEC-M2 CSP ✓, CODE-C1 shared Pino redact ✓, CODE-C5 SFTP audit
logging ✓, ENGINE-B1 reverse-copy ✓, before-quit syncEngine.stop ✓,
rate limiting ✓, keytar migration ✓. `npm audit --audit-level=high` → 0.

### Known issues (tracked for v0.2.3+)

Not fixed in v0.2.2 because they require larger refactors:

- **STABILITY-H1** — `cancelJob` can't interrupt an in-flight plan
- **STABILITY-H2** — `before-quit` not awaited
- **STABILITY-H3** — `SyncExecutor` instantiated without `undoDir`;
  Undo backups never written to disk (wider than ENGINE-B2)
- **STABILITY-H4** — 100-entry `fileLogBuffer` lost on abort/error
- **STABILITY-M1..M6** — error-code propagation, mtime float
  equality, VSS exported but never called, chokidar atomic flag,
  unicode/long-path/reserved-name path policy, concurrent runs test
- **STABILITY-L1..L5** — wallclock timestamps, unbounded RAM tree
  in scanner, AI key migration race, non-transactional markAsFinished
- **TEST-GAP-1/2/5/6/7** — non-local adapter e2e, partial-write
  tests, reverse+encryption, concurrent runs, Unicode / long paths
  / reserved filenames
- **ENGINE-B2 / H3** — Undo page UI remains non-functional until
  both `undoDir` is passed AND `UndoRepository` is populated

Full writeup in
[`planung/audit-v0.2.1/review-findings.md`](planung/audit-v0.2.1/review-findings.md).

### Metrics

- **+62 unit tests** (1922 → 1984 total across 121 spec files)
- `npm audit --audit-level=high` → **0 findings**
- All 53 Playwright e2e tests still green
- No performance regression (cold start, bundle size, nav all unchanged)

### Commits

- `b751408` — FILE-POLICY-H1 + SEC-M4
- `3ee2fba` — SEC-M5 known-hosts audit log
- `eb520a3` — ENGINE-B3/B4 + CODE-C4-GAP + TEST-B1 + TEST-GAP-3/4
- `1337f67` — CI-M1 + CI-L1 + SEC-L12 + diff-calc spec polish
- `1229a25` — STABILITY-C1 + C2
- `67572f1` — stability review findings fold-in
- `8ce9f6e` — end-of-session doc audit (arc42, konzept, review-findings.md)

## [0.2.1] — 2026-04-11

First release with **Linux installers** (AppImage + Debian package)
alongside Windows. Ships the full Phase 3 second-wave audit work on top
of v0.2.0 plus a critical bidirectional-sync bug fix.

### Added

- **Italian, French, Spanish** full translations — 769 keys per locale,
  zero drift, enforced by 49 parity tests + 70 jsdom locale smoke tests
  (7 pages × 5 locales × 2 checks each). (Welle B)
- **Linux installers** via electron-builder: AppImage + `.deb` (x86_64).
  The `.deb` depends on `libgtk-3-0`, `libnotify4`, `libnss3`, `libxss1`,
  `libxtst6`, `xdg-utils`, `libatspi2.0-0`, `libsecret-1-0`. (INFRA-L1)
- **Buy Me A Coffee support button** in Settings → About tab (rebuilds
  BMC brand look in CSS since CDN widget would be blocked by CSP).
- **Local CI pipeline** under `scripts/ci/*.sh` — mirrors the disabled
  GitHub workflows exactly: `ci.sh` (typecheck + lint + vitest + build +
  bundle-size), `security.sh` (npm audit + optional semgrep +
  eslint-security), `e2e.sh` (Playwright Electron e2e), `all.sh`
  (runs all three with aggregated summary). Exposed via `npm run ci:local`
  and friends.
- **Performance benchmarks** — new Playwright spec
  (`packages/app/e2e/tests/05-performance.spec.ts`) runs 3 warmups +
  5 measured cold-launch cycles and writes a JSON report that CI
  artifacts pick up.
- **Bundle-size guard** (`scripts/check-bundle-size.mjs`) — 8 per-chunk
  gzip budgets, auto-guarded in CI.
- **Real-sync e2e integration suite** — 25 new Playwright tests that
  create two real tmp directories, run jobs via UI button clicks, and
  assert against the destination filesystem. Covers all 3 sync modes,
  all 3 conflict strategies, all filter rule types, run-status / error
  flows, multi-job scenarios, form + UI interaction, and filesystem
  edge cases (5 MB file, 200 small files, 8-level nesting, Unicode
  filenames). (Welle E)
- **4 Architecture Decision Records** under `planung/adr/` documenting
  non-obvious audit decisions. (DOC-D1)

### Changed

- **CSP drops `'unsafe-inline'` from `style-src` in production.** A
  future XSS in the renderer can no longer inject `<style>` blocks.
  Element-level inline styles still work via the narrower `style-src-attr`
  directive. Dev mode retains `'unsafe-inline'` on `style-src` because
  Vite's HMR client creates dynamic `<style>` elements for CSS hot reload.
  (SEC-M2)
- **Shared Pino `redact` config** via `withRedactDefaults()` — every
  Fastify instance now gets the same secret-scrubbing defaults, closing
  a regression window where `createServer({ logger: true })` would have
  produced an unredacted logger. (CODE-C1)
- **Workflow step schemas are `.strict()`** — reject unknown keys on
  workflow config objects, closing a smuggling surface where authenticated
  attackers could inject extra fields. (CODE-C4)
- **Remaining `console.warn` calls routed through Winston** via a new
  `StructuredLogger` interface in `@syncvault/core`. (CODE-C2)
- **Legacy key decrypt path marked `@deprecated`** with an explicit
  removal target. (SEC-H3)
- **Node 22.12 is now the minimum** (`engines.node` is `>=22.12.0`).
  The codebase relies on stable `require(esm)` support from Node 22.12+
  for the `@syncvault/core` exports field — older Node versions fail at
  Electron launch on Linux and at startup on any platform that compiles
  electron-main to CJS. (INFRA-L1)
- **Path-policy tests are platform-aware** via `itWin` + `ABS()` helpers.
  Same spec now runs green on both Windows and Linux hosts. (PR #74)
- **GitHub Actions workflows disabled in favour of local CI.** The remote
  workflows had been silently red on master for weeks due to an ABI /
  libsecret drift that dependabot's own green checkmarks masked. The
  authoritative pre-merge / pre-release gate is now `npm run ci:local`.
  See `scripts/ci/README.md`.

### Fixed

- **ENGINE-B1 silent data loss.** Before v0.2.1, `sync-two` bidirectional
  merges and `newer-wins` conflict resolution with a newer destination
  file were silently broken — the sync engine's executor hard-coded the
  copy direction and ignored the per-action reverse-copy flag that the
  diff calculator produced. **Dest-only files never reached the source
  side**, and files that were newer on the destination side never
  propagated back. Fixed by adding a
  `direction: 'forward' | 'reverse'` field to `SyncAction` and teaching
  the `SyncExecutor` to honour it. 6 new unit tests + 2 new e2e tests
  lock in the behaviour, including the reverse-copy + undo-backup
  interaction. **If you use bidirectional sync (sync-two mode), please
  upgrade.**
- **`@syncvault/core` exports field** — added `"require"` condition so
  the CJS-compiled Electron main process can resolve the package. Without
  this, Electron refused to launch on Linux with
  `ERR_PACKAGE_PATH_NOT_EXPORTED`. (INFRA-L1)
- **`before-quit` hang in e2e tests** — Electron main now calls
  `embeddedServer.syncEngine.stop()` before `embeddedServer.close()`,
  so the cron scheduler + chokidar watchers no longer keep the Node
  event loop alive and block `app.close()`.

### Security

- **Security CI workflow (TEST-T3)** — `npm audit --audit-level=high`
  blocking, Semgrep + ESLint-security scanning with SARIF upload to
  GitHub code scanning. Replicated locally in `scripts/ci/security.sh`.
- `npm audit --audit-level=high` → **0 findings** at release time.

### Known issues

- **FILE-POLICY-L1** — `getAlwaysDeniedPaths()` is Windows-only. Linux
  hosts have no always-denied protection for sensitive paths like
  `/etc`, `/root`, `~/.ssh`. Tracked for the next backlog wave.
- **ENGINE-B2** — `UndoRepository` is never populated by `SyncExecutor`.
  Undo backups are written to disk but not tracked in the database, so
  the Undo page UI is effectively a no-op. Discovered by the PR #73
  deep review; tracked for v0.2.2. If you rely on the Undo feature,
  wait for the next release.

### Metrics

- **+147 unit tests** (1775 → 1922 total across 121 spec files)
- **+29 Playwright e2e tests** (24 → 53 total across 13 spec files)
- **+119 i18n tests** (49 parity + 70 locale render smoke)
- **769 keys per locale × 5 locales = 3 845 translated strings**
- **Cold start:** 950 ms median on Linux (new baseline)
- **Page navigation:** 18–60 ms per sidebar page after warm-up
- **Renderer bundle:** 282 KB gzip across 8 chunks (all under budget)
- **Full 5-file / 44 KB sync round-trip via UI Start button:** 1.9 s

## [0.2.0] — 2026-04-10

Security + performance audit closeout. All 7 CRITICAL and 8 HIGH audit
findings closed. First release with Playwright e2e tests wired up.

### Added

- **Playwright e2e testing** wired end-to-end via `_electron.launch()`.
  24 tests covering smoke + sync flows + UI navigation. (TEST-T1)
- **SFTP host key audit logging** — new host keys, key rotations and
  key removals emit structured log entries via the `StructuredLogger`
  interface. (CODE-C5)
- **AI custom provider SSRF guard** (`assertSafeExternalUrl`) — rejects
  non-https, private IP ranges, and cloud metadata endpoints. `fetch()`
  uses `redirect: 'error'`. (SEC-C3)
- **4 ADRs** under `planung/adr/` documenting audit decisions. (DOC-D1)

### Changed

- **Installer: 372 MB → 109 MB** (-70%) via `asarUnpack` tightening,
  Vite `manualChunks` split, and pruning dev-only dependencies.
- **Main renderer bundle: 814 KB → 285 KB** (-65%) via React.lazy on
  heavy pages and aggressive code splitting.
- **Cold start:** ~1-2 s faster via parallel service + window bootstrap.

### Security

All 7 CRITICAL findings from the v0.1.9 audit closed:

- **Auth is mandatory** on the embedded service (`createServer` defaults
  to `enableAuth: true`).
- **Paths must go through `FilePathPolicy`** — enforced at Zod schema,
  `LocalFsAdapter`, `SyncEngineService`, workflow executor, and workflow
  step schemas.
- **SftpAdapter requires** a `KnownHostsRepository` — constructor throws
  without one. Host key fingerprints are OpenSSH format
  `SHA256:<base64-nopad>`.
- **AI API keys live in the OS keyring** via `keytar`, not in the
  settings DB. One-shot migration on server start.
- **`shell.openExternal`** is allowlist-restricted to `https:`, `http:`,
  `mailto:`. Local files open via the dedicated `app:openDocs` IPC
  channel.
- **Rate limiting** is global at 100/min via `@fastify/rate-limit`, with
  stricter overrides on AI chat (10/min), test-ftp (5/min), and job run
  (20/min).
- **`autoDownload` is intentionally `false`** — renderer gates downloads
  behind a user button as defense-in-depth.

Plus all 8 HIGH findings. Full detail:
[`planung/audit-v0.1.9/README.md`](planung/audit-v0.1.9/README.md).

### Metrics

- **+286 unit tests** (1489 → 1775 vitest)
- **+24 Playwright e2e** (first tests landing)
- **`npm audit --audit-level=high` → 0 findings**

## [0.1.0] — 2026-02-26

First pre-release. All product phases 0–8 feature-complete: sync engine,
storage adapters, encryption, scheduling, photo sync, backup verification,
VSS, email notifications, pipeline editor, CLI, mobile companion, peer
sync, AI job creator, dark theme, WCAG 2.1 AA accessibility, Windows
installer.

[Unreleased]: https://github.com/phash/SyncVault/compare/v0.2.3...HEAD
[0.2.3]: https://github.com/phash/SyncVault/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/phash/SyncVault/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/phash/SyncVault/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/phash/SyncVault/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/phash/SyncVault/releases/tag/v0.1.0
