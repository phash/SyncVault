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
; "1" when the service is registered at all (running or not).
Var SvServiceRegistered

; Defining customCheckAppRunning makes allowOnlyOneInstallerInstance.nsh skip
; the two declarations its own _CHECK_APP_RUNNING needs. We still insert that
; macro below, so declare them here (this file is included before it).
!include "getProcessInfo.nsh"
Var pid

!macro customCheckAppRunning
  StrCpy $SvServiceWasRunning "0"
  StrCpy $SvServiceRegistered "0"
  ; Exit code 0 = registered (any state), 1060 = no such service.
  nsExec::Exec `"$SYSDIR\sc.exe" query ${SYNCVAULT_SERVICE_KEY}`
  Pop $0
  ${If} $0 == 0
    StrCpy $SvServiceRegistered "1"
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
    !ifndef BUILD_UNINSTALLER
      ; Keep the winsw wrapper + its XML alive across the old uninstaller.
      ${If} ${FileExists} "$INSTDIR\resources\daemon\*.*"
        RMDir /r "${SYNCVAULT_DAEMON_STASH}"
        CreateDirectory "${SYNCVAULT_DAEMON_STASH}"
        CopyFiles /SILENT "$INSTDIR\resources\daemon\*.*" "${SYNCVAULT_DAEMON_STASH}"
      ${EndIf}
    !endif
  ${EndIf}

  ; Overriding the macro replaces electron-builder's check — run it anyway,
  ; it still has to close a GUI instance holding files open.
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

!macro customInstall
  ${If} ${FileExists} "${SYNCVAULT_DAEMON_STASH}\*.*"
    ${IfNot} ${FileExists} "$INSTDIR\resources\daemon\*.*"
      CreateDirectory "$INSTDIR\resources\daemon"
      CopyFiles /SILENT "${SYNCVAULT_DAEMON_STASH}\*.*" "$INSTDIR\resources\daemon"
    ${EndIf}
    RMDir /r "${SYNCVAULT_DAEMON_STASH}"
  ${EndIf}

  ; SEC-6: move an existing service to its virtual account (and repair its
  ; data dir and folder grants) on every update, so no install keeps running
  ; as LocalSystem because nobody typed `service reconfigure`. Idempotent.
  ; The installer is elevated, which this needs; the service is stopped.
  ${If} $SvServiceRegistered == "1"
    DetailPrint "Configuring the SyncVault service account"
    nsExec::Exec `"$INSTDIR\syncvault.cmd" service reconfigure`
    Pop $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Der SyncVault-Dienst konnte nicht auf sein eingeschränktes Dienstkonto umgestellt werden (Code $0). Bitte als Administrator 'syncvault service reconfigure' ausführen.$\r$\n$\r$\nThe SyncVault service could not be switched to its restricted service account (code $0). Please run 'syncvault service reconfigure' as administrator." /SD IDOK
    ${EndIf}
  ${EndIf}

  ${If} $SvServiceWasRunning == "1"
    DetailPrint "Starting the SyncVault service"
    nsExec::Exec `"$SYSDIR\net.exe" start ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Der SyncVault-Dienst konnte nach dem Update nicht gestartet werden (Code $0). Geplante Sicherungen laufen erst wieder, wenn er läuft: als Administrator 'syncvault service start' ausführen.$\r$\n$\r$\nThe SyncVault service could not be restarted after the update (code $0). Scheduled backups will not run until it is: run 'syncvault service start' as administrator." /SD IDOK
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
      StrCpy $R9 "$R8\SyncVault-Uninstall-Backup-$R3-$R2-$R1_$R5-$R6"
      CreateDirectory "$R9"
      nsExec::Exec `"$SYSDIR\icacls.exe" "$R9" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F /Q`
      Pop $0
      ${If} $0 == 0
        CopyFiles /SILENT "$R8\SyncVault\syncvault.db" "$R9"
        CopyFiles /SILENT "$R8\SyncVault\syncvault.db-wal" "$R9"
        CopyFiles /SILENT "$R8\SyncVault\syncvault.db-shm" "$R9"
        DetailPrint "Service database backed up to $R9 (administrators only)"
      ${Else}
        RMDir "$R9"
        DetailPrint "Service database NOT backed up: could not restrict $R9 (code $0)"
      ${EndIf}
    ${EndIf}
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
