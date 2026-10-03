; ---------------------------------------------------------------------------
; SyncVault — NSIS installer customizations
; ---------------------------------------------------------------------------
; - customUnInstall: on a REAL uninstall (not an update) snapshot the config
;   DB to the Desktop before removal (additive + safe; restorable via
;   "syncvault restore <folder>" or the in-app Restore, both of which accept a
;   bare syncvault.db). No folder is created when there is no DB.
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
;   deleted wrapper. We copy the folder to $PLUGINSDIR before, put it back in
;   customInstall, and start the service again if it was running.
; - The SCM knows the service as "syncvault.exe", not "SyncVault" (see
;   scmServiceName in packages/service/src/cli/cli.ts). `sc` only accepts the
;   key; exit codes are used, never output, which is localized.
; ---------------------------------------------------------------------------

!include "FileFunc.nsh"
!include "LogicLib.nsh"

!define SYNCVAULT_SERVICE_KEY "syncvault.exe"
; "1" when this run stopped a running service and has to start it again.
Var SvServiceWasRunning

; Defining customCheckAppRunning makes allowOnlyOneInstallerInstance.nsh skip
; the two declarations its own _CHECK_APP_RUNNING needs. We still insert that
; macro below, so declare them here (this file is included before it).
!include "getProcessInfo.nsh"
Var pid

!macro customCheckAppRunning
  StrCpy $SvServiceWasRunning "0"
  ; Exit code 0 = registered (any state), 1060 = no such service.
  nsExec::Exec `"$SYSDIR\sc.exe" query ${SYNCVAULT_SERVICE_KEY}`
  Pop $0
  ${If} $0 == 0
    DetailPrint "Stopping the SyncVault service"
    ; net stop waits for STOPPED; exit 0 means it WAS running, 2 means it
    ; was not started (or could not be stopped — the stock check below then
    ; reports the leftover process as before).
    nsExec::Exec `"$SYSDIR\net.exe" stop ${SYNCVAULT_SERVICE_KEY}`
    Pop $0
    ${If} $0 == 0
      StrCpy $SvServiceWasRunning "1"
    ${EndIf}
    !ifndef BUILD_UNINSTALLER
      ; Keep the winsw wrapper + its XML alive across the old uninstaller.
      ${If} ${FileExists} "$INSTDIR\resources\daemon\*.*"
        RMDir /r "$PLUGINSDIR\syncvault-daemon"
        CreateDirectory "$PLUGINSDIR\syncvault-daemon"
        CopyFiles /SILENT "$INSTDIR\resources\daemon\*.*" "$PLUGINSDIR\syncvault-daemon"
      ${EndIf}
    !endif
  ${EndIf}

  ; Overriding the macro replaces electron-builder's check — run it anyway,
  ; it still has to close a GUI instance holding files open.
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

!macro customInstall
  ${If} ${FileExists} "$PLUGINSDIR\syncvault-daemon\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\resources\daemon\*.*"
    CreateDirectory "$INSTDIR\resources\daemon"
    CopyFiles /SILENT "$PLUGINSDIR\syncvault-daemon\*.*" "$INSTDIR\resources\daemon"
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

    ; Per-machine service-mode DB (if service mode was used).
    ${If} ${FileExists} "$R8\SyncVault\syncvault.db"
      CreateDirectory "$R0\programdata"
      CopyFiles /SILENT "$R8\SyncVault\syncvault.db" "$R0\programdata"
      CopyFiles /SILENT "$R8\SyncVault\syncvault.db-wal" "$R0\programdata"
      CopyFiles /SILENT "$R8\SyncVault\syncvault.db-shm" "$R0\programdata"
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
