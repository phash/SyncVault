; Stands in for an old SyncVault uninstaller that refuses to run, as the
; electron-builder uninstaller did on a domain controller (UAC_IsAdmin said
; "no" in an elevated process): it exits 1223 (ERROR_CANCELLED) and touches
; nothing. Built on the host with the cached Linux makensis, see
; probe-old-uninstaller.ps1.
Unicode true
SilentInstall silent
RequestExecutionLevel user
OutFile "${OUTFILE}"
Section
  SetErrorLevel 1223
SectionEnd
