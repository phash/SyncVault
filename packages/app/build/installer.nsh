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
; Caveat: $APPDATA resolves to the elevated token's profile. With UAC consent
; (same admin user) this is correct; cross-user elevation hits the wrong
; profile. $PROGRAMDATA (service-mode data) is machine-wide and unaffected.
; ---------------------------------------------------------------------------
;
; ${GetTime} "" "L" $R1 $R2 $R3 $R4 $R5 $R6 $R7 output order (FileFunc.nsh):
;   $R1 = Day   (DD)
;   $R2 = Month (MM)
;   $R3 = Year  (YYYY)
;   $R4 = DayOfWeekName (e.g. "Monday")
;   $R5 = Hour  (HH)
;   $R6 = Minute (MM)
;   $R7 = Second (SS)
; Folder name: SyncVault-Backup-$R3-$R2-$R1_$R5-$R6 → YYYY-MM-DD_HH-MM
; ---------------------------------------------------------------------------

!include "FileFunc.nsh"

!macro customUnInstall
  ; Timestamped Desktop backup folder: SyncVault-Backup-YYYY-MM-DD_HH-MM
  ${GetTime} "" "L" $R1 $R2 $R3 $R4 $R5 $R6 $R7  ; $R1=Day $R2=Month $R3=Year $R5=Hour $R6=Minute
  StrCpy $R0 "$DESKTOP\SyncVault-Backup-$R3-$R2-$R1_$R5-$R6"
  CreateDirectory "$R0"

  ; Per-user embedded DB (default install).
  ${If} ${FileExists} "$APPDATA\SyncVault\syncvault.db"
    CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db" "$R0"
    CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db-wal" "$R0"
    CopyFiles /SILENT "$APPDATA\SyncVault\syncvault.db-shm" "$R0"
  ${EndIf}

  ; Per-machine service-mode DB (if service mode was used).
  ${If} ${FileExists} "$PROGRAMDATA\SyncVault\syncvault.db"
    CreateDirectory "$R0\programdata"
    CopyFiles /SILENT "$PROGRAMDATA\SyncVault\syncvault.db" "$R0\programdata"
    CopyFiles /SILENT "$PROGRAMDATA\SyncVault\syncvault.db-wal" "$R0\programdata"
    CopyFiles /SILENT "$PROGRAMDATA\SyncVault\syncvault.db-shm" "$R0\programdata"
  ${EndIf}
!macroend

!macro customUnInstallSection
  ; Unchecked by default (/o). When checked, remove ALL config data.
  Section /o "un.Auch alle Einstellungen und Daten entfernen" SEC_PURGE
    RMDir /r "$APPDATA\SyncVault"
    RMDir /r "$PROGRAMDATA\SyncVault"
  SectionEnd
!macroend
