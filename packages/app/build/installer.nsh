; ---------------------------------------------------------------------------
; SyncVault — NSIS installer customizations
; ---------------------------------------------------------------------------
; - customUnInstall: ALWAYS snapshot the config DB to the Desktop before
;   removal (additive + safe; restorable via "syncvault restore <folder>" or
;   the in-app Restore, both of which accept a bare syncvault.db).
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
; ---------------------------------------------------------------------------

!include "FileFunc.nsh"
!include "LogicLib.nsh"

!macro customUnInstall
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
  CreateDirectory "$R0"

  ; Per-user embedded DB (default install).
  ${If} ${FileExists} "$APPDATA\SyncVault\syncvault.db"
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
