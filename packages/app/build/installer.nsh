; ---------------------------------------------------------------------------
; SyncVault — NSIS installer customizations
; ---------------------------------------------------------------------------
; - customUnInstall: on a REAL uninstall (not an update) snapshot the per-user
;   config DB to the Desktop before removal (additive + safe; restorable via
;   "syncvault restore <folder>" or the in-app Restore, both of which accept a
;   bare syncvault.db). No folder is created when there is no DB. The
;   service-mode DB holds secrets and goes to an admin-only folder in
;   ProgramData instead.
; - customUnInstallSection: an OPT-IN component checkbox to also delete the
;   per-user + per-machine data dirs. Runs AFTER customUnInstall, so the
;   safety backup already exists.
;
; Notes:
; - `SetShellVarContext current` pins $APPDATA + $DESKTOP to the CURRENT user
;   (not the all-users/common locations) — that is where the embedded app
;   stores its data (app.getPath('userData') = %APPDATA%\SyncVault).
; - There is NO NSIS `$PROGRAMDATA` constant. The service-mode data dir is
;   resolved from the ProgramData environment variable via ReadEnvStr.
;
; Caveat: under UAC the uninstaller runs elevated, so $APPDATA resolves to the
; elevated token's profile — correct under same-user consent, wrong under
; cross-user admin elevation. The ProgramData (service-mode) path is
; machine-wide and unaffected.
;
; ${GetTime} "" "L" $R1 $R2 $R3 $R4 $R5 $R6 $R7 output order (FileFunc.nsh):
;   $R1 = Day, $R2 = Month, $R3 = Year, $R4 = DayOfWeekName,
;   $R5 = Hour, $R6 = Minute, $R7 = Second
; Folder name: SyncVault-Backup-$R3-$R2-$R1_$R5-$R6 -> YYYY-MM-DD_HH-MM
;
; Windows Service mode (customCheckAppRunning + customInstall):
; - electron-builder's stock check kills EVERY process whose path starts with
;   $INSTDIR. The winsw wrapper (resources\daemon\syncvault.exe) and the
;   SyncVault.exe child it runs as SYSTEM both qualify, and winsw / the SCM
;   restart whatever the check kills — so the check never sees an empty
;   install dir and aborts with "SyncVault kann nicht geschlossen werden".
;   We stop the service through the SCM first, then run the stock check.
; - An update runs the OLD uninstaller, which deletes $INSTDIR including the
;   daemon folder. The service registration survives and would point at a
;   deleted wrapper. We copy the folder to an admin-only sibling of $INSTDIR
;   before, put it back in customInstall, and start the service again if it
;   was running.
; - The SCM knows the service as "syncvault.exe", not "SyncVault" (see
;   scmServiceName in packages/service/src/cli/cli.ts). `sc` only accepts the
;   key; exit codes are used, never output, which is localized.
; ---------------------------------------------------------------------------

!include "FileFunc.nsh"
!include "LogicLib.nsh"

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

; Defining customCheckAppRunning makes allowOnlyOneInstallerInstance.nsh skip
; the declarations its own check needs (getProcessInfo, $pid). The process
; macros below (FIND_PROCESS / KILL_PROCESS) still use them.
!include "getProcessInfo.nsh"
Var pid

; Put the daemon folder back (if the old uninstaller removed it) and start
; the service again if this run stopped it. Used on success AND on every
; abort path — a cancelled or failed update must never leave the backup
; service stopped (service-mode review 2026-10-03).
!macro svRestoreDaemonAndService
  ${If} ${FileExists} "${SYNCVAULT_DAEMON_STASH}\*.*"
    ${IfNot} ${FileExists} "$INSTDIR\resources\daemon\*.*"
      CreateDirectory "$INSTDIR\resources\daemon"
      CopyFiles /SILENT "${SYNCVAULT_DAEMON_STASH}\*.*" "$INSTDIR\resources\daemon"
    ${EndIf}
    RMDir /r "${SYNCVAULT_DAEMON_STASH}"
  ${EndIf}
  ${If} $SvServiceWasRunning == "1"
    DetailPrint "Starting the SyncVault service"
    nsExec::Exec `"$SYSDIR\net.exe" start ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Der SyncVault-Dienst konnte nicht wieder gestartet werden (Code $0). Geplante Sicherungen laufen erst wieder, wenn er läuft: als Administrator 'syncvault service start' ausführen.$\r$\n$\r$\nThe SyncVault service could not be started again (code $0). Scheduled backups will not run until it is: run 'syncvault service start' as administrator." /SD IDOK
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

!macro customCheckAppRunning
  StrCpy $SvServiceWasRunning "0"
  ; Exit code 0 = registered (any state), 1060 = no such service.
  nsExec::Exec `"$SYSDIR\sc.exe" query ${SYNCVAULT_SERVICE_KEY}`
  Pop $0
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
    DetailPrint "Stopping the SyncVault service"
    ; net stop waits for STOPPED. Exit 0 also proves it was running — the
    ; fallback when PowerShell is unavailable.
    nsExec::Exec `"$SYSDIR\net.exe" stop ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
    ${If} $0 == 0
      StrCpy $SvServiceWasRunning "1"
    ${EndIf}
  ${EndIf}

  ; Our own version of electron-builder's check (which kills every process
  ; under $INSTDIR and asks the user): the same FIND/KILL macros, but every
  ; way out that QUITS first starts the service again — the stock check's
  ; `Quit` left a stopped service behind on Cancel.
  ${GetProcessInfo} 0 $pid $1 $2 $3 $4
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    ${IfNot} ${isUpdated}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK svStopApp
      !insertmacro svRestoreAndQuit
    ${EndIf}
    svStopApp:
    DetailPrint "$(appClosing)"
    !insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}" 0
    Sleep 1000
    StrCpy $R1 0
    svWaitApp:
      IntOp $R1 $R1 + 1
      !insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}" $R0
      ${If} $R0 == 0
        !insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}" 1
        Sleep 2000
        ${If} $R1 > 3
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY svWaitApp
          !insertmacro svRestoreAndQuit
        ${EndIf}
        Goto svWaitApp
      ${EndIf}
  ${EndIf}

  !ifndef BUILD_UNINSTALLER
    ; Only now, with every process gone: keep the winsw wrapper + its XML
    ; alive across the old uninstaller.
    ${If} ${FileExists} "$INSTDIR\resources\daemon\*.*"
      RMDir /r "${SYNCVAULT_DAEMON_STASH}"
      CreateDirectory "${SYNCVAULT_DAEMON_STASH}"
      CopyFiles /SILENT "$INSTDIR\resources\daemon\*.*" "${SYNCVAULT_DAEMON_STASH}"
    ${EndIf}
  !endif
!macroend

!ifndef BUILD_UNINSTALLER
; A failure after the service was stopped (the old uninstaller could not
; remove a busy file, a write error) must not leave it stopped either.
Function .onInstFailed
  !insertmacro svRestoreDaemonAndService
FunctionEnd
!endif

!macro customInstall
  ; Owner decision 2026-10-03: an UPDATE does not switch an existing service
  ; to the virtual account — jobs on user folders, network shares and stored
  ; AI keys would stop working until every user granted access. The app
  ; offers the switch ("Dienst härten") once nothing would break; a NEW
  ; `syncvault service install` uses the virtual account from the start.
  !insertmacro svRestoreDaemonAndService
  !insertmacro svRelocateDesktopServiceBackups
!macroend

; The 0.10.0 uninstaller — which runs during this very update — copied the
; service database (master token, SMTP credentials) to
; $DESKTOP\SyncVault-Backup-*\programdata. Move every such copy into an
; administrator-only folder instead of leaving the secrets on the Desktop.
!macro svRelocateDesktopServiceBackups
  SetShellVarContext current
  ReadEnvStr $R8 "ProgramData"
  ${If} $R8 == ""
    StrCpy $R8 "C:\ProgramData"
  ${EndIf}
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
!macroend

; Create a fresh folder for a copy of the service database: an unpredictable
; name (a standard user cannot pre-create or junction it), never an existing
; directory, locked to SYSTEM + Administrators BEFORE anything is copied in.
; Sets ${OUT} to the folder, or "" when that could not be done.
!macro svCreateLockedBackupDir PROGRAMDATA OUT
  System::Call 'kernel32::GetTickCount()i.r9'
  ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
  StrCpy ${OUT} "${PROGRAMDATA}\SyncVault-Uninstall-Backup-$3-$2-$1_$5-$6-$9"
  ${If} ${FileExists} "${OUT}\*.*"
  ${OrIf} ${FileExists} "${OUT}"
    StrCpy ${OUT} ""
  ${Else}
    CreateDirectory "${OUT}"
    nsExec::Exec `"$SYSDIR\icacls.exe" "${OUT}" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F /L /Q`
    Pop $0
    ${If} $0 != 0
      RMDir "${OUT}"
      StrCpy ${OUT} ""
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ; A real uninstall removes the daemon folder, so a still-registered service
  ; would point at a deleted wrapper and block a later `service install`
  ; ("already exists"). customCheckAppRunning has already stopped it. An
  ; update keeps the registration — the new installer restores the folder.
  ${IfNot} ${isUpdated}
    nsExec::Exec `"$SYSDIR\sc.exe" delete ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
  ${EndIf}

  ; An update keeps every data dir untouched, so the Desktop backup is for a
  ; REAL uninstall only. Before 0.10.1 every update — including silent
  ; auto-updates — dropped another SyncVault-Backup-* folder on the Desktop.
  ${IfNot} ${isUpdated}
    ; Per-user locations ($APPDATA, $DESKTOP) resolve against the current user.
    SetShellVarContext current

    ; Service-mode data dir — no NSIS constant for ProgramData; read the env var.
    ReadEnvStr $R8 "ProgramData"
    ${If} $R8 == ""
      StrCpy $R8 "C:\ProgramData"
    ${EndIf}

    ; Timestamped Desktop backup folder: SyncVault-Backup-YYYY-MM-DD_HH-MM
    ${GetTime} "" "L" $R1 $R2 $R3 $R4 $R5 $R6 $R7
    StrCpy $R0 "$DESKTOP\SyncVault-Backup-$R3-$R2-$R1_$R5-$R6"

    ; Per-user embedded DB (default install).
    ${If} ${FileExists} "$APPDATA\SyncVault\syncvault.db"
      CreateDirectory "$R0"
      CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db" "$R0"
      CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db-wal" "$R0"
      CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db-shm" "$R0"
    ${EndIf}

    ; Per-machine service-mode DB (if service mode was used). NOT to the
    ; Desktop: it holds the service's auth token and SMTP credentials, and
    ; the Desktop is readable by whoever owns it — often not an admin, and
    ; often cloud-synced (SEC-22). It goes next to the data dir instead, in
    ; a folder locked to SYSTEM + Administrators BEFORE anything is copied in.
    ${If} ${FileExists} "$R8\SyncVault\syncvault.db"
      !insertmacro svCreateLockedBackupDir "$R8" "$R9"
      ${If} $R9 != ""
        CopyFiles /SILENT "$R8\SyncVault\syncvault.db" "$R9"
        CopyFiles /SILENT "$R8\SyncVault\syncvault.db-wal" "$R9"
        CopyFiles /SILENT "$R8\SyncVault\syncvault.db-shm" "$R9"
        DetailPrint "Service database backed up to $R9 (administrators only)"
      ${Else}
        DetailPrint "Service database NOT backed up: could not create a protected folder"
      ${EndIf}
    ${EndIf}

    ; Leftovers of the service mode: an interrupted update's daemon stash,
    ; and the pairing hand-over folder (one file per paired user).
    RMDir /r "${SYNCVAULT_DAEMON_STASH}"
    RMDir /r "$R8\SyncVault-pairing"
  ${EndIf}
!macroend

!macro customUnInstallSection
  ; Unchecked by default (/o). When checked, remove ALL config data.
  Section /o "un.Auch alle Einstellungen und Daten entfernen" SEC_PURGE
    SetShellVarContext current
    ReadEnvStr $0 "ProgramData"
    ${If} $0 == ""
      StrCpy $0 "C:\ProgramData"
    ${EndIf}
    RMDir /r "$APPDATA\SyncVault"
    RMDir /r "$0\SyncVault"
  SectionEnd
!macroend
