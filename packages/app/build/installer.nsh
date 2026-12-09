; ---------------------------------------------------------------------------
; SyncVault — NSIS installer customizations
; ---------------------------------------------------------------------------
; - customUnInstall: on a REAL uninstall (not an update) the installed CLI
;   (`service uninstall-backup`) writes a copy of the per-user and the
;   service-mode config DB, every credential removed, to the admin-only
;   %ProgramData%\SyncVault-backup\<date_time>, and a dialog names the folder
;   (review 2026-11-12 #115; restorable via "syncvault restore" with the
;   snapshot folder or its syncvault.db). Never the Desktop: it is often
;   cloud-synced. No folder is created when there is no DB.
; - customUnInstallSection: an OPT-IN component checkbox to also delete the
;   per-user + per-machine data dirs. Runs AFTER customUnInstall, so the
;   safety backup already exists; when it failed, the purge asks first.
;
; Notes:
; - `SetShellVarContext current` pins $APPDATA + $DESKTOP to the CURRENT user
;   (not the all-users/common locations) — that is where the embedded app
;   stores its data (app.getPath('userData') = %APPDATA%\@syncvault\app,
;   named after package.json's `name`; %APPDATA%\SyncVault is the legacy
;   folder older docs named, still backed up and purged).
; - There is NO NSIS `$PROGRAMDATA` constant. The service-mode data dir is
;   CSIDL_COMMON_APPDATA, read through `SetShellVarContext all` (svMachineDataDir)
;   - NOT the ProgramData environment variable, which the elevated process
;   inherits from the user (review 2026-11-12 #207).
;
; Caveat: under UAC the uninstaller runs elevated, so $APPDATA resolves to the
; elevated token's profile — correct under same-user consent, wrong under
; cross-user admin elevation. The ProgramData (service-mode) path is
; machine-wide and unaffected.
;
; ${GetTime} "" "L" $R1 $R2 $R3 $R4 $R5 $R6 $R7 output order (FileFunc.nsh):
;   $R1 = Day, $R2 = Month, $R3 = Year, $R4 = DayOfWeekName,
;   $R5 = Hour, $R6 = Minute, $R7 = Second
; Uninstall backup folder: SyncVault-backup\$R3-$R2-$R1_$R5-$R6-$R7
;   -> YYYY-MM-DD_HH-MM-SS
;
; Windows Service mode (customCheckAppRunning + customInstall):
; - electron-builder's stock check kills EVERY process whose path starts with
;   $INSTDIR. The winsw wrapper (resources\daemon\syncvault.exe) and the
;   SyncVault.exe child it runs as SYSTEM both qualify, and winsw / the SCM
;   restart whatever the check kills — so the check never sees an empty
;   install dir and aborts with "SyncVault kann nicht geschlossen werden".
;   We stop the service through the SCM first, then run OUR OWN version of
;   that check (same FIND/KILL macros), whose every way out restarts it.
; - An update runs the OLD uninstaller, which deletes $INSTDIR including the
;   daemon folder. The service registration survives and would point at a
;   deleted wrapper. We copy the folder to an admin-only sibling of $INSTDIR
;   before, put it back in customInstall, and start the service again if it
;   was running.
; - Every way out after the stop restarts the service: Cancel/give-up in the
;   check (svRestoreAndQuit), a failing OLD uninstaller (customUnInstallCheck —
;   electron-builder's handleUninstallResult Quits without .onInstFailed), and
;   any other install failure (.onInstFailed).
;   LIMITATION: cancelling while electron-builder extracts the app package
;   (its 7za / nsis7z extract step) ends in a bare `Quit` inside
;   electron-builder's own templates with no hook for us; the daemon folder
;   then stays in ${SYNCVAULT_DAEMON_STASH} and the service stays stopped
;   until the installer is run again (which restores both) or an
;   administrator runs "syncvault service start".
; - The SCM knows the service as "syncvault.exe", not "SyncVault" (see
;   scmServiceName in packages/service/src/cli/cli.ts). `sc` only accepts the
;   key; exit codes are used, never output, which is localized.
; ---------------------------------------------------------------------------

!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "WinMessages.nsh"

!define SYNCVAULT_SERVICE_KEY "syncvault.exe"
; Where the winsw daemon folder waits while the old uninstaller wipes
; $INSTDIR. A sibling of the install dir, i.e. under Program Files: only
; administrators can write there. NOT $PLUGINSDIR — that lives in the
; elevating user's own %TEMP%, where any unelevated process of that user
; could swap syncvault.exe / syncvault.xml before `net start` runs it as the
; service account (SEC-9, review 2026-10-03).
!define SYNCVAULT_DAEMON_STASH "$INSTDIR.daemon-update"
; "1" when this run stopped a running service and has to start it again.
Var SvServiceWasRunning
; The processes named in the "cannot be closed" dialog (svListBlockers).
Var SvBlockers
; Exit code of the last svFindProcess script ("" without PowerShell).
Var SvFindExit
!ifdef BUILD_UNINSTALLER
; What became of the uninstall backup (#115): done, none or failed. The
; purge asks before it deletes data that has no backup.
Var SvUninstallBackup
!endif
; Review 2026-11-12 #161: the known-folder data root handed to the CLI.
Var SvMachineDir

; Defining customCheckAppRunning makes allowOnlyOneInstallerInstance.nsh skip
; the declarations its own check needs (getProcessInfo, $pid). The process
; macros below (FIND_PROCESS's tasklist fallback) still use them, and $pid
; is this process, which svFindProcess / svKillProcess must spare.
!include "getProcessInfo.nsh"
Var pid

; Review 2026-11-12 #207: the machine-wide data root (C:\ProgramData) from the
; known-folder API (CSIDL_COMMON_APPDATA via `SetShellVarContext all`), never
; from the ProgramData environment variable: the elevated (un)installer
; inherits the user's environment, and HKCU\Environment can point it at a
; folder that user chose. Leaves the shell context at `current`, so the
; per-user $APPDATA and $DESKTOP keep naming the user's folders.
!macro svMachineDataDir OUT
  SetShellVarContext all
  StrCpy ${OUT} $APPDATA
  SetShellVarContext current
  ${If} ${OUT} == ""
    StrCpy ${OUT} "C:\ProgramData"
  ${EndIf}
!macroend

; Review 2026-11-12 #60: back to the context of the install mode once the
; per-user $APPDATA / $DESKTOP are no longer needed. electron-builder's
; uninstaller deletes its Uninstall and install keys with SHELL_CONTEXT AFTER
; customUnInstall; left at `current`, that was HKCU, and a per-machine
; install stayed in "Apps & Features" with its HKLM InstallLocation.
!macro svRestoreShellContext
  ; Decided at compile time (perMachine: true): electron-builder includes this
  ; file before multiUser.nsh declares $installMode, so a Function here cannot
  ; read it (warning 6000 under -WX stopped 0.11.0's first Windows build).
  !ifdef INSTALL_MODE_PER_ALL_USERS
    SetShellVarContext all
  !else
    SetShellVarContext current
  !endif
!macroend

; Put the daemon folder back (if the old uninstaller removed it) and start
; the service again if this run stopped it. Used on success AND on every
; abort path — a cancelled or failed update must never leave the backup
; service stopped (service-mode review 2026-10-03).
; F4: decided on the two files winsw needs, by name — `daemon\*.*` is also
; true for an empty or half-deleted folder. The stash is deleted only once both
; are verified in place; otherwise it is KEPT and the user is told where.
!macro svRestoreDaemonAndService
  ${If} ${FileExists} "${SYNCVAULT_DAEMON_STASH}\syncvault.exe"
  ${AndIf} ${FileExists} "${SYNCVAULT_DAEMON_STASH}\syncvault.xml"
    ${IfNot} ${FileExists} "$INSTDIR\resources\daemon\syncvault.exe"
    ${OrIfNot} ${FileExists} "$INSTDIR\resources\daemon\syncvault.xml"
      CreateDirectory "$INSTDIR\resources\daemon"
      ClearErrors
      CopyFiles /SILENT "${SYNCVAULT_DAEMON_STASH}\*.*" "$INSTDIR\resources\daemon"
      ${If} ${Errors}
        DetailPrint "Could not copy every service file back from ${SYNCVAULT_DAEMON_STASH}"
      ${EndIf}
    ${EndIf}
    ${If} ${FileExists} "$INSTDIR\resources\daemon\syncvault.exe"
    ${AndIf} ${FileExists} "$INSTDIR\resources\daemon\syncvault.xml"
      RMDir /r "${SYNCVAULT_DAEMON_STASH}"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Die Dateien des SyncVault-Dienstes konnten nicht wiederhergestellt werden. Sie liegen in ${SYNCVAULT_DAEMON_STASH}; bitte das Setup erneut ausführen.$\r$\n$\r$\nThe SyncVault service files could not be restored. They are kept in ${SYNCVAULT_DAEMON_STASH}; please run the setup again." /SD IDOK
    ${EndIf}
  ${EndIf}
  ${If} $SvServiceWasRunning == "1"
    DetailPrint "Starting the SyncVault service"
    ; Review 2026-11-12 #91: `net start` exits 0 as soon as the winsw WRAPPER
    ; runs — a service that crashes on start went unnoticed. The installed
    ; CLI's `service start` creates the winsw log folder, starts the service
    ; and waits until it answers as itself (judged by exit code only). Node
    ; mode is set for this one call and NODE_OPTIONS dropped: this process is
    ; elevated and its environment comes from the user (#149).
    StrCpy $0 "1"
    ${If} ${FileExists} "$INSTDIR\SyncVault.exe"
    ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
      ; #161: the CLI's default data dir from the known folder, never from
      ; the ProgramData this elevated process inherited from the user.
      !insertmacro svMachineDataDir $SvMachineDir
      !insertmacro svRestoreShellContext
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", t "$SvMachineDir")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "NODE_OPTIONS", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
      nsExec::Exec `"$INSTDIR\SyncVault.exe" "$INSTDIR\resources\app.asar\node_modules\@syncvault\service\dist\cli\cli.js" service start`
      Pop $0
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", p 0)i'
    ${EndIf}
    ${If} $0 != 0
      ; The CLI is missing or failed: at least try the plain start (exit 2 when
      ; it already runs, harmless), and say that it may not be running.
      nsExec::Exec `"$SYSDIR\net.exe" start ${SYNCVAULT_SERVICE_KEY}`
      Pop $1
      MessageBox MB_OK|MB_ICONEXCLAMATION "Der SyncVault-Dienst ist nach dem Update nicht sicher gestartet (Code $0). Geplante Sicherungen laufen erst wieder, wenn er läuft. Das Protokoll liegt in %ProgramData%\SyncVault\logs\winsw. Danach als Administrator 'syncvault service start' ausführen.$\r$\n$\r$\nThe SyncVault service did not start reliably after the update (code $0). Scheduled backups will not run until it does. Its log is in %ProgramData%\SyncVault\logs\winsw. Then run 'syncvault service start' as administrator." /SD IDOK
    ${EndIf}
    StrCpy $SvServiceWasRunning "0"
  ${EndIf}
!macroend

!macro svRestoreAndQuit
  !ifndef BUILD_UNINSTALLER
    !insertmacro svRestoreDaemonAndService
  !else
    ${If} $SvServiceWasRunning == "1"
      nsExec::Exec `"$SYSDIR\net.exe" start ${SYNCVAULT_SERVICE_KEY}`
      Pop $0
    ${EndIf}
  !endif
  Quit
!macroend

; Names what still runs from $INSTDIR, for the "cannot be closed" dialog: a
; user hit that dialog on a 0.10.0 -> 0.10.1 update and nobody could tell
; WHICH process blocked it. The list is what the LAST svFindProcess found and
; wrote, in the same query that decided "still running" - never a second
; query (0.10.2 showed the dialog with an empty list). At most five; nothing
; without PowerShell. A macro of its own so the retry loop only ever sees the
; finished text: $R0 (svFindProcess's result) and $R1 (the retry counter) are
; never touched, $0-$4 are borrowed and restored - so ${OUT} must not be one
; of them.
; Sets ${OUT} to "" or to one "$\r$\n<line>" per process. Anything that fails
; leaves "" and the dialog exactly as before: this must never make the
; installer worse.
; - Inputs travel as environment variables, never spliced into the script,
;   and the script is judged by its exit code only (nsExec output carries
;   stderr, where Windows PowerShell writes `#< CLIXML` records).
; - The file lives in $PLUGINSDIR, i.e. the elevating user's %TEMP%. Its
;   content is display-only text: shown and logged, never executed and never
;   used as a path. The script opens it with CreateNew, so a name planted
;   there beforehand (file, hard link, symlink) is never written through by
;   an elevated process: the script exits 2 and the file is not read.
;
; SV_BLOCKERS_PS source:
;  $ErrorActionPreference = 'Stop'
;  $ProgressPreference = 'SilentlyContinue'
;  $dir = $env:SV_INSTDIR
;  $out = $env:SV_BLOCKERS_OUT
;  if ([string]::IsNullOrEmpty($dir) -or [string]::IsNullOrEmpty($out)) { exit 3 }
;  $prefix = $dir.TrimEnd('\') + '\'
;  $self = 0
;  [void][int]::TryParse($env:SV_SELF_PID, [ref]$self)
;  $found = @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($prefix, 'OrdinalIgnoreCase') -and $_.ProcessId -ne $self })
;  if ($found.Count -eq 0) { exit 1 }
;  try {
;    $lines = @()
;    foreach ($p in @($found | Select-Object -First 5)) {
;      $who = '?'
;      try { $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner; if ($o.ReturnValue -eq 0 -and $o.User) { $who = '{0}\{1}' -f $o.Domain, $o.User } } catch { }
;      $lines += '{0} (PID {1}, {2}) - {3}' -f $p.Name, $p.ProcessId, $who, $p.Path
;    }
;    $fs = [System.IO.File]::Open($out, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
;    $w = New-Object System.IO.StreamWriter($fs, (New-Object System.Text.UnicodeEncoding($false, $false)))
;    try { $w.Write($lines -join "`r`n") } finally { $w.Dispose() }
;  } catch { exit 2 }
;  exit 0
!define SV_BLOCKERS_PS "JABFAHIAcgBvAHIAQQBjAHQAaQBvAG4AUAByAGUAZgBlAHIAZQBuAGMAZQAgAD0AIAAnAFMAdABvAHAAJwAKACQAUAByAG8AZwByAGUAcwBzAFAAcgBlAGYAZQByAGUAbgBjAGUAIAA9ACAAJwBTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlACcACgAkAGQAaQByACAAPQAgACQAZQBuAHYAOgBTAFYAXwBJAE4AUwBUAEQASQBSAAoAJABvAHUAdAAgAD0AIAAkAGUAbgB2ADoAUwBWAF8AQgBMAE8AQwBLAEUAUgBTAF8ATwBVAFQACgBpAGYAIAAoAFsAcwB0AHIAaQBuAGcAXQA6ADoASQBzAE4AdQBsAGwATwByAEUAbQBwAHQAeQAoACQAZABpAHIAKQAgAC0AbwByACAAWwBzAHQAcgBpAG4AZwBdADoAOgBJAHMATgB1AGwAbABPAHIARQBtAHAAdAB5ACgAJABvAHUAdAApACkAIAB7ACAAZQB4AGkAdAAgADMAIAB9AAoAJABwAHIAZQBmAGkAeAAgAD0AIAAkAGQAaQByAC4AVAByAGkAbQBFAG4AZAAoACcAXAAnACkAIAArACAAJwBcACcACgAkAHMAZQBsAGYAIAA9ACAAMAAKAFsAdgBvAGkAZABdAFsAaQBuAHQAXQA6ADoAVAByAHkAUABhAHIAcwBlACgAJABlAG4AdgA6AFMAVgBfAFMARQBMAEYAXwBQAEkARAAsACAAWwByAGUAZgBdACQAcwBlAGwAZgApAAoAJABmAG8AdQBuAGQAIAA9ACAAQAAoAEcAZQB0AC0AQwBpAG0ASQBuAHMAdABhAG4AYwBlACAALQBDAGwAYQBzAHMATgBhAG0AZQAgAFcAaQBuADMAMgBfAFAAcgBvAGMAZQBzAHMAIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAIAB8ACAAVwBoAGUAcgBlAC0ATwBiAGoAZQBjAHQAIAB7ACAAJABfAC4AUABhAHQAaAAgAC0AYQBuAGQAIAAkAF8ALgBQAGEAdABoAC4AUwB0AGEAcgB0AHMAVwBpAHQAaAAoACQAcAByAGUAZgBpAHgALAAgACcATwByAGQAaQBuAGEAbABJAGcAbgBvAHIAZQBDAGEAcwBlACcAKQAgAC0AYQBuAGQAIAAkAF8ALgBQAHIAbwBjAGUAcwBzAEkAZAAgAC0AbgBlACAAJABzAGUAbABmACAAfQApAAoAaQBmACAAKAAkAGYAbwB1AG4AZAAuAEMAbwB1AG4AdAAgAC0AZQBxACAAMAApACAAewAgAGUAeABpAHQAIAAxACAAfQAKAHQAcgB5ACAAewAKACAAIAAkAGwAaQBuAGUAcwAgAD0AIABAACgAKQAKACAAIABmAG8AcgBlAGEAYwBoACAAKAAkAHAAIABpAG4AIABAACgAJABmAG8AdQBuAGQAIAB8ACAAUwBlAGwAZQBjAHQALQBPAGIAagBlAGMAdAAgAC0ARgBpAHIAcwB0ACAANQApACkAIAB7AAoAIAAgACAAIAAkAHcAaABvACAAPQAgACcAPwAnAAoAIAAgACAAIAB0AHIAeQAgAHsAIAAkAG8AIAA9ACAASQBuAHYAbwBrAGUALQBDAGkAbQBNAGUAdABoAG8AZAAgAC0ASQBuAHAAdQB0AE8AYgBqAGUAYwB0ACAAJABwACAALQBNAGUAdABoAG8AZABOAGEAbQBlACAARwBlAHQATwB3AG4AZQByADsAIABpAGYAIAAoACQAbwAuAFIAZQB0AHUAcgBuAFYAYQBsAHUAZQAgAC0AZQBxACAAMAAgAC0AYQBuAGQAIAAkAG8ALgBVAHMAZQByACkAIAB7ACAAJAB3AGgAbwAgAD0AIAAnAHsAMAB9AFwAewAxAH0AJwAgAC0AZgAgACQAbwAuAEQAbwBtAGEAaQBuACwAIAAkAG8ALgBVAHMAZQByACAAfQAgAH0AIABjAGEAdABjAGgAIAB7ACAAfQAKACAAIAAgACAAJABsAGkAbgBlAHMAIAArAD0AIAAnAHsAMAB9ACAAKABQAEkARAAgAHsAMQB9ACwAIAB7ADIAfQApACAALQAgAHsAMwB9ACcAIAAtAGYAIAAkAHAALgBOAGEAbQBlACwAIAAkAHAALgBQAHIAbwBjAGUAcwBzAEkAZAAsACAAJAB3AGgAbwAsACAAJABwAC4AUABhAHQAaAAKACAAIAB9AAoAIAAgACQAZgBzACAAPQAgAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBGAGkAbABlAF0AOgA6AE8AcABlAG4AKAAkAG8AdQB0ACwAIABbAFMAeQBzAHQAZQBtAC4ASQBPAC4ARgBpAGwAZQBNAG8AZABlAF0AOgA6AEMAcgBlAGEAdABlAE4AZQB3ACwAIABbAFMAeQBzAHQAZQBtAC4ASQBPAC4ARgBpAGwAZQBBAGMAYwBlAHMAcwBdADoAOgBXAHIAaQB0AGUALAAgAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBGAGkAbABlAFMAaABhAHIAZQBdADoAOgBOAG8AbgBlACkACgAgACAAJAB3ACAAPQAgAE4AZQB3AC0ATwBiAGoAZQBjAHQAIABTAHkAcwB0AGUAbQAuAEkATwAuAFMAdAByAGUAYQBtAFcAcgBpAHQAZQByACgAJABmAHMALAAgACgATgBlAHcALQBPAGIAagBlAGMAdAAgAFMAeQBzAHQAZQBtAC4AVABlAHgAdAAuAFUAbgBpAGMAbwBkAGUARQBuAGMAbwBkAGkAbgBnACgAJABmAGEAbABzAGUALAAgACQAZgBhAGwAcwBlACkAKQApAAoAIAAgAHQAcgB5ACAAewAgACQAdwAuAFcAcgBpAHQAZQAoACQAbABpAG4AZQBzACAALQBqAG8AaQBuACAAIgBgAHIAYABuACIAKQAgAH0AIABmAGkAbgBhAGwAbAB5ACAAewAgACQAdwAuAEQAaQBzAHAAbwBzAGUAKAApACAAfQAKAH0AIABjAGEAdABjAGgAIAB7ACAAZQB4AGkAdAAgADIAIAB9AAoAZQB4AGkAdAAgADAA"

; SV_KILL_PS ends every process svFindProcess would find - same rule, same
; exclusion of the installer's own PID - with Stop-Process -Force. The stock
; KILL_PROCESS ran its first kill without -Force: for another account's
; process Stop-Process then asks for confirmation, and with nsExec nobody can
; answer, so the installer hung.
; SV_KILL_PS source:
;  $ErrorActionPreference = 'Stop'
;  $ProgressPreference = 'SilentlyContinue'
;  $dir = $env:SV_INSTDIR
;  if ([string]::IsNullOrEmpty($dir)) { exit 3 }
;  $prefix = $dir.TrimEnd('\') + '\'
;  $self = 0
;  [void][int]::TryParse($env:SV_SELF_PID, [ref]$self)
;  foreach ($p in @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($prefix, 'OrdinalIgnoreCase') -and $_.ProcessId -ne $self })) {
;    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
;  }
;  exit 0
!define SV_KILL_PS "JABFAHIAcgBvAHIAQQBjAHQAaQBvAG4AUAByAGUAZgBlAHIAZQBuAGMAZQAgAD0AIAAnAFMAdABvAHAAJwAKACQAUAByAG8AZwByAGUAcwBzAFAAcgBlAGYAZQByAGUAbgBjAGUAIAA9ACAAJwBTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlACcACgAkAGQAaQByACAAPQAgACQAZQBuAHYAOgBTAFYAXwBJAE4AUwBUAEQASQBSAAoAaQBmACAAKABbAHMAdAByAGkAbgBnAF0AOgA6AEkAcwBOAHUAbABsAE8AcgBFAG0AcAB0AHkAKAAkAGQAaQByACkAKQAgAHsAIABlAHgAaQB0ACAAMwAgAH0ACgAkAHAAcgBlAGYAaQB4ACAAPQAgACQAZABpAHIALgBUAHIAaQBtAEUAbgBkACgAJwBcACcAKQAgACsAIAAnAFwAJwAKACQAcwBlAGwAZgAgAD0AIAAwAAoAWwB2AG8AaQBkAF0AWwBpAG4AdABdADoAOgBUAHIAeQBQAGEAcgBzAGUAKAAkAGUAbgB2ADoAUwBWAF8AUwBFAEwARgBfAFAASQBEACwAIABbAHIAZQBmAF0AJABzAGUAbABmACkACgBmAG8AcgBlAGEAYwBoACAAKAAkAHAAIABpAG4AIABAACgARwBlAHQALQBDAGkAbQBJAG4AcwB0AGEAbgBjAGUAIAAtAEMAbABhAHMAcwBOAGEAbQBlACAAVwBpAG4AMwAyAF8AUAByAG8AYwBlAHMAcwAgAC0ARQByAHIAbwByAEEAYwB0AGkAbwBuACAAUwBpAGwAZQBuAHQAbAB5AEMAbwBuAHQAaQBuAHUAZQAgAHwAIABXAGgAZQByAGUALQBPAGIAagBlAGMAdAAgAHsAIAAkAF8ALgBQAGEAdABoACAALQBhAG4AZAAgACQAXwAuAFAAYQB0AGgALgBTAHQAYQByAHQAcwBXAGkAdABoACgAJABwAHIAZQBmAGkAeAAsACAAJwBPAHIAZABpAG4AYQBsAEkAZwBuAG8AcgBlAEMAYQBzAGUAJwApACAALQBhAG4AZAAgACQAXwAuAFAAcgBvAGMAZQBzAHMASQBkACAALQBuAGUAIAAkAHMAZQBsAGYAIAB9ACkAKQAgAHsACgAgACAAUwB0AG8AcAAtAFAAcgBvAGMAZQBzAHMAIAAtAEkAZAAgACQAcAAuAFAAcgBvAGMAZQBzAHMASQBkACAALQBGAG8AcgBjAGUAIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUACgB9AAoAZQB4AGkAdAAgADAA"

; SV_LOCKED_PS names files in $INSTDIR that a program OUTSIDE it holds open
; without delete sharing - the old uninstaller cannot move those, and
; electron-builder then shows its own "cannot be closed" box with no list
; (0.10.2 in the field; probe run C). Opening a file for DELETE with full
; sharing fails with a sharing violation exactly then, and changes nothing.
; No Add-Type / Restart Manager: that would compile and load code in the
; elevating user's %TEMP% (SEC-9) - the dialog points to resmon instead.
; Exit: 0 found + list written, 2 found but no list, 1 none, 3 no input.
; SV_LOCKED_PS source:
;  $ErrorActionPreference = 'Stop'
;  $ProgressPreference = 'SilentlyContinue'
;  $dir = $env:SV_INSTDIR
;  $out = $env:SV_BLOCKERS_OUT
;  if ([string]::IsNullOrEmpty($dir) -or [string]::IsNullOrEmpty($out)) { exit 3 }
;  $prefix = $dir.TrimEnd('\') + '\'
;  $busy = @()
;  foreach ($f in @(Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue)) {
;    try {
;      $s = New-Object System.IO.FileStream($f.FullName, [System.IO.FileMode]::Open, [System.Security.AccessControl.FileSystemRights]::Delete, [System.IO.FileShare]'ReadWrite, Delete', 4096, [System.IO.FileOptions]::None)
;      $s.Dispose()
;    } catch [System.IO.IOException] { $busy += $f.FullName.Substring($prefix.Length) } catch { }
;    if ($busy.Count -ge 5) { break }
;  }
;  if ($busy.Count -eq 0) { exit 1 }
;  try {
;    $fs = [System.IO.File]::Open($out, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
;    $w = New-Object System.IO.StreamWriter($fs, (New-Object System.Text.UnicodeEncoding($false, $false)))
;    try { $w.Write($busy -join "`r`n") } finally { $w.Dispose() }
;  } catch { exit 2 }
;  exit 0
!define SV_LOCKED_PS "JABFAHIAcgBvAHIAQQBjAHQAaQBvAG4AUAByAGUAZgBlAHIAZQBuAGMAZQAgAD0AIAAnAFMAdABvAHAAJwAKACQAUAByAG8AZwByAGUAcwBzAFAAcgBlAGYAZQByAGUAbgBjAGUAIAA9ACAAJwBTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlACcACgAkAGQAaQByACAAPQAgACQAZQBuAHYAOgBTAFYAXwBJAE4AUwBUAEQASQBSAAoAJABvAHUAdAAgAD0AIAAkAGUAbgB2ADoAUwBWAF8AQgBMAE8AQwBLAEUAUgBTAF8ATwBVAFQACgBpAGYAIAAoAFsAcwB0AHIAaQBuAGcAXQA6ADoASQBzAE4AdQBsAGwATwByAEUAbQBwAHQAeQAoACQAZABpAHIAKQAgAC0AbwByACAAWwBzAHQAcgBpAG4AZwBdADoAOgBJAHMATgB1AGwAbABPAHIARQBtAHAAdAB5ACgAJABvAHUAdAApACkAIAB7ACAAZQB4AGkAdAAgADMAIAB9AAoAJABwAHIAZQBmAGkAeAAgAD0AIAAkAGQAaQByAC4AVAByAGkAbQBFAG4AZAAoACcAXAAnACkAIAArACAAJwBcACcACgAkAGIAdQBzAHkAIAA9ACAAQAAoACkACgBmAG8AcgBlAGEAYwBoACAAKAAkAGYAIABpAG4AIABAACgARwBlAHQALQBDAGgAaQBsAGQASQB0AGUAbQAgAC0ATABpAHQAZQByAGEAbABQAGEAdABoACAAJABkAGkAcgAgAC0AUgBlAGMAdQByAHMAZQAgAC0ARgBpAGwAZQAgAC0ARgBvAHIAYwBlACAALQBFAHIAcgBvAHIAQQBjAHQAaQBvAG4AIABTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlACkAKQAgAHsACgAgACAAdAByAHkAIAB7AAoAIAAgACAAIAAkAHMAIAA9ACAATgBlAHcALQBPAGIAagBlAGMAdAAgAFMAeQBzAHQAZQBtAC4ASQBPAC4ARgBpAGwAZQBTAHQAcgBlAGEAbQAoACQAZgAuAEYAdQBsAGwATgBhAG0AZQAsACAAWwBTAHkAcwB0AGUAbQAuAEkATwAuAEYAaQBsAGUATQBvAGQAZQBdADoAOgBPAHAAZQBuACwAIABbAFMAeQBzAHQAZQBtAC4AUwBlAGMAdQByAGkAdAB5AC4AQQBjAGMAZQBzAHMAQwBvAG4AdAByAG8AbAAuAEYAaQBsAGUAUwB5AHMAdABlAG0AUgBpAGcAaAB0AHMAXQA6ADoARABlAGwAZQB0AGUALAAgAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBGAGkAbABlAFMAaABhAHIAZQBdACcAUgBlAGEAZABXAHIAaQB0AGUALAAgAEQAZQBsAGUAdABlACcALAAgADQAMAA5ADYALAAgAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBGAGkAbABlAE8AcAB0AGkAbwBuAHMAXQA6ADoATgBvAG4AZQApAAoAIAAgACAAIAAkAHMALgBEAGkAcwBwAG8AcwBlACgAKQAKACAAIAB9ACAAYwBhAHQAYwBoACAAWwBTAHkAcwB0AGUAbQAuAEkATwAuAEkATwBFAHgAYwBlAHAAdABpAG8AbgBdACAAewAgACQAYgB1AHMAeQAgACsAPQAgACQAZgAuAEYAdQBsAGwATgBhAG0AZQAuAFMAdQBiAHMAdAByAGkAbgBnACgAJABwAHIAZQBmAGkAeAAuAEwAZQBuAGcAdABoACkAIAB9ACAAYwBhAHQAYwBoACAAewAgAH0ACgAgACAAaQBmACAAKAAkAGIAdQBzAHkALgBDAG8AdQBuAHQAIAAtAGcAZQAgADUAKQAgAHsAIABiAHIAZQBhAGsAIAB9AAoAfQAKAGkAZgAgACgAJABiAHUAcwB5AC4AQwBvAHUAbgB0ACAALQBlAHEAIAAwACkAIAB7ACAAZQB4AGkAdAAgADEAIAB9AAoAdAByAHkAIAB7AAoAIAAgACQAZgBzACAAPQAgAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBGAGkAbABlAF0AOgA6AE8AcABlAG4AKAAkAG8AdQB0ACwAIABbAFMAeQBzAHQAZQBtAC4ASQBPAC4ARgBpAGwAZQBNAG8AZABlAF0AOgA6AEMAcgBlAGEAdABlAE4AZQB3ACwAIABbAFMAeQBzAHQAZQBtAC4ASQBPAC4ARgBpAGwAZQBBAGMAYwBlAHMAcwBdADoAOgBXAHIAaQB0AGUALAAgAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBGAGkAbABlAFMAaABhAHIAZQBdADoAOgBOAG8AbgBlACkACgAgACAAJAB3ACAAPQAgAE4AZQB3AC0ATwBiAGoAZQBjAHQAIABTAHkAcwB0AGUAbQAuAEkATwAuAFMAdAByAGUAYQBtAFcAcgBpAHQAZQByACgAJABmAHMALAAgACgATgBlAHcALQBPAGIAagBlAGMAdAAgAFMAeQBzAHQAZQBtAC4AVABlAHgAdAAuAFUAbgBpAGMAbwBkAGUARQBuAGMAbwBkAGkAbgBnACgAJABmAGEAbABzAGUALAAgACQAZgBhAGwAcwBlACkAKQApAAoAIAAgAHQAcgB5ACAAewAgACQAdwAuAFcAcgBpAHQAZQAoACQAYgB1AHMAeQAgAC0AagBvAGkAbgAgACIAYAByAGAAbgAiACkAIAB9ACAAZgBpAG4AYQBsAGwAeQAgAHsAIAAkAHcALgBEAGkAcwBwAG8AcwBlACgAKQAgAH0ACgB9ACAAYwBhAHQAYwBoACAAewAgAGUAeABpAHQAIAAyACAAfQAKAGUAeABpAHQAIAAwAA=="

!macro svListBlockers OUT
  StrCpy ${OUT} ""
  ; Only the list the last svFindProcess wrote (exit 0) - never a file it
  ; could not write, which may be a name planted in %TEMP%.
  ${If} $SvFindExit == 0
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    StrCpy $1 "$PLUGINSDIR\sv-blockers.txt"
    ClearErrors
    FileOpen $0 $1 r
    ${IfNot} ${Errors}
      StrCpy $2 0
      ${Do}
        ; Cleared first: a read that returns nothing must never repeat a
        ; stale value. Built with the Linux makensis from electron-builder's
        ; cache (newer than its 3.04 stubs) FileReadUTF16LE neither reads
        ; nor sets the error flag; the Windows makensis.exe is fine.
        StrCpy $3 ""
        ClearErrors
        FileReadUTF16LE $0 $3
        ${If} ${Errors}
        ${OrIf} $3 == ""
          ${Break}
        ${EndIf}
        ; FileRead keeps the line break.
        ${Do}
          StrCpy $4 $3 1 -1
          ${If} $4 == "$\r"
          ${OrIf} $4 == "$\n"
            StrCpy $3 $3 -1
          ${Else}
            ${Break}
          ${EndIf}
        ${Loop}
        ${If} $3 != ""
          DetailPrint "Still running: $3"
          !insertmacro svLog "named in dialog: $3"
          StrCpy ${OUT} "${OUT}$\r$\n$3"
        ${EndIf}
        IntOp $2 $2 + 1
      ${LoopUntil} $2 >= 5
      FileClose $0
    ${EndIf}
    Delete $1
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend

; Is anything running from $INSTDIR? Sets ${_RETURN} to 0 when it is, and
; writes the processes it found for svListBlockers IN THE SAME QUERY.
; - electron-builder's FIND_PROCESS asks `(Get-CimInstance ... | ? {...}).Count
;   -gt 0`; in Windows PowerShell 5.1 a single CimInstance has no Count, so ONE
;   process under $INSTDIR read as "not running" (0.10.2 VM gate) and the
;   installer went on into locked files. SV_BLOCKERS_PS counts an array.
; - 0.10.2 in the field showed "cannot be closed" with an EMPTY list: the list
;   came from a second, later query, under ErrorActionPreference Stop. Now the
;   dialog names exactly what blocked, and one unreadable process no longer
;   fails the enumeration.
; - Never this process: an old uninstaller run in place (electron-builder's
;   TryInPlace) lives in $INSTDIR and would find and kill itself.
; - The folder itself, not siblings: 'C:\Program Files\SyncVault\', so
;   SyncVault.daemon-update (our stash) never matches.
; Script exit: 0 found + list written, 2 found but no list, 1 nothing found,
; 3 no input. Inputs go in as environment variables, never spliced into
; command text; an empty folder must not match every process. Any other
; result (powershell.exe blocked, crashed): FIND_PROCESS's tasklist fallback,
; marked in $SvFindExit for the dialog. ${_RETURN} must not be $0-$2
; (borrowed and restored); the retry loop passes $R0.
!macro svFindProcess _RETURN
  Push $0
  Push $1
  Push $2
  ; In the uninstaller $PLUGINSDIR exists only after this.
  InitPluginsDir
  ; Handed to System::Call in registers, not as quoted text, so no
  ; character in a path can reach its parameter parser.
  StrCpy $0 "$INSTDIR"
  StrCpy $1 "$PLUGINSDIR\sv-blockers.txt"
  StrCpy $2 $pid
  Delete $1
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_INSTDIR", t r0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_BLOCKERS_OUT", t r1)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_SELF_PID", t r2)i'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_BLOCKERS_PS}`
  Pop $SvFindExit
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_INSTDIR", p 0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_BLOCKERS_OUT", p 0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_SELF_PID", p 0)i'
  Pop $2
  Pop $1
  Pop $0
  ${If} $SvFindExit == 0
  ${OrIf} $SvFindExit == 2
    StrCpy ${_RETURN} 0
  ${ElseIf} $SvFindExit == 1
    StrCpy ${_RETURN} 1
  ${Else}
    StrCpy $SvFindExit "tasklist $SvFindExit"
    !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" ${_RETURN}
  ${EndIf}
!macroend

; Ends what svFindProcess finds (SV_KILL_PS). Without a usable PowerShell:
; taskkill /F by image name, sparing this process - not the stock
; KILL_PROCESS, whose per-machine branch drops the force flag (SyncVault
; answers a plain close by hiding to the tray, so it never ended).
!macro svKillProcess
  Push $0
  Push $1
  StrCpy $0 "$INSTDIR"
  StrCpy $1 $pid
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_INSTDIR", t r0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_SELF_PID", t r1)i'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_KILL_PS}`
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_INSTDIR", p 0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_SELF_PID", p 0)i'
  ${If} $0 != 0
    nsExec::Exec `"$SYSDIR\taskkill.exe" /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne $pid"`
    Pop $0
  ${EndIf}
  Pop $1
  Pop $0
!macroend

; Sets ${_RETURN} to 0 when SV_LOCKED_PS found held files (list written for
; svListBlockers), 1 otherwise - also when the script could not run: then the
; stock uninstall loop still guards the update. Borrows and restores $0/$1.
!macro svFindLockedFiles _RETURN
  Push $0
  Push $1
  InitPluginsDir
  StrCpy $0 "$INSTDIR"
  StrCpy $1 "$PLUGINSDIR\sv-blockers.txt"
  Delete $1
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_INSTDIR", t r0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_BLOCKERS_OUT", t r1)i'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_LOCKED_PS}`
  Pop $SvFindExit
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_INSTDIR", p 0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_BLOCKERS_OUT", p 0)i'
  Pop $1
  Pop $0
  ${If} $SvFindExit == 0
  ${OrIf} $SvFindExit == 2
    StrCpy ${_RETURN} 0
  ${Else}
    StrCpy ${_RETURN} 1
  ${EndIf}
!macroend

; ---------------------------------------------------------------------------
; Setup log. 0.10.2 -> 0.10.5 in the field (a domain controller over RDP)
; stopped at electron-builder's own "cannot be closed" box - no list, nothing
; running, every file in place - and the VM never reproduced it. The old
; uninstaller runs with /S, so why it failed was never visible. Setup AND
; uninstaller now append to one log, and a failed old uninstaller is
; diagnosed into it (SV_DIAG_PS).
; - Next to $INSTDIR, like the daemon stash: under Program Files only
;   administrators can create it, so an elevated append cannot be redirected
;   through a link an unelevated process planted (SEC-9) - which rules out
;   $PLUGINSDIR, %TEMP% and the Desktop. Not inside $INSTDIR: the old
;   uninstaller empties that.
; - Logging must never change the installer: svLog borrows $8/$9 and gives
;   them back, and a log that cannot be opened is skipped. It clears the
;   error flag, so callers read ${Errors} before logging.
; - Rotated at 512 KB (one .old kept).
; ---------------------------------------------------------------------------
!define SV_LOG_DIR "$INSTDIR.setup-log"
; "yes"/"no" once svLogInit ran. Functions in this file are compiled when it
; is included - before electron-builder adds its plugin folder - so they
; cannot use ${isUpdated} (StdUtils::TestParameter: "Plugin not found" in the
; Windows build). They read this instead.
Var SvUpdated
!define SV_LOG_FILE "$INSTDIR.setup-log\setup.log"

!macro svLog TEXT
  Push $9
  Push $8
  System::Call 'kernel32::GetTickCount()i .r8'
  ClearErrors
  FileOpen $9 "${SV_LOG_FILE}" a
  ${IfNot} ${Errors}
    FileSeek $9 0 END
    FileWrite $9 "[$8] ${TEXT}$\r$\n"
    FileClose $9
  ${EndIf}
  Pop $8
  Pop $9
!macroend

!macro svLogInit
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  CreateDirectory "${SV_LOG_DIR}"
  ClearErrors
  FileOpen $0 "${SV_LOG_FILE}" r
  ${IfNot} ${Errors}
    FileSeek $0 0 END $1
    FileClose $0
    ${If} $1 > 524288
      Delete "${SV_LOG_FILE}.old"
      Rename "${SV_LOG_FILE}" "${SV_LOG_FILE}.old"
    ${EndIf}
  ${EndIf}
  ${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6
  !ifdef BUILD_UNINSTALLER
    !insertmacro svLog "===== SyncVault ${VERSION} uninstaller $2-$1-$0 $4:$5:$6"
  !else
    !insertmacro svLog "===== SyncVault ${VERSION} setup $2-$1-$0 $4:$5:$6"
  !endif
  ReadEnvStr $0 "USERNAME"
  ReadEnvStr $1 "TEMP"
  ReadEnvStr $2 "SESSIONNAME"
  StrCpy $3 "no"
  ${If} ${isUpdated}
    StrCpy $3 "yes"
  ${EndIf}
  StrCpy $SvUpdated $3
  StrCpy $4 "no"
  ${If} ${Silent}
    StrCpy $4 "yes"
  ${EndIf}
  !insertmacro svLog "user=$0 session=$2 updated=$3 silent=$4 TEMP=$1"
  !insertmacro svLog "instdir=$INSTDIR exe=$EXEPATH cmdline=$CMDLINE"
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; SV_DIAG_PS reads what can make the old uninstaller fail - processes in
; $INSTDIR (any session), files it cannot open for DELETE (with the reason,
; not only sharing violations), odd attributes, the longest path it moves to
; %TEMP%, every SyncVault uninstall entry (HKLM and HKCU: electron-builder
; runs the uninstaller of BOTH), Defender's controlled folder access and
; whether this token counts as administrator (the field DC's old uninstaller
; said it did not) - and appends it to the log. It changes nothing.
; nsExec starts the 32-bit PowerShell (the setup is a 32-bit process, so
; System32 is redirected): HKLM:\SOFTWARE there is the WOW6432Node view and
; never shows electron-builder's 64-bit uninstall key. The registry is read
; through RegistryKey.OpenBaseKey with both views (found in the VM).
; Exit: 0 written, 2 log not writable, 3 no input.
; SV_DIAG_PS source:
;  $ErrorActionPreference = 'Continue'
;  $ProgressPreference = 'SilentlyContinue'
;  $dir = $env:SV_INSTDIR
;  $log = $env:SV_LOG
;  if ([string]::IsNullOrEmpty($dir) -or [string]::IsNullOrEmpty($log)) { exit 3 }
;  $prefix = $dir.TrimEnd('\') + '\'
;  $o = New-Object System.Collections.Generic.List[string]
;  $o.Add('--- diagnosis ' + (Get-Date -Format o) + ' TEMP=' + $env:TEMP)
;  foreach ($p in @(Get-CimInstance -ClassName Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($prefix, 'OrdinalIgnoreCase') })) {
;    $o.Add('process: {0} PID {1} session {2} - {3}' -f $p.Name, $p.ProcessId, $p.SessionId, $p.Path)
;  }
;  $items = @(Get-ChildItem -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue)
;  $o.Add('entries: ' + $items.Count)
;  $odd = [System.IO.FileAttributes]'ReparsePoint, ReadOnly, System'
;  $max = ''
;  $n = 0
;  foreach ($f in $items) {
;    $rel = $f.FullName.Substring($prefix.Length)
;    if ($rel.Length -gt $max.Length) { $max = $rel }
;    if ($n -ge 25) { continue }
;    if (($f.Attributes -band $odd) -ne 0) { $o.Add('attributes: ' + $rel + ' = ' + $f.Attributes); $n++ }
;    if (-not $f.PSIsContainer) {
;      try {
;        $s = New-Object System.IO.FileStream($f.FullName, [System.IO.FileMode]::Open, [System.Security.AccessControl.FileSystemRights]::Delete, [System.IO.FileShare]'ReadWrite, Delete', 4096, [System.IO.FileOptions]::None)
;        $s.Dispose()
;      } catch { $e = $_.Exception.GetBaseException(); $o.Add('cannot delete: ' + $rel + ' - ' + $e.GetType().Name + ': ' + $e.Message); $n++ }
;    }
;  }
;  $o.Add('longest path: ' + $max.Length + ' ' + $max)
;  foreach ($h in 'LocalMachine', 'CurrentUser') {
;    foreach ($v in 'Registry64', 'Registry32') {
;      $k = [Microsoft.Win32.RegistryKey]::OpenBaseKey($h, $v).OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall')
;      if (-not $k) { continue }
;      foreach ($u in @($k.GetSubKeyNames() | ForEach-Object { $k.OpenSubKey($_) } | Where-Object { $_ -and ([string]$_.GetValue('DisplayName')) -like 'SyncVault*' })) {
;        $us = [string]$u.GetValue('UninstallString')
;        $x = ''
;        if ($us -match '^"([^"]+)"') { $x = ' exists=' + (Test-Path -LiteralPath $Matches[1]) }
;        $o.Add('uninstall entry ' + $h + ' ' + $v + ' ' + $u.GetValue('DisplayVersion') + ': ' + $us + $x)
;      }
;    }
;  }
;  try { $id = [System.Security.Principal.WindowsIdentity]::GetCurrent(); $o.Add('token: ' + $id.Name + ' admin=' + (New-Object System.Security.Principal.WindowsPrincipal($id)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) } catch { }
;  try { $g = @(& (Join-Path ([Environment]::SystemDirectory) 'whoami.exe') /groups /fo csv /nh); $o.Add('high integrity=' + [bool]($g -match 'S-1-16-12288')); $o.Add('groups: ' + ($g -join ' | ')) } catch { }
;  try { $o.Add('Defender ControlledFolderAccess=' + (Get-MpPreference -ErrorAction Stop).EnableControlledFolderAccess) } catch { }
;  try { [System.IO.File]::AppendAllText($log, ($o -join "`r`n") + "`r`n") } catch { exit 2 }
;  exit 0
!define SV_DIAG_PS "JABFAHIAcgBvAHIAQQBjAHQAaQBvAG4AUAByAGUAZgBlAHIAZQBuAGMAZQAgAD0AIAAnAEMAbwBuAHQAaQBuAHUAZQAnAAoAJABQAHIAbwBnAHIAZQBzAHMAUAByAGUAZgBlAHIAZQBuAGMAZQAgAD0AIAAnAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAJwAKACQAZABpAHIAIAA9ACAAJABlAG4AdgA6AFMAVgBfAEkATgBTAFQARABJAFIACgAkAGwAbwBnACAAPQAgACQAZQBuAHYAOgBTAFYAXwBMAE8ARwAKAGkAZgAgACgAWwBzAHQAcgBpAG4AZwBdADoAOgBJAHMATgB1AGwAbABPAHIARQBtAHAAdAB5ACgAJABkAGkAcgApACAALQBvAHIAIABbAHMAdAByAGkAbgBnAF0AOgA6AEkAcwBOAHUAbABsAE8AcgBFAG0AcAB0AHkAKAAkAGwAbwBnACkAKQAgAHsAIABlAHgAaQB0ACAAMwAgAH0ACgAkAHAAcgBlAGYAaQB4ACAAPQAgACQAZABpAHIALgBUAHIAaQBtAEUAbgBkACgAJwBcACcAKQAgACsAIAAnAFwAJwAKACQAbwAgAD0AIABOAGUAdwAtAE8AYgBqAGUAYwB0ACAAUwB5AHMAdABlAG0ALgBDAG8AbABsAGUAYwB0AGkAbwBuAHMALgBHAGUAbgBlAHIAaQBjAC4ATABpAHMAdABbAHMAdAByAGkAbgBnAF0ACgAkAG8ALgBBAGQAZAAoACcALQAtAC0AIABkAGkAYQBnAG4AbwBzAGkAcwAgACcAIAArACAAKABHAGUAdAAtAEQAYQB0AGUAIAAtAEYAbwByAG0AYQB0ACAAbwApACAAKwAgACcAIABUAEUATQBQAD0AJwAgACsAIAAkAGUAbgB2ADoAVABFAE0AUAApAAoAZgBvAHIAZQBhAGMAaAAgACgAJABwACAAaQBuACAAQAAoAEcAZQB0AC0AQwBpAG0ASQBuAHMAdABhAG4AYwBlACAALQBDAGwAYQBzAHMATgBhAG0AZQAgAFcAaQBuADMAMgBfAFAAcgBvAGMAZQBzAHMAIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAIAB8ACAAVwBoAGUAcgBlAC0ATwBiAGoAZQBjAHQAIAB7ACAAJABfAC4AUABhAHQAaAAgAC0AYQBuAGQAIAAkAF8ALgBQAGEAdABoAC4AUwB0AGEAcgB0AHMAVwBpAHQAaAAoACQAcAByAGUAZgBpAHgALAAgACcATwByAGQAaQBuAGEAbABJAGcAbgBvAHIAZQBDAGEAcwBlACcAKQAgAH0AKQApACAAewAKACAAIAAkAG8ALgBBAGQAZAAoACcAcAByAG8AYwBlAHMAcwA6ACAAewAwAH0AIABQAEkARAAgAHsAMQB9ACAAcwBlAHMAcwBpAG8AbgAgAHsAMgB9ACAALQAgAHsAMwB9ACcAIAAtAGYAIAAkAHAALgBOAGEAbQBlACwAIAAkAHAALgBQAHIAbwBjAGUAcwBzAEkAZAAsACAAJABwAC4AUwBlAHMAcwBpAG8AbgBJAGQALAAgACQAcAAuAFAAYQB0AGgAKQAKAH0ACgAkAGkAdABlAG0AcwAgAD0AIABAACgARwBlAHQALQBDAGgAaQBsAGQASQB0AGUAbQAgAC0ATABpAHQAZQByAGEAbABQAGEAdABoACAAJABkAGkAcgAgAC0AUgBlAGMAdQByAHMAZQAgAC0ARgBvAHIAYwBlACAALQBFAHIAcgBvAHIAQQBjAHQAaQBvAG4AIABTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlACkACgAkAG8ALgBBAGQAZAAoACcAZQBuAHQAcgBpAGUAcwA6ACAAJwAgACsAIAAkAGkAdABlAG0AcwAuAEMAbwB1AG4AdAApAAoAJABvAGQAZAAgAD0AIABbAFMAeQBzAHQAZQBtAC4ASQBPAC4ARgBpAGwAZQBBAHQAdAByAGkAYgB1AHQAZQBzAF0AJwBSAGUAcABhAHIAcwBlAFAAbwBpAG4AdAAsACAAUgBlAGEAZABPAG4AbAB5ACwAIABTAHkAcwB0AGUAbQAnAAoAJABtAGEAeAAgAD0AIAAnACcACgAkAG4AIAA9ACAAMAAKAGYAbwByAGUAYQBjAGgAIAAoACQAZgAgAGkAbgAgACQAaQB0AGUAbQBzACkAIAB7AAoAIAAgACQAcgBlAGwAIAA9ACAAJABmAC4ARgB1AGwAbABOAGEAbQBlAC4AUwB1AGIAcwB0AHIAaQBuAGcAKAAkAHAAcgBlAGYAaQB4AC4ATABlAG4AZwB0AGgAKQAKACAAIABpAGYAIAAoACQAcgBlAGwALgBMAGUAbgBnAHQAaAAgAC0AZwB0ACAAJABtAGEAeAAuAEwAZQBuAGcAdABoACkAIAB7ACAAJABtAGEAeAAgAD0AIAAkAHIAZQBsACAAfQAKACAAIABpAGYAIAAoACQAbgAgAC0AZwBlACAAMgA1ACkAIAB7ACAAYwBvAG4AdABpAG4AdQBlACAAfQAKACAAIABpAGYAIAAoACgAJABmAC4AQQB0AHQAcgBpAGIAdQB0AGUAcwAgAC0AYgBhAG4AZAAgACQAbwBkAGQAKQAgAC0AbgBlACAAMAApACAAewAgACQAbwAuAEEAZABkACgAJwBhAHQAdAByAGkAYgB1AHQAZQBzADoAIAAnACAAKwAgACQAcgBlAGwAIAArACAAJwAgAD0AIAAnACAAKwAgACQAZgAuAEEAdAB0AHIAaQBiAHUAdABlAHMAKQA7ACAAJABuACsAKwAgAH0ACgAgACAAaQBmACAAKAAtAG4AbwB0ACAAJABmAC4AUABTAEkAcwBDAG8AbgB0AGEAaQBuAGUAcgApACAAewAKACAAIAAgACAAdAByAHkAIAB7AAoAIAAgACAAIAAgACAAJABzACAAPQAgAE4AZQB3AC0ATwBiAGoAZQBjAHQAIABTAHkAcwB0AGUAbQAuAEkATwAuAEYAaQBsAGUAUwB0AHIAZQBhAG0AKAAkAGYALgBGAHUAbABsAE4AYQBtAGUALAAgAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBGAGkAbABlAE0AbwBkAGUAXQA6ADoATwBwAGUAbgAsACAAWwBTAHkAcwB0AGUAbQAuAFMAZQBjAHUAcgBpAHQAeQAuAEEAYwBjAGUAcwBzAEMAbwBuAHQAcgBvAGwALgBGAGkAbABlAFMAeQBzAHQAZQBtAFIAaQBnAGgAdABzAF0AOgA6AEQAZQBsAGUAdABlACwAIABbAFMAeQBzAHQAZQBtAC4ASQBPAC4ARgBpAGwAZQBTAGgAYQByAGUAXQAnAFIAZQBhAGQAVwByAGkAdABlACwAIABEAGUAbABlAHQAZQAnACwAIAA0ADAAOQA2ACwAIABbAFMAeQBzAHQAZQBtAC4ASQBPAC4ARgBpAGwAZQBPAHAAdABpAG8AbgBzAF0AOgA6AE4AbwBuAGUAKQAKACAAIAAgACAAIAAgACQAcwAuAEQAaQBzAHAAbwBzAGUAKAApAAoAIAAgACAAIAB9ACAAYwBhAHQAYwBoACAAewAgACQAZQAgAD0AIAAkAF8ALgBFAHgAYwBlAHAAdABpAG8AbgAuAEcAZQB0AEIAYQBzAGUARQB4AGMAZQBwAHQAaQBvAG4AKAApADsAIAAkAG8ALgBBAGQAZAAoACcAYwBhAG4AbgBvAHQAIABkAGUAbABlAHQAZQA6ACAAJwAgACsAIAAkAHIAZQBsACAAKwAgACcAIAAtACAAJwAgACsAIAAkAGUALgBHAGUAdABUAHkAcABlACgAKQAuAE4AYQBtAGUAIAArACAAJwA6ACAAJwAgACsAIAAkAGUALgBNAGUAcwBzAGEAZwBlACkAOwAgACQAbgArACsAIAB9AAoAIAAgAH0ACgB9AAoAJABvAC4AQQBkAGQAKAAnAGwAbwBuAGcAZQBzAHQAIABwAGEAdABoADoAIAAnACAAKwAgACQAbQBhAHgALgBMAGUAbgBnAHQAaAAgACsAIAAnACAAJwAgACsAIAAkAG0AYQB4ACkACgBmAG8AcgBlAGEAYwBoACAAKAAkAGgAIABpAG4AIAAnAEwAbwBjAGEAbABNAGEAYwBoAGkAbgBlACcALAAgACcAQwB1AHIAcgBlAG4AdABVAHMAZQByACcAKQAgAHsACgAgACAAZgBvAHIAZQBhAGMAaAAgACgAJAB2ACAAaQBuACAAJwBSAGUAZwBpAHMAdAByAHkANgA0ACcALAAgACcAUgBlAGcAaQBzAHQAcgB5ADMAMgAnACkAIAB7AAoAIAAgACAAIAAkAGsAIAA9ACAAWwBNAGkAYwByAG8AcwBvAGYAdAAuAFcAaQBuADMAMgAuAFIAZQBnAGkAcwB0AHIAeQBLAGUAeQBdADoAOgBPAHAAZQBuAEIAYQBzAGUASwBlAHkAKAAkAGgALAAgACQAdgApAC4ATwBwAGUAbgBTAHUAYgBLAGUAeQAoACcAUwBPAEYAVABXAEEAUgBFAFwATQBpAGMAcgBvAHMAbwBmAHQAXABXAGkAbgBkAG8AdwBzAFwAQwB1AHIAcgBlAG4AdABWAGUAcgBzAGkAbwBuAFwAVQBuAGkAbgBzAHQAYQBsAGwAJwApAAoAIAAgACAAIABpAGYAIAAoAC0AbgBvAHQAIAAkAGsAKQAgAHsAIABjAG8AbgB0AGkAbgB1AGUAIAB9AAoAIAAgACAAIABmAG8AcgBlAGEAYwBoACAAKAAkAHUAIABpAG4AIABAACgAJABrAC4ARwBlAHQAUwB1AGIASwBlAHkATgBhAG0AZQBzACgAKQAgAHwAIABGAG8AcgBFAGEAYwBoAC0ATwBiAGoAZQBjAHQAIAB7ACAAJABrAC4ATwBwAGUAbgBTAHUAYgBLAGUAeQAoACQAXwApACAAfQAgAHwAIABXAGgAZQByAGUALQBPAGIAagBlAGMAdAAgAHsAIAAkAF8AIAAtAGEAbgBkACAAKABbAHMAdAByAGkAbgBnAF0AJABfAC4ARwBlAHQAVgBhAGwAdQBlACgAJwBEAGkAcwBwAGwAYQB5AE4AYQBtAGUAJwApACkAIAAtAGwAaQBrAGUAIAAnAFMAeQBuAGMAVgBhAHUAbAB0ACoAJwAgAH0AKQApACAAewAKACAAIAAgACAAIAAgACQAdQBzACAAPQAgAFsAcwB0AHIAaQBuAGcAXQAkAHUALgBHAGUAdABWAGEAbAB1AGUAKAAnAFUAbgBpAG4AcwB0AGEAbABsAFMAdAByAGkAbgBnACcAKQAKACAAIAAgACAAIAAgACQAeAAgAD0AIAAnACcACgAgACAAIAAgACAAIABpAGYAIAAoACQAdQBzACAALQBtAGEAdABjAGgAIAAnAF4AIgAoAFsAXgAiAF0AKwApACIAJwApACAAewAgACQAeAAgAD0AIAAnACAAZQB4AGkAcwB0AHMAPQAnACAAKwAgACgAVABlAHMAdAAtAFAAYQB0AGgAIAAtAEwAaQB0AGUAcgBhAGwAUABhAHQAaAAgACQATQBhAHQAYwBoAGUAcwBbADEAXQApACAAfQAKACAAIAAgACAAIAAgACQAbwAuAEEAZABkACgAJwB1AG4AaQBuAHMAdABhAGwAbAAgAGUAbgB0AHIAeQAgACcAIAArACAAJABoACAAKwAgACcAIAAnACAAKwAgACQAdgAgACsAIAAnACAAJwAgACsAIAAkAHUALgBHAGUAdABWAGEAbAB1AGUAKAAnAEQAaQBzAHAAbABhAHkAVgBlAHIAcwBpAG8AbgAnACkAIAArACAAJwA6ACAAJwAgACsAIAAkAHUAcwAgACsAIAAkAHgAKQAKACAAIAAgACAAfQAKACAAIAB9AAoAfQAKAHQAcgB5ACAAewAgACQAaQBkACAAPQAgAFsAUwB5AHMAdABlAG0ALgBTAGUAYwB1AHIAaQB0AHkALgBQAHIAaQBuAGMAaQBwAGEAbAAuAFcAaQBuAGQAbwB3AHMASQBkAGUAbgB0AGkAdAB5AF0AOgA6AEcAZQB0AEMAdQByAHIAZQBuAHQAKAApADsAIAAkAG8ALgBBAGQAZAAoACcAdABvAGsAZQBuADoAIAAnACAAKwAgACQAaQBkAC4ATgBhAG0AZQAgACsAIAAnACAAYQBkAG0AaQBuAD0AJwAgACsAIAAoAE4AZQB3AC0ATwBiAGoAZQBjAHQAIABTAHkAcwB0AGUAbQAuAFMAZQBjAHUAcgBpAHQAeQAuAFAAcgBpAG4AYwBpAHAAYQBsAC4AVwBpAG4AZABvAHcAcwBQAHIAaQBuAGMAaQBwAGEAbAAoACQAaQBkACkAKQAuAEkAcwBJAG4AUgBvAGwAZQAoAFsAUwB5AHMAdABlAG0ALgBTAGUAYwB1AHIAaQB0AHkALgBQAHIAaQBuAGMAaQBwAGEAbAAuAFcAaQBuAGQAbwB3AHMAQgB1AGkAbAB0AEkAbgBSAG8AbABlAF0AOgA6AEEAZABtAGkAbgBpAHMAdAByAGEAdABvAHIAKQApACAAfQAgAGMAYQB0AGMAaAAgAHsAIAB9AAoAdAByAHkAIAB7ACAAJABnACAAPQAgAEAAKAAmACAAKABKAG8AaQBuAC0AUABhAHQAaAAgACgAWwBFAG4AdgBpAHIAbwBuAG0AZQBuAHQAXQA6ADoAUwB5AHMAdABlAG0ARABpAHIAZQBjAHQAbwByAHkAKQAgACcAdwBoAG8AYQBtAGkALgBlAHgAZQAnACkAIAAvAGcAcgBvAHUAcABzACAALwBmAG8AIABjAHMAdgAgAC8AbgBoACkAOwAgACQAbwAuAEEAZABkACgAJwBoAGkAZwBoACAAaQBuAHQAZQBnAHIAaQB0AHkAPQAnACAAKwAgAFsAYgBvAG8AbABdACgAJABnACAALQBtAGEAdABjAGgAIAAnAFMALQAxAC0AMQA2AC0AMQAyADIAOAA4ACcAKQApADsAIAAkAG8ALgBBAGQAZAAoACcAZwByAG8AdQBwAHMAOgAgACcAIAArACAAKAAkAGcAIAAtAGoAbwBpAG4AIAAnACAAfAAgACcAKQApACAAfQAgAGMAYQB0AGMAaAAgAHsAIAB9AAoAdAByAHkAIAB7ACAAJABvAC4AQQBkAGQAKAAnAEQAZQBmAGUAbgBkAGUAcgAgAEMAbwBuAHQAcgBvAGwAbABlAGQARgBvAGwAZABlAHIAQQBjAGMAZQBzAHMAPQAnACAAKwAgACgARwBlAHQALQBNAHAAUAByAGUAZgBlAHIAZQBuAGMAZQAgAC0ARQByAHIAbwByAEEAYwB0AGkAbwBuACAAUwB0AG8AcAApAC4ARQBuAGEAYgBsAGUAQwBvAG4AdAByAG8AbABsAGUAZABGAG8AbABkAGUAcgBBAGMAYwBlAHMAcwApACAAfQAgAGMAYQB0AGMAaAAgAHsAIAB9AAoAdAByAHkAIAB7ACAAWwBTAHkAcwB0AGUAbQAuAEkATwAuAEYAaQBsAGUAXQA6ADoAQQBwAHAAZQBuAGQAQQBsAGwAVABlAHgAdAAoACQAbABvAGcALAAgACgAJABvACAALQBqAG8AaQBuACAAIgBgAHIAYABuACIAKQAgACsAIAAiAGAAcgBgAG4AIgApACAAfQAgAGMAYQB0AGMAaAAgAHsAIABlAHgAaQB0ACAAMgAgAH0ACgBlAHgAaQB0ACAAMAA="

!macro svDiagnose
  Push $0
  Push $1
  StrCpy $0 "$INSTDIR"
  StrCpy $1 "${SV_LOG_FILE}"
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_INSTDIR", t r0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_LOG", t r1)i'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_DIAG_PS}`
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_INSTDIR", p 0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_LOG", p 0)i'
  !insertmacro svLog "diagnosis exit $0"
  Pop $1
  Pop $0
!macroend

!macro customCheckAppRunning
  !insertmacro svLogInit
  StrCpy $SvServiceWasRunning "0"
  ; Exit code 0 = registered (any state), 1060 = no such service.
  nsExec::Exec `"$SYSDIR\sc.exe" query ${SYNCVAULT_SERVICE_KEY}`
  Pop $0
  !insertmacro svLog "service query exit $0 (0 registered, 1060 none)"
  ${If} $0 == 0
    ; Was it running? Asked BEFORE stopping, because `net stop` exits 2 both
    ; for "was not started" and for "could not be stopped" — reading that
    ; code alone left a service that failed to stop cleanly (and was then
    ; killed by the check below) stopped after the update (INST-4).
    ; Get-Service compares the enum, not localized text.
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if ((Get-Service -Name '${SYNCVAULT_SERVICE_KEY}').Status -eq 'Running') { exit 0 } else { exit 1 }"`
    Pop $0
    ${If} $0 == 0
      StrCpy $SvServiceWasRunning "1"
    ${EndIf}
    ; Review 2026-11-12 #160: this stop is no machine shutdown — the
    ; installed CLI leaves the planned-stop marker in the data dir (exclusive
    ; create, never through a link), so the service skips its "beim
    ; Herunterfahren" jobs. Its exit code is only logged: an older installed
    ; CLI does not know the action, and the stop goes on regardless.
    ${If} ${FileExists} "$INSTDIR\SyncVault.exe"
    ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
      !insertmacro svMachineDataDir $SvMachineDir
      !insertmacro svRestoreShellContext
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", t "$SvMachineDir")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "NODE_OPTIONS", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
      nsExec::Exec `"$INSTDIR\SyncVault.exe" "$INSTDIR\resources\app.asar\node_modules\@syncvault\service\dist\cli\cli.js" service planned-stop`
      Pop $1
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", p 0)i'
      !insertmacro svLog "planned-stop marker exit $1"
    ${EndIf}
    DetailPrint "Stopping the SyncVault service"
    ; net stop waits for STOPPED. Exit 0 also proves it was running — the
    ; fallback when PowerShell is unavailable.
    nsExec::Exec `"$SYSDIR\net.exe" stop ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
    ${If} $0 == 0
      StrCpy $SvServiceWasRunning "1"
    ${EndIf}
    !insertmacro svLog "net stop exit $0, was running $SvServiceWasRunning"
  ${EndIf}

  ; Our own version of electron-builder's check (which kills every process
  ; under $INSTDIR and asks the user): the same FIND/KILL macros, but every
  ; way out that QUITS first starts the service again — the stock check's
  ; `Quit` left a stopped service behind on Cancel.
  ${GetProcessInfo} 0 $pid $1 $2 $3 $4
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro svFindProcess $R0
  !insertmacro svLog "process search: running $R0 (0 yes), script exit $SvFindExit"
  ${If} $R0 == 0
    ${IfNot} ${isUpdated}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK svStopApp
      !insertmacro svLog "user cancelled at the app-running prompt"
      !insertmacro svRestoreAndQuit
    ${EndIf}
    svStopApp:
    DetailPrint "$(appClosing)"
    !insertmacro svKillProcess
    !insertmacro svLog "kill sent"
    Sleep 1000
    StrCpy $R1 0
    svWaitApp:
      IntOp $R1 $R1 + 1
      !insertmacro svFindProcess $R0
      !insertmacro svLog "process search $R1 after kill: running $R0 (0 yes), script exit $SvFindExit"
      ${If} $R0 == 0
        ${If} $R1 > 3
          ; Name what this very check found, or the user cannot tell what to
          ; close. Nothing runs between the check and the dialog: before
          ; 0.10.3 it followed a kill that may well have worked.
          !insertmacro svListBlockers $SvBlockers
          ${If} $SvBlockers != ""
            StrCpy $SvBlockers "$\r$\n$\r$\nNoch aktiv / Still running:$SvBlockers"
          ${Else}
            ; Always marked: electron-builder shows the same text, without a
            ; list, when the OLD uninstaller fails five times or extraction
            ; fails. A screenshot must tell which one fired.
            StrCpy $SvBlockers "$\r$\n$\r$\nKeine Prozessliste / no process list (Code $SvFindExit)"
          ${EndIf}
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)$SvBlockers" /SD IDCANCEL IDRETRY svRetryApp
          !insertmacro svLog "user cancelled at cannot-be-closed"
          !insertmacro svRestoreAndQuit
        ${EndIf}
        svRetryApp:
        !insertmacro svKillProcess
        !insertmacro svLog "kill sent"
        Sleep 2000
        Goto svWaitApp
      ${EndIf}
  ${EndIf}

  !ifndef BUILD_UNINSTALLER
    ; Every process from $INSTDIR is gone; a program OUTSIDE it may still
    ; hold a file in it open (virus scanner, backup tool, Explorer). The old
    ; uninstaller cannot move such a file and electron-builder's own loop then
    ; shows "cannot be closed" with no hint (0.10.2 in the field). Quiet
    ; retries first - a scanner lets go within seconds - then name the files.
    StrCpy $R1 0
    svLockedWait:
      IntOp $R1 $R1 + 1
      !insertmacro svFindLockedFiles $R0
      !insertmacro svLog "locked-file check $R1: held $R0 (0 yes), script exit $SvFindExit"
      ${If} $R0 == 0
        ${If} $R1 > 3
          !insertmacro svListBlockers $SvBlockers
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Einige Dateien von SyncVault sind noch in einem anderen Programm geöffnet, zum Beispiel einem Virenscanner oder Sicherungsprogramm:$SvBlockers$\r$\n$\r$\nDas Programm schließen und auf »Wiederholen« klicken. Welches Programm es ist, zeigt der Ressourcenmonitor (resmon): CPU › Zugeordnete Handles › nach SyncVault suchen.$\r$\n$\r$\nSome SyncVault files are still open in another program, for example a virus scanner or backup tool. Close it and click Retry; resmon (CPU › Associated Handles) shows which program it is." /SD IDCANCEL IDRETRY svLockedRetry
          !insertmacro svLog "user cancelled at held files"
          !insertmacro svRestoreAndQuit
        ${EndIf}
        svLockedRetry:
        Sleep 2000
        Goto svLockedWait
      ${EndIf}

    ; Only now, with every process gone: keep the winsw wrapper + its XML
    ; alive across the old uninstaller.
    ; F4: a stash that could not be written completely would be all that is
    ; left once the old uninstaller wipes $INSTDIR — abort instead, with the
    ; service started again.
    ${If} ${FileExists} "$INSTDIR\resources\daemon\*.*"
      RMDir /r "${SYNCVAULT_DAEMON_STASH}"
      CreateDirectory "${SYNCVAULT_DAEMON_STASH}"
      ClearErrors
      CopyFiles /SILENT "$INSTDIR\resources\daemon\*.*" "${SYNCVAULT_DAEMON_STASH}"
      ${If} ${Errors}
        RMDir /r "${SYNCVAULT_DAEMON_STASH}"
        !insertmacro svLog "daemon stash FAILED, update cancelled"
        MessageBox MB_OK|MB_ICONSTOP "Die Dateien des SyncVault-Dienstes konnten nicht gesichert werden; das Update wird abgebrochen.$\r$\n$\r$\nThe SyncVault service files could not be saved; the update is cancelled." /SD IDOK
        !insertmacro svRestoreAndQuit
      ${EndIf}
      !insertmacro svLog "daemon folder stashed"
    ${EndIf}

    ; 0.11.2: the old uninstaller runs here, before electron-builder's own
    ; loop can show "cannot be closed" for an uninstaller that refuses.
    !insertmacro svPreRunOldUninstaller
  !endif
  !insertmacro svLog "check done, nothing running from the install folder"
!macroend

; ---------------------------------------------------------------------------
; Old uninstaller refuses to run (0.10.5 -> 0.10.8 and 0.10.8 -> 0.11.0 on a
; Windows Server 2019 domain controller, built-in Administrator): it exited
; 1223 on all five attempts. Its un.onInit (electron-builder's
; setInstallModePerAllUsers) asks ${UAC_IsAdmin}, which said "no" in the
; elevated process; it relaunched itself through the UAC plugin (/UAC:...),
; the inner instance said "no" again and both quit before touching a file.
; The setup never asks (perMachine), so only updates died - and every future
; one would, since the uninstaller is electron-builder's template.
; The setup then does what that uninstaller does in an update (--updated,
; app data and shortcuts kept): it moves $INSTDIR aside in ONE Rename - the
; old version is either complete in place or complete beside it, never half
; deleted - installs, and deletes the old copy afterwards (svDropOldInstall),
; or puts it back when the install fails (svPutBackOldInstall).
; - Only the registered per-machine folder that holds SyncVault.exe, never a
;   link (the rollback would restore what it points at).
; - Next to $INSTDIR, under Program Files, like the daemon stash: an
;   unelevated process cannot swap what the rollback puts back (SEC-9).
; - A file another program holds open fails the Rename; the update then
;   stops loudly as before.
; ---------------------------------------------------------------------------
!ifndef BUILD_UNINSTALLER
!define SV_OLD_INSTALL "$INSTDIR.old-version"
; "1" once svSetAsideOldInstall moved the old version to ${SV_OLD_INSTALL}.
Var SvOldSetAside

; Sets $SvOldSetAside to "1" when the old version now sits in
; ${SV_OLD_INSTALL} and $INSTDIR is gone, "0" otherwise (nothing changed).
; Runs inside electron-builder's Function handleUninstallResult: borrows and
; restores $0-$2.
!macro svSetAsideOldInstall
  Push $0
  Push $1
  Push $2
  StrCpy $SvOldSetAside "0"
  ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  System::Call 'kernel32::GetFileAttributes(t "$INSTDIR")i .r1'
  IntOp $2 $1 & 0x400
  ${If} $0 != "$INSTDIR"
    !insertmacro svLog "old version not moved: registered at '$0', installing to '$INSTDIR'"
  ${ElseIfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    !insertmacro svLog "old version not moved: no ${APP_EXECUTABLE_FILENAME} in $INSTDIR"
  ${ElseIf} $1 == -1
  ${OrIf} $2 != 0
    !insertmacro svLog "old version not moved: $INSTDIR is a link or unreadable (attributes $1)"
  ${Else}
    ; The setup's current directory inside $INSTDIR would block the Rename.
    ; $WINDIR, not $PLUGINSDIR: the user's %TEMP% as the current directory of
    ; an elevated process is a DLL search location the user controls.
    SetOutPath "$WINDIR"
    ; A leftover of an earlier, interrupted run: the install in $INSTDIR is
    ; the newer one.
    RMDir /r "${SV_OLD_INSTALL}"
    ${If} ${FileExists} "${SV_OLD_INSTALL}\*.*"
      !insertmacro svLog "old version not moved: ${SV_OLD_INSTALL} exists and cannot be removed"
    ${Else}
      ; A virus scanner lets go within seconds.
      StrCpy $0 0
      ${Do}
        IntOp $0 $0 + 1
        ClearErrors
        Rename "$INSTDIR" "${SV_OLD_INSTALL}"
        ${IfNot} ${Errors}
          StrCpy $SvOldSetAside "1"
          ${Break}
        ${EndIf}
        !insertmacro svLog "moving the old version aside failed (attempt $0)"
        Sleep 2000
      ${LoopUntil} $0 >= 3
      ${If} $SvOldSetAside == "1"
        !insertmacro svLog "old version moved aside to ${SV_OLD_INSTALL}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $2
  Pop $1
  Pop $0
!macroend

; After a successful install: the old copy goes. What is still held open
; goes at the next reboot.
!macro svDropOldInstall
  ${If} $SvOldSetAside == "1"
    SetOutPath "$WINDIR"
    RMDir /r "${SV_OLD_INSTALL}"
    ${If} ${FileExists} "${SV_OLD_INSTALL}\*.*"
      RMDir /r /REBOOTOK "${SV_OLD_INSTALL}"
      !insertmacro svLog "old version in ${SV_OLD_INSTALL} is removed at the next restart"
    ${Else}
      !insertmacro svLog "old version removed"
    ${EndIf}
    SetOutPath "$INSTDIR"
    StrCpy $SvOldSetAside "0"
  ${EndIf}
!macroend

; After a failed install: the half-written new version goes, the old one
; comes back. A rollback that fails says where the old version is.
!macro svPutBackOldInstall
  ${If} $SvOldSetAside == "1"
    SetOutPath "$WINDIR"
    RMDir /r "$INSTDIR"
    ClearErrors
    Rename "${SV_OLD_INSTALL}" "$INSTDIR"
    ${If} ${Errors}
      !insertmacro svLog "putting the old version back FAILED, it is in ${SV_OLD_INSTALL}"
      MessageBox MB_OK|MB_ICONSTOP "Das Update ist fehlgeschlagen, und die bisherige Version konnte nicht zurückgelegt werden. Sie liegt vollständig in ${SV_OLD_INSTALL}; bitte das Setup erneut ausführen.$\r$\n$\r$\nThe update failed and the previous version could not be put back. It is complete in ${SV_OLD_INSTALL}; please run the setup again." /SD IDOK
    ${Else}
      !insertmacro svLog "old version put back"
      StrCpy $SvOldSetAside "0"
    ${EndIf}
  ${EndIf}
!macroend

; 0.11.1 in the field: the move aside above only ran after electron-builder's
; uninstallOldVersion had started the refusing uninstaller five times and
; shown "cannot be closed" (Retry/Cancel) - the user had to press Cancel to
; get the update. The setup now runs the old uninstaller ITSELF, at the end
; of customCheckAppRunning (service stopped, nothing running, daemon
; stashed), with electron-builder's arguments:
; - exit 0: the old uninstaller removed its registry keys; electron-builder's
;   loop finds no entry and does nothing.
; - exit != 0: diagnosis, then the move aside. electron-builder's loop then
;   cannot launch the moved uninstaller and svUninstallCheck's ${Errors}
;   branch goes on. When the move fails (a folder truly held) everything is
;   left to that loop and its box: a real blocker the user has to close.
; Up to three attempts 2 s apart (a scanner's short lock); 1223 is the UAC
; refusal of the field DC, deterministic, so it is not retried. Only the
; registered per-machine entry of $INSTDIR; a stale per-user (HKCU) entry is
; left to electron-builder (never seen in the field). Like electron-builder,
; it runs a copy, because the uninstaller deletes $INSTDIR - but next to
; $INSTDIR, under Program Files, NOT in $PLUGINSDIR (electron-builder's
; choice): that is the elevating user's %TEMP%, where an unelevated process
; could swap the exe between the copy and the elevated ExecWait (SEC-9).
; Borrows and restores $0-$5.
!define SV_PRE_UNINSTALLER "$INSTDIR.old-uninstaller.exe"
; What the old version kept, recorded before the pre-run runs its uninstaller
; (svDropRecreatedDesktopLink): "1" when it registered KeepShortcuts=true /
; when the desktop link existed. Afterwards electron-builder computes
; $keepShortcuts from a registry the uninstaller deleted (or an $appExe that
; was moved aside) and recreates a desktop link the user had removed.
Var SvKeepShortcuts
Var SvDesktopLinkBefore
!macro svPreRunOldUninstaller
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $SvKeepShortcuts "0"
  StrCpy $SvDesktopLinkBefore "0"
  ReadRegStr $0 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ReadRegStr $1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ; The uninstaller is the quoted head of UninstallString
  ; ("C:\Program Files\SyncVault\Uninstall SyncVault.exe" /allusers).
  StrCpy $2 ""
  StrCpy $5 $0 1
  ${If} $5 == '"'
    StrCpy $3 1
    ${Do}
      StrCpy $5 $0 1 $3
      ${If} $5 == '"'
        IntOp $3 $3 - 1
        StrCpy $2 $0 $3 1
        ${Break}
      ${ElseIf} $5 == ""
        ${Break}
      ${EndIf}
      IntOp $3 $3 + 1
    ${Loop}
  ${EndIf}
  ${If} $0 == ""
    !insertmacro svLog "pre-run skipped: no per-machine uninstall entry"
  ${ElseIf} $1 != "$INSTDIR"
    !insertmacro svLog "pre-run skipped: registered at '$1', installing to '$INSTDIR'"
  ${ElseIf} $2 == ""
    !insertmacro svLog "pre-run skipped: no quoted uninstaller in '$0'"
  ${ElseIfNot} ${FileExists} "$2"
    !insertmacro svLog "pre-run skipped: $2 does not exist"
  ${Else}
    ; Set by electron-builder for versions that understand --keep-shortcuts.
    ReadRegStr $4 HKLM "${INSTALL_REGISTRY_KEY}" KeepShortcuts
    ${If} $4 == "true"
      StrCpy $4 " --keep-shortcuts"
      StrCpy $SvKeepShortcuts "1"
    ${Else}
      StrCpy $4 ""
    ${EndIf}
    ; $newDesktopLink: electron-builder's setLinkVars, run before this check.
    ${If} ${FileExists} "$newDesktopLink"
      StrCpy $SvDesktopLinkBefore "1"
    ${EndIf}
    !insertmacro svLog "pre-run: KeepShortcuts $SvKeepShortcuts, desktop link present $SvDesktopLinkBefore"
    ; A leftover of an interrupted run is our own file (admin-only folder).
    Delete "${SV_PRE_UNINSTALLER}"
    ClearErrors
    CopyFiles /SILENT "$2" "${SV_PRE_UNINSTALLER}"
    ${If} ${Errors}
      Delete "${SV_PRE_UNINSTALLER}"
      !insertmacro svLog "pre-run skipped: could not copy $2 to ${SV_PRE_UNINSTALLER}"
    ${Else}
      StrCpy $3 0
      ${Do}
        IntOp $3 $3 + 1
        ClearErrors
        ExecWait '"${SV_PRE_UNINSTALLER}" /S /KEEP_APP_DATA /allusers --updated$4 _?=$INSTDIR' $1
        ${If} ${Errors}
          StrCpy $1 "not-launched"
        ${EndIf}
        !insertmacro svLog "pre-run of the old uninstaller (attempt $3) exit $1"
        ${If} $1 == 0
        ${OrIf} $1 == "not-launched"
          ${Break}
        ${EndIf}
        ${If} $1 == 1223
          ${Break}
        ${EndIf}
        Sleep 2000
      ${LoopUntil} $3 >= 3
      ClearErrors
      Delete "${SV_PRE_UNINSTALLER}"
      ${If} ${Errors}
        !insertmacro svLog "pre-run: could not delete ${SV_PRE_UNINSTALLER}"
      ${EndIf}
      ${If} $1 == 0
        !insertmacro svLog "pre-run: old version uninstalled"
      ${ElseIf} $1 == "not-launched"
        ; Nothing ran; electron-builder's loop tries again (also in place).
        !insertmacro svLog "pre-run: the old uninstaller could not be started, left to electron-builder"
      ${Else}
        !insertmacro svLog "pre-run failed, moving the old version aside"
        !insertmacro svDiagnose
        !insertmacro svSetAsideOldInstall
        ${If} $SvOldSetAside == "1"
          !insertmacro svLog "installing over the old version without its uninstaller"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; After addDesktopLink (installSection runs it before customInstall): a
; desktop link the old version kept away (KeepShortcuts, the user deleted it)
; and electron-builder recreated because the pre-run removed what it reads is
; deleted again. Start-menu links come back at the same path: accepted.
!macro svDropRecreatedDesktopLink
  ${If} $SvKeepShortcuts == "1"
  ${AndIf} $SvDesktopLinkBefore == "0"
  ${AndIf} ${FileExists} "$newDesktopLink"
    Delete "$newDesktopLink"
    !insertmacro svLog "desktop link removed again: the user had deleted it"
  ${EndIf}
!macroend
!endif

; F3: electron-builder's handleUninstallResult QUITS when the old uninstaller
; returns non-zero — .onInstFailed is never reached, so the service stayed
; stopped and its daemon folder possibly half-deleted. Defining these macros
; replaces that check (installUtil.nsh `!ifmacrodef customUnInstallCheck`,
; the old uninstaller's exit code in $R0); electron-builder's own behaviour is
; kept, plus the restore.
; ${WHICH}: HKLM or HKCU - electron-builder runs the old uninstaller of each
; registration it finds, and a stale per-user entry fails the same way.
!macro svUninstallCheck WHICH
  ${If} ${Errors}
    ; svPreRunOldUninstaller moved the old version (and its uninstaller)
    ; aside: electron-builder's loop had nothing to launch.
    ${If} $SvOldSetAside == "1"
      !insertmacro svLog "old uninstaller (${WHICH}) not launched - expected, moved aside by the pre-run"
    ${Else}
      !insertmacro svLog "old uninstaller (${WHICH}) could not be launched"
      DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    ${EndIf}
  ${ElseIf} $R0 != 0
    !insertmacro svLog "old uninstaller (${WHICH}) FAILED with exit $R0 (1 cancelled, 2 aborted) after electron-builder's retries"
    !insertmacro svDiagnose
    ; A per-user entry points at another folder: only the HKLM call may move
    ; $INSTDIR.
    !if "${WHICH}" == "HKLM"
      !insertmacro svSetAsideOldInstall
    !endif
    ${If} $SvOldSetAside == "1"
      !insertmacro svLog "installing over the old version without its uninstaller"
      DetailPrint `The old uninstaller failed (code $R0); the previous version was moved aside instead.`
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0$\r$\n$\r$\nProtokoll / log: ${SV_LOG_FILE}" /SD IDOK
      DetailPrint `Uninstall was not successful. Uninstaller error code: $R0.`
      !insertmacro svRestoreDaemonAndService
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${Else}
    !insertmacro svLog "old uninstaller (${WHICH}) exit 0"
  ${EndIf}
!macroend

!macro customUnInstallCheck
  !insertmacro svUninstallCheck HKLM
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro svUninstallCheck HKCU
!macroend

!ifdef BUILD_UNINSTALLER
Function un.onUninstFailed
  ; In an update this is the OLD uninstaller run by the new setup with /S.
  ; Where it stopped is in the log already (after "check done" = while
  ; moving the files aside). The setup retries it up to eight times and then
  ; diagnoses once itself; a diagnosis per attempt only cost ~3 s each (VM).
  !insertmacro svLog "uninstaller FAILED (aborted)"
  ${If} $SvUpdated != "yes"
    !insertmacro svDiagnose
  ${EndIf}
FunctionEnd

Function un.onUninstSuccess
  ${If} $SvUpdated == "no"
    ; A real uninstall leaves nothing behind in Program Files.
    RMDir /r "${SV_LOG_DIR}"
  ${Else}
    !insertmacro svLog "uninstaller done"
  ${EndIf}
FunctionEnd
!endif

!ifndef BUILD_UNINSTALLER
; A failure after the service was stopped (the old uninstaller could not
; remove a busy file, a write error) must not leave it stopped either.
Function .onInstFailed
  ; The old version first: the daemon goes back into the folder it restores.
  !insertmacro svPutBackOldInstall
  !insertmacro svRestoreDaemonAndService
  !insertmacro svLog "setup FAILED"
FunctionEnd
!endif

; ---------------------------------------------------------------------------
; "Als Windows-Dienst einrichten" (field feedback 2026-12 #3, WP8)
; ---------------------------------------------------------------------------
; After a plain install only the desktop app ran: jobs ran only while someone
; was signed in with the app open. A FRESH install now offers the service:
; - A page after the folder choice, checked by default on Windows Server
;   (ProductOptions\ProductType ServerNT / LanmanNT; WinNT = client).
; - Silent: only `/SERVICE=1` sets it up — a scripted install says what it
;   wants; no default from the OS. `/SERVICE=0|1` also presets the page.
; - NEVER over an existing installation (auto-update, a setup run over an
;   installed copy, InstallLocation registered) and never when a service is
;   registered (the page then carries only the PATH option, WP9): an update
;   does not change the service state (owner decision 2026-10-03). Decided in
;   .onInit (customInit), before any file is written.
; - `service install --migrate-desktop-jobs-if-present` runs last in
;   customInstall, with no console (stdin nul, so the CLI never prompts) and
;   its output in ${SV_LOG_DIR}\service-install.log. It pairs the account
;   that runs this elevated setup (whoami). Judged by the exit code only: a
;   failure says so and how to do it by hand; SyncVault itself stays installed.
; - The page Functions sit in a macro electron-builder inserts after its
;   plugin folder (assistedInstaller.nsh, like its own skipPageIfUpdated);
;   they still use no plugin call — the decision is made in .onInit.
; ---------------------------------------------------------------------------
!ifndef BUILD_UNINSTALLER
; "1" = set the service up. From /SERVICE= (.onInit) or the page.
Var SvServiceChoice
; "no" only when nothing of SyncVault was here before this setup.
Var SvExistingInstall
Var SvServiceCheckbox
; WP9: "1" = add $INSTDIR to the machine PATH. From /PATH= or the page; off by default.
Var SvPathChoice
Var SvPathCheckbox
; Review B7: ProgramData of the elevated user, put back after `service install`.
Var SvSavedProgramData
!endif

; Review D6: ${OUT} = "1" when $INSTDIR lies below Program Files (64- or
; 32-bit). Only administrators can write there; a machine PATH entry for a
; folder a standard user can write would let them plant a syncvault.cmd that
; every administrator's console then runs. A path with `..` (could climb
; out) or `/` (a second spelling) is untrusted - GetFullPathName cannot help:
; it fails for a folder that does not exist yet, and the page runs before the
; files are written. 8.3 names are untrusted too (safe side). LogicLib `==`
; is StrCmp, case-insensitive. Built-ins only: it also runs in a page Function.
!macro svInstDirTrusted OUT
  Push $R1
  Push $R2
  Push $R3
  StrCpy ${OUT} "0"
  StrCpy $R1 "ok"
  StrCpy $R3 0
  ${Do}
    StrCpy $R2 $INSTDIR 2 $R3
    ${If} $R2 == ""
      ${ExitDo}
    ${EndIf}
    ${If} $R2 == ".."
      StrCpy $R1 "bad"
    ${EndIf}
    StrCpy $R2 $INSTDIR 1 $R3
    ${If} $R2 == "/"
      StrCpy $R1 "bad"
    ${EndIf}
    IntOp $R3 $R3 + 1
  ${Loop}
  ${If} $R1 == "ok"
    StrCpy $R1 "$PROGRAMFILES64\"
    StrLen $R3 $R1
    StrCpy $R2 $INSTDIR $R3
    ${If} $R2 == $R1
      StrCpy ${OUT} "1"
    ${EndIf}
    StrCpy $R1 "$PROGRAMFILES\"
    StrLen $R3 $R1
    StrCpy $R2 $INSTDIR $R3
    ${If} $R2 == $R1
      StrCpy ${OUT} "1"
    ${EndIf}
  ${EndIf}
  Pop $R3
  Pop $R2
  Pop $R1
!macroend

!macro svDetectExistingInstall
  Push $R0
  StrCpy $SvExistingInstall "no"
  ${If} ${isUpdated}
    StrCpy $SvExistingInstall "yes"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    StrCpy $SvExistingInstall "yes"
  ${EndIf}
  ClearErrors
  ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R0 != ""
    StrCpy $SvExistingInstall "yes"
  ${EndIf}
  Pop $R0
!macroend

!macro svServiceChoiceFromCmdLine
  Push $R0
  Push $R1
  StrCpy $SvServiceChoice ""
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/SERVICE=" $R1
  ${IfNot} ${Errors}
    ${If} $R1 == "1"
      StrCpy $SvServiceChoice "1"
    ${Else}
      StrCpy $SvServiceChoice "0"
    ${EndIf}
  ${EndIf}
  Pop $R1
  Pop $R0
!macroend

!macro svServerDefault
  Push $R0
  StrCpy $SvServiceChoice "0"
  SetRegView 64
  ClearErrors
  ReadRegStr $R0 HKLM "SYSTEM\CurrentControlSet\Control\ProductOptions" "ProductType"
  ${If} $R0 != ""
  ${AndIf} $R0 != "WinNT"
    StrCpy $SvServiceChoice "1"
  ${EndIf}
  Pop $R0
!macroend

!macro svPathChoiceFromCmdLine
  Push $R0
  Push $R1
  StrCpy $SvPathChoice "0"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/PATH=" $R1
  ${IfNot} ${Errors}
    ${If} $R1 == "1"
      StrCpy $SvPathChoice "1"
    ${EndIf}
  ${EndIf}
  Pop $R1
  Pop $R0
!macroend

!macro customInit
  !insertmacro svDetectExistingInstall
  !insertmacro svServiceChoiceFromCmdLine
  !insertmacro svPathChoiceFromCmdLine
!macroend

!macro customPageAfterChangeDir
  Page custom svServicePageCreate svServicePageLeave

  Function svServicePageCreate
    ${If} $SvExistingInstall != "no"
      Abort
    ${EndIf}
    ; WP9: a registered service hides the service box only — the page still
    ; carries the PATH option.
    StrCpy $5 "1"
    nsExec::Exec `"$SYSDIR\sc.exe" query ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
    ${If} $0 == 0
      StrCpy $5 "0"
    ${EndIf}
    ${If} $SvServiceChoice == ""
      !insertmacro svServerDefault
    ${EndIf}
    ; Review D6: no PATH option for a folder outside Program Files - and no
    ; page at all when the service box is hidden too.
    !insertmacro svInstDirTrusted $7
    ${If} $7 != "1"
      StrCpy $SvPathChoice "0"
      ${If} $5 == "0"
        Abort
      ${EndIf}
    ${EndIf}
    ${If} $LANGUAGE == 1031
      StrCpy $1 "Betriebsart"
      StrCpy $2 "Als Windows-Dienst einrichten (empfohlen für Server)"
      StrCpy $3 "Als Dienst laufen geplante Sicherungen auch ohne angemeldeten Benutzer und ohne geöffnete App. Ohne Dienst laufen sie nur, solange SyncVault geöffnet ist.$\r$\n$\r$\nDie Jobs einer früheren SyncVault-Installation dieses Benutzers werden übernommen, und Ihr Konto wird mit dem Dienst verbunden. Später geht es auch mit $\"syncvault service install$\" (als Administrator)."
      StrCpy $4 "SyncVault-Befehl zur PATH-Variable hinzufügen"
      StrCpy $6 "Dann genügt in jeder neuen Eingabeaufforderung $\"syncvault ...$\" statt des vollen Pfads zu syncvault.cmd. Gilt für alle Benutzer; die Deinstallation entfernt den Eintrag."
    ${Else}
      StrCpy $1 "Mode of operation"
      StrCpy $2 "Install as Windows service (recommended for servers)"
      StrCpy $3 "As a service, scheduled backups also run with nobody signed in and the app closed. Without it they only run while SyncVault is open.$\r$\n$\r$\nJobs of an earlier SyncVault installation of this user are taken over, and your account is connected to the service. You can also do this later with $\"syncvault service install$\" (as administrator)."
      StrCpy $4 "Add the SyncVault command to the PATH variable"
      StrCpy $6 "Then $\"syncvault ...$\" works in every new command prompt instead of the full path to syncvault.cmd. For all users; uninstalling removes the entry."
    ${EndIf}
    !ifmacrodef MUI_HEADER_TEXT
      !insertmacro MUI_HEADER_TEXT "$1" "SyncVault"
    !endif
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}
    StrCpy $SvServiceCheckbox ""
    ${If} $5 == "1"
      ${NSD_CreateCheckbox} 0 0 100% 12u "$2"
      Pop $SvServiceCheckbox
      ${If} $SvServiceChoice == "1"
        ${NSD_Check} $SvServiceCheckbox
      ${EndIf}
      ${NSD_CreateLabel} 12u 14u -12u 62u "$3"
      Pop $0
    ${EndIf}
    StrCpy $SvPathCheckbox ""
    ${If} $7 == "1"
      ${NSD_CreateCheckbox} 0 80u 100% 12u "$4"
      Pop $SvPathCheckbox
      ${If} $SvPathChoice == "1"
        ${NSD_Check} $SvPathCheckbox
      ${EndIf}
      ${NSD_CreateLabel} 12u 94u -12u 36u "$6"
      Pop $0
    ${EndIf}
    nsDialogs::Show
  FunctionEnd

  Function svServicePageLeave
    ${If} $SvServiceCheckbox != ""
      ${NSD_GetState} $SvServiceCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $SvServiceChoice "1"
      ${Else}
        StrCpy $SvServiceChoice "0"
      ${EndIf}
    ${EndIf}
    ${If} $SvPathCheckbox != ""
      ${NSD_GetState} $SvPathCheckbox $0
      ${If} $0 == ${BST_CHECKED}
        StrCpy $SvPathChoice "1"
      ${Else}
        StrCpy $SvPathChoice "0"
      ${EndIf}
    ${EndIf}
  FunctionEnd
!macroend

; ---------------------------------------------------------------------------
; Optional PATH entry (field feedback 2026-12, WP9)
; ---------------------------------------------------------------------------
; SyncVault.exe is a GUI binary: run from a console its output is lost, so the
; command is syncvault.cmd. A fresh install can put $INSTDIR\bin on the
; MACHINE PATH — a folder holding only bin\syncvault.cmd (it forwards to the
; root shim): with $INSTDIR itself on PATH, PATHEXT found SyncVault.exe before
; syncvault.cmd and a bare `syncvault` opened the GUI (0.12.0 VM smoke).
; Checkbox on the service page, OFF by default — the user's choice, not the
; installer's; `/PATH=1` when silent. A real uninstall takes the entry off
; again, an update leaves it alone.
; PATH is never read into an NSIS string: those are capped at NSIS_MAX_STRLEN,
; and a ReadRegStr / WriteRegExpandStr round trip truncates a long PATH for
; good. SV_PATH_PS does it in PowerShell: the folder and the mode come in as
; environment variables, the value is read unexpanded and written back with
; its own kind (REG_EXPAND_SZ), the folder is added once and removed only
; where an entry names it (case-insensitive, trailing \ ignored); nothing is
; written when nothing changes. 32-bit PowerShell (nsExec): Registry64.
; Exit 0 done / nothing to do, 3 bad input, 4 key missing, else an error.
;
; SV_PATH_PS source:
;  $ErrorActionPreference = 'Stop'
;  $ProgressPreference = 'SilentlyContinue'
;  $dir = $env:SV_PATH_DIR
;  $mode = $env:SV_PATH_MODE
;  if ([string]::IsNullOrEmpty($dir) -or ($mode -ne 'add' -and $mode -ne 'remove')) { exit 3 }
;  $dir = $dir.TrimEnd('\')
;  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
;  $k = $base.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment', $true)
;  if ($null -eq $k) { exit 4 }
;  try {
;    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
;    $old = ''
;    if ($k.GetValueNames() -contains 'Path') {
;      $kind = $k.GetValueKind('Path')
;      $old = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
;    }
;    $parts = @($old -split ';')
;    $rest = @($parts | Where-Object { $_.Trim().TrimEnd('\') -ine $dir })
;    if ($mode -eq 'add') {
;      if ($rest.Count -ne $parts.Count) { exit 0 }
;      if ($old -eq '') { $new = $dir } elseif ($old.EndsWith(';')) { $new = $old + $dir } else { $new = $old + ';' + $dir }
;    } else {
;      if ($rest.Count -eq $parts.Count) { exit 0 }
;      $new = $rest -join ';'
;    }
;    $k.SetValue('Path', $new, $kind)
;  } finally { $k.Close() }
;  exit 0
!define SV_PATH_PS "JABFAHIAcgBvAHIAQQBjAHQAaQBvAG4AUAByAGUAZgBlAHIAZQBuAGMAZQAgAD0AIAAnAFMAdABvAHAAJwAKACQAUAByAG8AZwByAGUAcwBzAFAAcgBlAGYAZQByAGUAbgBjAGUAIAA9ACAAJwBTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlACcACgAkAGQAaQByACAAPQAgACQAZQBuAHYAOgBTAFYAXwBQAEEAVABIAF8ARABJAFIACgAkAG0AbwBkAGUAIAA9ACAAJABlAG4AdgA6AFMAVgBfAFAAQQBUAEgAXwBNAE8ARABFAAoAaQBmACAAKABbAHMAdAByAGkAbgBnAF0AOgA6AEkAcwBOAHUAbABsAE8AcgBFAG0AcAB0AHkAKAAkAGQAaQByACkAIAAtAG8AcgAgACgAJABtAG8AZABlACAALQBuAGUAIAAnAGEAZABkACcAIAAtAGEAbgBkACAAJABtAG8AZABlACAALQBuAGUAIAAnAHIAZQBtAG8AdgBlACcAKQApACAAewAgAGUAeABpAHQAIAAzACAAfQAKACQAZABpAHIAIAA9ACAAJABkAGkAcgAuAFQAcgBpAG0ARQBuAGQAKAAnAFwAJwApAAoAJABiAGEAcwBlACAAPQAgAFsATQBpAGMAcgBvAHMAbwBmAHQALgBXAGkAbgAzADIALgBSAGUAZwBpAHMAdAByAHkASwBlAHkAXQA6ADoATwBwAGUAbgBCAGEAcwBlAEsAZQB5ACgAWwBNAGkAYwByAG8AcwBvAGYAdAAuAFcAaQBuADMAMgAuAFIAZQBnAGkAcwB0AHIAeQBIAGkAdgBlAF0AOgA6AEwAbwBjAGEAbABNAGEAYwBoAGkAbgBlACwAIABbAE0AaQBjAHIAbwBzAG8AZgB0AC4AVwBpAG4AMwAyAC4AUgBlAGcAaQBzAHQAcgB5AFYAaQBlAHcAXQA6ADoAUgBlAGcAaQBzAHQAcgB5ADYANAApAAoAJABrACAAPQAgACQAYgBhAHMAZQAuAE8AcABlAG4AUwB1AGIASwBlAHkAKAAnAFMAWQBTAFQARQBNAFwAQwB1AHIAcgBlAG4AdABDAG8AbgB0AHIAbwBsAFMAZQB0AFwAQwBvAG4AdAByAG8AbABcAFMAZQBzAHMAaQBvAG4AIABNAGEAbgBhAGcAZQByAFwARQBuAHYAaQByAG8AbgBtAGUAbgB0ACcALAAgACQAdAByAHUAZQApAAoAaQBmACAAKAAkAG4AdQBsAGwAIAAtAGUAcQAgACQAawApACAAewAgAGUAeABpAHQAIAA0ACAAfQAKAHQAcgB5ACAAewAKACAAIAAkAGsAaQBuAGQAIAA9ACAAWwBNAGkAYwByAG8AcwBvAGYAdAAuAFcAaQBuADMAMgAuAFIAZQBnAGkAcwB0AHIAeQBWAGEAbAB1AGUASwBpAG4AZABdADoAOgBFAHgAcABhAG4AZABTAHQAcgBpAG4AZwAKACAAIAAkAG8AbABkACAAPQAgACcAJwAKACAAIABpAGYAIAAoACQAawAuAEcAZQB0AFYAYQBsAHUAZQBOAGEAbQBlAHMAKAApACAALQBjAG8AbgB0AGEAaQBuAHMAIAAnAFAAYQB0AGgAJwApACAAewAKACAAIAAgACAAJABrAGkAbgBkACAAPQAgACQAawAuAEcAZQB0AFYAYQBsAHUAZQBLAGkAbgBkACgAJwBQAGEAdABoACcAKQAKACAAIAAgACAAJABvAGwAZAAgAD0AIABbAHMAdAByAGkAbgBnAF0AJABrAC4ARwBlAHQAVgBhAGwAdQBlACgAJwBQAGEAdABoACcALAAgACcAJwAsACAAWwBNAGkAYwByAG8AcwBvAGYAdAAuAFcAaQBuADMAMgAuAFIAZQBnAGkAcwB0AHIAeQBWAGEAbAB1AGUATwBwAHQAaQBvAG4AcwBdADoAOgBEAG8ATgBvAHQARQB4AHAAYQBuAGQARQBuAHYAaQByAG8AbgBtAGUAbgB0AE4AYQBtAGUAcwApAAoAIAAgAH0ACgAgACAAJABwAGEAcgB0AHMAIAA9ACAAQAAoACQAbwBsAGQAIAAtAHMAcABsAGkAdAAgACcAOwAnACkACgAgACAAJAByAGUAcwB0ACAAPQAgAEAAKAAkAHAAYQByAHQAcwAgAHwAIABXAGgAZQByAGUALQBPAGIAagBlAGMAdAAgAHsAIAAkAF8ALgBUAHIAaQBtACgAKQAuAFQAcgBpAG0ARQBuAGQAKAAnAFwAJwApACAALQBpAG4AZQAgACQAZABpAHIAIAB9ACkACgAgACAAaQBmACAAKAAkAG0AbwBkAGUAIAAtAGUAcQAgACcAYQBkAGQAJwApACAAewAKACAAIAAgACAAaQBmACAAKAAkAHIAZQBzAHQALgBDAG8AdQBuAHQAIAAtAG4AZQAgACQAcABhAHIAdABzAC4AQwBvAHUAbgB0ACkAIAB7ACAAZQB4AGkAdAAgADAAIAB9AAoAIAAgACAAIABpAGYAIAAoACQAbwBsAGQAIAAtAGUAcQAgACcAJwApACAAewAgACQAbgBlAHcAIAA9ACAAJABkAGkAcgAgAH0AIABlAGwAcwBlAGkAZgAgACgAJABvAGwAZAAuAEUAbgBkAHMAVwBpAHQAaAAoACcAOwAnACkAKQAgAHsAIAAkAG4AZQB3ACAAPQAgACQAbwBsAGQAIAArACAAJABkAGkAcgAgAH0AIABlAGwAcwBlACAAewAgACQAbgBlAHcAIAA9ACAAJABvAGwAZAAgACsAIAAnADsAJwAgACsAIAAkAGQAaQByACAAfQAKACAAIAB9ACAAZQBsAHMAZQAgAHsACgAgACAAIAAgAGkAZgAgACgAJAByAGUAcwB0AC4AQwBvAHUAbgB0ACAALQBlAHEAIAAkAHAAYQByAHQAcwAuAEMAbwB1AG4AdAApACAAewAgAGUAeABpAHQAIAAwACAAfQAKACAAIAAgACAAJABuAGUAdwAgAD0AIAAkAHIAZQBzAHQAIAAtAGoAbwBpAG4AIAAnADsAJwAKACAAIAB9AAoAIAAgACQAawAuAFMAZQB0AFYAYQBsAHUAZQAoACcAUABhAHQAaAAnACwAIAAkAG4AZQB3ACwAIAAkAGsAaQBuAGQAKQAKAH0AIABmAGkAbgBhAGwAbAB5ACAAewAgACQAawAuAEMAbABvAHMAZQAoACkAIAB9AAoAZQB4AGkAdAAgADAA"

!macro svEditMachinePath MODE
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_PATH_DIR", t "$INSTDIR\bin")i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_PATH_MODE", t "${MODE}")i'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_PATH_PS}`
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_PATH_DIR", p 0)i'
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_PATH_MODE", p 0)i'
  !insertmacro svLog "path ${MODE}: exit $0"
  ${If} $0 == 0
    ; Running Explorer and new consoles pick the change up without a sign-out.
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
  ${Else}
    DetailPrint "Could not change PATH (${MODE} $INSTDIR\bin, code $0)"
  ${EndIf}
!macroend

!macro svAddToPathIfChosen
  ${If} $SvExistingInstall != "no"
    !insertmacro svLog "path option: not offered (existing installation: $SvExistingInstall)"
  ${ElseIf} $SvPathChoice != "1"
    !insertmacro svLog "path option: not chosen"
  ${Else}
    ; Review D6: /PATH=1 with a custom folder is ignored, and the log says so.
    !insertmacro svInstDirTrusted $R9
  ${EndIf}
  ${If} $SvExistingInstall == "no"
  ${AndIf} $SvPathChoice == "1"
  ${AndIf} $R9 != "1"
    !insertmacro svLog "path option: refused - $INSTDIR is not below Program Files (a user-writable folder on PATH)"
  ${ElseIf} $SvExistingInstall == "no"
  ${AndIf} $SvPathChoice == "1"
    DetailPrint "Adding $INSTDIR\bin to PATH"
    !insertmacro svEditMachinePath "add"
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "SyncVault wurde installiert, der Ordner ließ sich aber nicht zur PATH-Variable hinzufügen (Code $0). Der Befehl funktioniert trotzdem mit vollem Pfad: $\"$INSTDIR\syncvault.cmd$\"$\r$\n$\r$\nSyncVault was installed, but its folder could not be added to PATH (code $0). The command still works with its full path: $\"$INSTDIR\syncvault.cmd$\"" /SD IDOK
    ${EndIf}
  ${EndIf}
!macroend

; Review B3: one message per outcome of `service install`. Only the
; incomplete box says the service runs - it is shown for exit 10 (the CLI
; confirmed RUNNING) or when Windows says Running right now.
!macro svServiceIncompleteBox
  MessageBox MB_OK|MB_ICONEXCLAMATION "SyncVault wurde installiert und läuft als Windows-Dienst, aber nicht alles ließ sich einrichten (Code $0) - zum Beispiel Jobs der bisherigen App oder Ordner, die der Dienst noch nicht verwenden darf. Details (Zusammenfassung am Ende): ${SV_LOG_DIR}\service-install.log. Erneut versuchen als Administrator: $\"$INSTDIR\syncvault.cmd$\" service install --migrate-desktop-jobs$\r$\n$\r$\nSyncVault was installed and runs as a Windows service, but not everything could be set up (code $0) - for example jobs of the previous app or folders the service may not use yet. Details (summary at the end): ${SV_LOG_DIR}\service-install.log. To retry, as administrator: $\"$INSTDIR\syncvault.cmd$\" service install --migrate-desktop-jobs" /SD IDOK
!macroend

!macro svServiceNotRunningBox
  MessageBox MB_OK|MB_ICONEXCLAMATION "SyncVault wurde installiert und als Windows-Dienst eingerichtet, der Dienst läuft aber nicht (Code $0). Geplante Sicherungen laufen erst, wenn er läuft - bis dahin nur, solange SyncVault geöffnet ist. Details: ${SV_LOG_DIR}\service-install.log und %ProgramData%\SyncVault\logs\winsw. Danach als Administrator: $\"$INSTDIR\syncvault.cmd$\" service start$\r$\n$\r$\nSyncVault was installed and registered as a Windows service, but the service is not running (code $0). Scheduled backups only run once it does - until then only while SyncVault is open. Details: ${SV_LOG_DIR}\service-install.log and %ProgramData%\SyncVault\logs\winsw. Then, as administrator: $\"$INSTDIR\syncvault.cmd$\" service start" /SD IDOK
!macroend

!macro svServiceFailedBox
  MessageBox MB_OK|MB_ICONEXCLAMATION "SyncVault wurde installiert, der Windows-Dienst konnte aber nicht eingerichtet werden (Code $0). Sicherungen laufen vorerst nur, solange SyncVault geöffnet ist. Details: ${SV_LOG_DIR}\service-install.log. Später als Administrator: $\"$INSTDIR\syncvault.cmd$\" service install --migrate-desktop-jobs$\r$\n$\r$\nSyncVault was installed, but the Windows service could not be set up (code $0). For now backups only run while SyncVault is open. Details: ${SV_LOG_DIR}\service-install.log. Later, as administrator: $\"$INSTDIR\syncvault.cmd$\" service install --migrate-desktop-jobs" /SD IDOK
!macroend

; Review B3: ${OUT} = 0 the service is RUNNING, 1 registered but not running,
; 2 not registered (or not readable). Judged by the exit code only (nsExec
; output carries CLIXML on stderr); no `$` in the script, so nothing to escape.
!macro svServiceStateNow OUT
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "try { if ((Get-Service -Name '${SYNCVAULT_SERVICE_KEY}' -ErrorAction Stop).Status -eq 'Running') { exit 0 } else { exit 1 } } catch { exit 2 }"`
  Pop ${OUT}
!macroend

!macro svInstallServiceIfChosen
  ${If} $SvExistingInstall != "no"
    !insertmacro svLog "service option: not offered (existing installation: $SvExistingInstall)"
  ${ElseIf} $SvServiceChoice != "1"
    !insertmacro svLog "service option: not chosen"
  ${Else}
    nsExec::Exec `"$SYSDIR\sc.exe" query ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
    ${If} $0 == 0
      !insertmacro svLog "service option: a service is registered already - left alone"
    ${Else}
      DetailPrint "Setting up the SyncVault Windows service"
      !insertmacro svMachineDataDir $SvMachineDir
      !insertmacro svRestoreShellContext
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", t "$SvMachineDir")i'
      ; Review B7: the CLI computes paths from ProgramData too; the elevated
      ; setup inherited the user's value (HKCU\Environment can redirect it).
      ReadEnvStr $SvSavedProgramData "ProgramData"
      System::Call 'kernel32::SetEnvironmentVariable(t "ProgramData", t "$SvMachineDir")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "NODE_OPTIONS", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "NODE_PATH", p 0)i'
      ; Review round 2 (R4): nor the CLI's own variables from the user's
      ; environment (another data dir, a token, a client id, a skipped check).
      System::Call 'kernel32::SetEnvironmentVariable(t "SYNCVAULT_DATA_DIR", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SYNCVAULT_TOKEN", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SYNCVAULT_CLIENT_ID", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SYNCVAULT_TRUST_DATA_DIR", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
      nsExec::Exec `"$SYSDIR\cmd.exe" /d /s /c ""$INSTDIR\SyncVault.exe" "$INSTDIR\resources\app.asar\node_modules\@syncvault\service\dist\cli\cli.js" service install --migrate-desktop-jobs-if-present <nul >"${SV_LOG_DIR}\service-install.log" 2>&1"`
      Pop $0
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "ProgramData", t "$SvSavedProgramData")i'
      !insertmacro svLog "service option: service install exit $0"
      ${If} $0 != 0
        ; Review B3: 10 = running, not everything set up; 11 = registered,
        ; not running. Any other code: ask Windows whether it RUNS now -
        ; registered (sc query) alone never reads as "runs as a service".
        ${If} $0 == 10
          !insertmacro svServiceIncompleteBox
        ${ElseIf} $0 == 11
          !insertmacro svServiceNotRunningBox
        ${Else}
          !insertmacro svServiceStateNow $1
          !insertmacro svLog "service option: service state after exit $0: $1 (0 running, 1 stopped, 2 missing)"
          ${If} $1 == 0
            !insertmacro svServiceIncompleteBox
          ${ElseIf} $1 == 1
            !insertmacro svServiceNotRunningBox
          ${Else}
            !insertmacro svServiceFailedBox
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  ; Owner decision 2026-10-03: an UPDATE does not switch an existing service
  ; to the virtual account — jobs on user folders, network shares and stored
  ; AI keys would stop working until every user granted access. The app
  ; offers the switch ("Dienst härten") once nothing would break; a NEW
  ; `syncvault service install` uses the virtual account from the start.
  !insertmacro svRestoreDaemonAndService
  !insertmacro svRelocateDesktopServiceBackups
  !insertmacro svDropOldInstall
  !insertmacro svDropRecreatedDesktopLink
  ; Field feedback 2026-12: failed runs go to the Application event log
  ; (service/src/services/event-log.ts), app and service mode alike. Only an
  ; elevated setup can register the source; HKLM\SYSTEM is not redirected
  ; for this 32-bit installer.
  WriteRegExpandStr HKLM "SYSTEM\CurrentControlSet\Services\EventLog\Application\SyncVault" "EventMessageFile" "%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\EventLogMessages.dll"
  WriteRegDWORD HKLM "SYSTEM\CurrentControlSet\Services\EventLog\Application\SyncVault" "TypesSupported" 7
  ; WP9: the optional PATH entry, before the service setup (which may take long).
  !insertmacro svAddToPathIfChosen
  ; WP8: last — files, daemon and event-log source are in place.
  !insertmacro svInstallServiceIfChosen
!macroend

; The 0.10.0 uninstaller — which runs during this very update — copied the
; service database (master token, SMTP credentials) to
; $DESKTOP\SyncVault-Backup-*\programdata. Move every such copy into an
; administrator-only folder instead of leaving the secrets on the Desktop.
!macro svRelocateDesktopServiceBackups
  !insertmacro svMachineDataDir $R8
  FindFirst $R6 $R7 "$DESKTOP\SyncVault-Backup-*"
  ${DoWhile} $R7 != ""
    ${If} ${FileExists} "$DESKTOP\$R7\programdata\syncvault.db"
      !insertmacro svCreateLockedBackupDir "$R8" "$R9"
      ${If} $R9 != ""
        CopyFiles /SILENT "$DESKTOP\$R7\programdata\*.*" "$R9"
        RMDir /r "$DESKTOP\$R7\programdata"
        ; Only removed when nothing else (a per-user DB copy) is left in it.
        RMDir "$DESKTOP\$R7"
        DetailPrint "Moved a service database copy from the Desktop to $R9 (administrators only)"
      ${EndIf}
    ${EndIf}
    FindNext $R6 $R7
  ${Loop}
  FindClose $R6
  !insertmacro svRestoreShellContext
!macroend

; Create a fresh folder for a copy of the service database (F7): a random
; name, created WITH its protected ACL in one call ([IO.Directory]::
; CreateDirectory(path, security)) — never with ProgramData's inherited
; `Users:(CI)(AD)`, not even for a moment — and refused unless it is not a
; reparse point and SYSTEM/Administrators own it, with no other ACE. A folder a
; standard user pre-created or junctioned fails the owner check. The base
; path travels in an environment variable, never spliced into the script.
; Sets ${OUT} to the folder, or "" when that could not be done.
;
; SV_LOCKED_DIR_PS source:
;  $ErrorActionPreference = 'Stop'
;  $ProgressPreference = 'SilentlyContinue'
;  $dir = $env:SV_BACKUP_DIR
;  if ([string]::IsNullOrEmpty($dir) -or (Test-Path -LiteralPath $dir)) { exit 3 }
;  $acl = New-Object System.Security.AccessControl.DirectorySecurity
;  $acl.SetAccessRuleProtection($true, $false)
;  $acl.SetOwner([System.Security.Principal.SecurityIdentifier]'S-1-5-32-544')
;  foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule([System.Security.Principal.SecurityIdentifier]$sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }
;  [void][System.IO.Directory]::CreateDirectory($dir, $acl)
;  $item = Get-Item -LiteralPath $dir -Force
;  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { exit 4 }
;  $a = Get-Acl -LiteralPath $dir
;  $owner = $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
;  if ($owner -ne 'S-1-5-32-544' -and $owner -ne 'S-1-5-18') { exit 5 }
;  if (-not $a.AreAccessRulesProtected) { exit 6 }
;  foreach ($r in $a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { if ($r.IdentityReference.Value -ne 'S-1-5-18' -and $r.IdentityReference.Value -ne 'S-1-5-32-544') { exit 7 } }
;  exit 0
!define SV_LOCKED_DIR_PS "JABFAHIAcgBvAHIAQQBjAHQAaQBvAG4AUAByAGUAZgBlAHIAZQBuAGMAZQAgAD0AIAAnAFMAdABvAHAAJwAKACQAUAByAG8AZwByAGUAcwBzAFAAcgBlAGYAZQByAGUAbgBjAGUAIAA9ACAAJwBTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlACcACgAkAGQAaQByACAAPQAgACQAZQBuAHYAOgBTAFYAXwBCAEEAQwBLAFUAUABfAEQASQBSAAoAaQBmACAAKABbAHMAdAByAGkAbgBnAF0AOgA6AEkAcwBOAHUAbABsAE8AcgBFAG0AcAB0AHkAKAAkAGQAaQByACkAIAAtAG8AcgAgACgAVABlAHMAdAAtAFAAYQB0AGgAIAAtAEwAaQB0AGUAcgBhAGwAUABhAHQAaAAgACQAZABpAHIAKQApACAAewAgAGUAeABpAHQAIAAzACAAfQAKACQAYQBjAGwAIAA9ACAATgBlAHcALQBPAGIAagBlAGMAdAAgAFMAeQBzAHQAZQBtAC4AUwBlAGMAdQByAGkAdAB5AC4AQQBjAGMAZQBzAHMAQwBvAG4AdAByAG8AbAAuAEQAaQByAGUAYwB0AG8AcgB5AFMAZQBjAHUAcgBpAHQAeQAKACQAYQBjAGwALgBTAGUAdABBAGMAYwBlAHMAcwBSAHUAbABlAFAAcgBvAHQAZQBjAHQAaQBvAG4AKAAkAHQAcgB1AGUALAAgACQAZgBhAGwAcwBlACkACgAkAGEAYwBsAC4AUwBlAHQATwB3AG4AZQByACgAWwBTAHkAcwB0AGUAbQAuAFMAZQBjAHUAcgBpAHQAeQAuAFAAcgBpAG4AYwBpAHAAYQBsAC4AUwBlAGMAdQByAGkAdAB5AEkAZABlAG4AdABpAGYAaQBlAHIAXQAnAFMALQAxAC0ANQAtADMAMgAtADUANAA0ACcAKQAKAGYAbwByAGUAYQBjAGgAIAAoACQAcwBpAGQAIABpAG4AIAAnAFMALQAxAC0ANQAtADEAOAAnACwAIAAnAFMALQAxAC0ANQAtADMAMgAtADUANAA0ACcAKQAgAHsAIAAkAGEAYwBsAC4AQQBkAGQAQQBjAGMAZQBzAHMAUgB1AGwAZQAoACgATgBlAHcALQBPAGIAagBlAGMAdAAgAFMAeQBzAHQAZQBtAC4AUwBlAGMAdQByAGkAdAB5AC4AQQBjAGMAZQBzAHMAQwBvAG4AdAByAG8AbAAuAEYAaQBsAGUAUwB5AHMAdABlAG0AQQBjAGMAZQBzAHMAUgB1AGwAZQAoAFsAUwB5AHMAdABlAG0ALgBTAGUAYwB1AHIAaQB0AHkALgBQAHIAaQBuAGMAaQBwAGEAbAAuAFMAZQBjAHUAcgBpAHQAeQBJAGQAZQBuAHQAaQBmAGkAZQByAF0AJABzAGkAZAAsACAAJwBGAHUAbABsAEMAbwBuAHQAcgBvAGwAJwAsACAAJwBDAG8AbgB0AGEAaQBuAGUAcgBJAG4AaABlAHIAaQB0ACwATwBiAGoAZQBjAHQASQBuAGgAZQByAGkAdAAnACwAIAAnAE4AbwBuAGUAJwAsACAAJwBBAGwAbABvAHcAJwApACkAKQAgAH0ACgBbAHYAbwBpAGQAXQBbAFMAeQBzAHQAZQBtAC4ASQBPAC4ARABpAHIAZQBjAHQAbwByAHkAXQA6ADoAQwByAGUAYQB0AGUARABpAHIAZQBjAHQAbwByAHkAKAAkAGQAaQByACwAIAAkAGEAYwBsACkACgAkAGkAdABlAG0AIAA9ACAARwBlAHQALQBJAHQAZQBtACAALQBMAGkAdABlAHIAYQBsAFAAYQB0AGgAIAAkAGQAaQByACAALQBGAG8AcgBjAGUACgBpAGYAIAAoACgAJABpAHQAZQBtAC4AQQB0AHQAcgBpAGIAdQB0AGUAcwAgAC0AYgBhAG4AZAAgAFsAUwB5AHMAdABlAG0ALgBJAE8ALgBGAGkAbABlAEEAdAB0AHIAaQBiAHUAdABlAHMAXQA6ADoAUgBlAHAAYQByAHMAZQBQAG8AaQBuAHQAKQAgAC0AbgBlACAAMAApACAAewAgAGUAeABpAHQAIAA0ACAAfQAKACQAYQAgAD0AIABHAGUAdAAtAEEAYwBsACAALQBMAGkAdABlAHIAYQBsAFAAYQB0AGgAIAAkAGQAaQByAAoAJABvAHcAbgBlAHIAIAA9ACAAJABhAC4ARwBlAHQATwB3AG4AZQByACgAWwBTAHkAcwB0AGUAbQAuAFMAZQBjAHUAcgBpAHQAeQAuAFAAcgBpAG4AYwBpAHAAYQBsAC4AUwBlAGMAdQByAGkAdAB5AEkAZABlAG4AdABpAGYAaQBlAHIAXQApAC4AVgBhAGwAdQBlAAoAaQBmACAAKAAkAG8AdwBuAGUAcgAgAC0AbgBlACAAJwBTAC0AMQAtADUALQAzADIALQA1ADQANAAnACAALQBhAG4AZAAgACQAbwB3AG4AZQByACAALQBuAGUAIAAnAFMALQAxAC0ANQAtADEAOAAnACkAIAB7ACAAZQB4AGkAdAAgADUAIAB9AAoAaQBmACAAKAAtAG4AbwB0ACAAJABhAC4AQQByAGUAQQBjAGMAZQBzAHMAUgB1AGwAZQBzAFAAcgBvAHQAZQBjAHQAZQBkACkAIAB7ACAAZQB4AGkAdAAgADYAIAB9AAoAZgBvAHIAZQBhAGMAaAAgACgAJAByACAAaQBuACAAJABhAC4ARwBlAHQAQQBjAGMAZQBzAHMAUgB1AGwAZQBzACgAJAB0AHIAdQBlACwAIAAkAHQAcgB1AGUALAAgAFsAUwB5AHMAdABlAG0ALgBTAGUAYwB1AHIAaQB0AHkALgBQAHIAaQBuAGMAaQBwAGEAbAAuAFMAZQBjAHUAcgBpAHQAeQBJAGQAZQBuAHQAaQBmAGkAZQByAF0AKQApACAAewAgAGkAZgAgACgAJAByAC4ASQBkAGUAbgB0AGkAdAB5AFIAZQBmAGUAcgBlAG4AYwBlAC4AVgBhAGwAdQBlACAALQBuAGUAIAAnAFMALQAxAC0ANQAtADEAOAAnACAALQBhAG4AZAAgACQAcgAuAEkAZABlAG4AdABpAHQAeQBSAGUAZgBlAHIAZQBuAGMAZQAuAFYAYQBsAHUAZQAgAC0AbgBlACAAJwBTAC0AMQAtADUALQAzADIALQA1ADQANAAnACkAIAB7ACAAZQB4AGkAdAAgADcAIAB9ACAAfQAKAGUAeABpAHQAIAAwAA=="

!macro svCreateLockedBackupDir PROGRAMDATA OUT
  ; The name is chosen HERE (date + GUID) and the script is judged by its exit
  ; code only: nsExec output also carries stderr, where Windows PowerShell
  ; writes `#< CLIXML` progress records — a path read back from it never
  ; matched, and the folder stayed empty (found in the Windows 11 VM).
  ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
  System::Call 'ole32::CoCreateGuid(g .r8)'
  StrCpy $8 $8 8 1
  StrCpy ${OUT} "${PROGRAMDATA}\SyncVault-Uninstall-Backup-$3-$2-$1_$5-$6-$8"
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_BACKUP_DIR", t "${OUT}")i.r0'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${SV_LOCKED_DIR_PS}`
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariable(t "SV_BACKUP_DIR", p 0)i'
  ${If} $0 != 0
  ${OrIfNot} ${FileExists} "${OUT}\*.*"
    DetailPrint "Could not create a protected backup folder (code $0)"
    StrCpy ${OUT} ""
  ${EndIf}
!macroend

!macro customUnInstall
  ; A real uninstall removes the daemon folder, so a still-registered service
  ; would point at a deleted wrapper and block a later `service install`
  ; ("already exists"). customCheckAppRunning has already stopped it. An
  ; update keeps the registration — the new installer restores the folder.
  ; Review 2026-11-12 #190: first take the service account's grant off every
  ; folder the service DB names — its inheritable ACE would outlive the
  ; account as an unresolvable SID. Best effort through the installed CLI
  ; (it always exits 0), Node mode for this call only, without the user's
  ; NODE_OPTIONS (#149).
  ${IfNot} ${isUpdated}
    ${If} ${FileExists} "$INSTDIR\SyncVault.exe"
    ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
      ; #161: as for `service start` — the known-folder data root.
      !insertmacro svMachineDataDir $SvMachineDir
      !insertmacro svRestoreShellContext
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", t "$SvMachineDir")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "NODE_OPTIONS", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
      nsExec::Exec `"$INSTDIR\SyncVault.exe" "$INSTDIR\resources\app.asar\node_modules\@syncvault\service\dist\cli\cli.js" service revoke-grants`
      Pop $0
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_MACHINE_DATA_DIR", p 0)i'
    ${EndIf}
  ${EndIf}
  ; Field feedback 2026-12: the event source goes with a real uninstall.
  ${IfNot} ${isUpdated}
    DeleteRegKey HKLM "SYSTEM\CurrentControlSet\Services\EventLog\Application\SyncVault"
  ${EndIf}
  ; WP9: the PATH entry a fresh install may have added — only entries naming
  ; $INSTDIR\bin, and never on an update (the new version keeps the folder).
  ${IfNot} ${isUpdated}
    !insertmacro svEditMachinePath "remove"
  ${EndIf}
  ${IfNot} ${isUpdated}
    nsExec::Exec `"$SYSDIR\sc.exe" delete ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
    ; 1060: there is no such service (never installed) - nothing to say.
    ${If} $0 != 0
    ${AndIf} $0 != 1060
      DetailPrint "Could not remove the SyncVault service (sc delete exit $0)"
      !insertmacro svLog "sc delete ${SYNCVAULT_SERVICE_KEY} FAILED with exit $0 (1072: marked for deletion)"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Der SyncVault-Dienst konnte nicht entfernt werden (Code $0). Bitte Windows neu starten, bevor SyncVault wieder installiert wird.$\r$\n$\r$\nThe SyncVault service could not be removed (code $0). Please restart Windows before installing SyncVault again." /SD IDOK
    ${EndIf}
  ${EndIf}

  ; An update keeps every data dir untouched, so the safety copy is for a
  ; REAL uninstall only. Before 0.10.1 every update — including silent
  ; auto-updates — dropped another SyncVault-Backup-* folder on the Desktop.
  ;
  ; Review 2026-11-12 #115 (owner decision 2026-11-13): NOT to the Desktop.
  ; The per-user database holds the SMTP password and the service token in
  ; plain text, and the Desktop is often a OneDrive folder that outlives the
  ; program. The installed CLI (`service uninstall-backup`, see
  ; packages/service/src/uninstall-backup.ts) writes a copy of the app's,
  ; the legacy and the service database to
  ; <ProgramData>\SyncVault-backup\<date_time>: folders created WITH a
  ; SYSTEM + Administrators ACL (by SID, inheritance removed) and verified
  ; before anything is written, every credential row removed by the config
  ; snapshot's scrub. Inputs go in as environment variables, the result comes
  ; back as the exit code: 0 copied, 4 no database, 5 partly copied.
  ${IfNot} ${isUpdated}
    ; Known folder, not the environment (#207). Leaves the shell context at
    ; `current`: $APPDATA resolves against the current user.
    !insertmacro svMachineDataDir $R8
    ${GetTime} "" "L" $R1 $R2 $R3 $R4 $R5 $R6 $R7
    StrCpy $R0 "$R8\SyncVault-backup\$R3-$R2-$R1_$R5-$R6-$R7"
    StrCpy $SvUninstallBackup "failed"
    StrCpy $0 ""
    ${If} ${FileExists} "$INSTDIR\SyncVault.exe"
    ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_BACKUP_DIR", t "$R0")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_APP_DIR", t "$APPDATA\@syncvault\app")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_LEGACY_DIR", t "$APPDATA\SyncVault")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_MACHINE_DIR", t "$R8")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_VERSION", t "${VERSION}")i'
      System::Call 'kernel32::SetEnvironmentVariable(t "NODE_OPTIONS", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", t "1")i'
      nsExec::Exec `"$INSTDIR\SyncVault.exe" "$INSTDIR\resources\app.asar\node_modules\@syncvault\service\dist\cli\cli.js" service uninstall-backup`
      Pop $0
      System::Call 'kernel32::SetEnvironmentVariable(t "ELECTRON_RUN_AS_NODE", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_BACKUP_DIR", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_APP_DIR", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_LEGACY_DIR", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_MACHINE_DIR", p 0)i'
      System::Call 'kernel32::SetEnvironmentVariable(t "SV_UNINSTALL_VERSION", p 0)i'
    ${EndIf}
    ${If} $0 == 0
      StrCpy $SvUninstallBackup "done"
      DetailPrint "Settings backed up without passwords to $R0 (administrators only)"
      !insertmacro svLog "uninstall backup written to $R0"
      MessageBox MB_OK|MB_ICONINFORMATION "Eine Sicherung Ihrer SyncVault-Einstellungen (ohne Passwörter) liegt in:$\r$\n$R0$\r$\n$\r$\nDarin je Datenordner (app, service) ein Ordner uninstall-<Version>-<Zeit>. Nur Administratoren können ihn öffnen: Kopieren Sie ihn als Administrator an einen Ort, den Sie lesen können, und spielen Sie ihn nach der neuen Installation mit $\"syncvault restore <Ordner>$\" zurück (Dienst: mit --service).$\r$\n$\r$\nA backup of your SyncVault settings (without passwords) is in:$\r$\n$R0$\r$\n$\r$\nIt holds one folder uninstall-<version>-<time> per data folder (app, service). Only administrators can open it: copy it as an administrator to a place you can read, and after installing again restore it with $\"syncvault restore <folder>$\" (service: add --service)." /SD IDOK
    ${ElseIf} $0 == 4
      StrCpy $SvUninstallBackup "none"
      !insertmacro svLog "uninstall backup: no database found"
    ${ElseIf} $0 == 5
      DetailPrint "Settings only partly backed up to $R0 (administrators only)"
      !insertmacro svLog "uninstall backup PARTLY written to $R0"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Ein Teil Ihrer SyncVault-Einstellungen wurde gesichert in:$\r$\n$R0$\r$\n$\r$\nNicht alles ließ sich sichern. Ihre Einstellungen bleiben auf diesem Computer erhalten, solange Sie sie nicht ausdrücklich löschen.$\r$\n$\r$\nPart of your SyncVault settings was backed up to:$\r$\n$R0$\r$\n$\r$\nNot everything could be backed up. Your settings stay on this computer unless you choose to delete them." /SD IDOK
    ${ElseIf} $0 == 6
      ; Review 2026-11-12 #163: the backup root was created by another user.
      ; Not taken over (privilege boundary) — named, with the remedy.
      DetailPrint "Settings NOT backed up: $R8\SyncVault-backup belongs to another user"
      !insertmacro svLog "uninstall backup refused: $R8\SyncVault-backup is owned by another user"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Ihre SyncVault-Einstellungen konnten nicht gesichert werden: Der Ordner $R8\SyncVault-backup wurde von einem anderen Benutzer angelegt. Löschen Sie ihn als Administrator (rmdir /s $\"$R8\SyncVault-backup$\"). Ihre Einstellungen bleiben auf diesem Computer erhalten, solange Sie sie nicht ausdrücklich löschen.$\r$\n$\r$\nYour SyncVault settings could not be backed up: the folder $R8\SyncVault-backup was created by another user. Delete it as an administrator (rmdir /s $\"$R8\SyncVault-backup$\"). Your settings stay on this computer unless you choose to delete them." /SD IDOK
    ${ElseIf} $0 == ""
    ${AndIfNot} ${FileExists} "$APPDATA\@syncvault\app\syncvault.db"
    ${AndIfNot} ${FileExists} "$APPDATA\SyncVault\syncvault.db"
    ${AndIfNot} ${FileExists} "$R8\SyncVault\syncvault.db"
      ; No CLI to ask, and no database where one would be.
      StrCpy $SvUninstallBackup "none"
    ${Else}
      DetailPrint "Settings NOT backed up (code $0)"
      !insertmacro svLog "uninstall backup FAILED with exit $0"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Ihre SyncVault-Einstellungen konnten nicht gesichert werden (Code $0). Sie bleiben auf diesem Computer erhalten, solange Sie sie nicht ausdrücklich löschen.$\r$\n$\r$\nYour SyncVault settings could not be backed up (code $0). They stay on this computer unless you choose to delete them." /SD IDOK
    ${EndIf}

    ; Leftovers of the service mode: an interrupted update's daemon stash,
    ; and the pairing hand-over folder (one file per paired user).
    RMDir /r "${SYNCVAULT_DAEMON_STASH}"
    RMDir /r "$R8\SyncVault-pairing"
    !insertmacro svRestoreShellContext
  ${EndIf}
!macroend

!macro customUnInstallSection
  ; Unchecked by default (/o). When checked, remove ALL config data.
  Section /o "un.Auch alle Einstellungen und Daten entfernen" SEC_PURGE
    ; Review 2026-11-12 #115: never delete settings the backup could not
    ; save without asking. Silent: keep them.
    StrCpy $1 "yes"
    ${If} $SvUninstallBackup == "failed"
      MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "Ihre SyncVault-Einstellungen wurden nicht vollständig gesichert. Trotzdem alle Einstellungen und Daten löschen?$\r$\n$\r$\nYour SyncVault settings were not fully backed up. Delete all settings and data anyway?" /SD IDNO IDYES +2
      StrCpy $1 "no"
    ${EndIf}
    ${If} $1 == "yes"
      !insertmacro svMachineDataDir $0
      RMDir /r "$APPDATA\@syncvault\app"
      ; Only when empty: other @syncvault tools may live there.
      RMDir "$APPDATA\@syncvault"
      RMDir /r "$APPDATA\SyncVault"
      RMDir /r "$0\SyncVault"
      !insertmacro svRestoreShellContext
    ${Else}
      DetailPrint "Settings and data kept: the backup was incomplete"
    ${EndIf}
  SectionEnd
!macroend
