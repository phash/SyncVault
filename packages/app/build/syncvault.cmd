@echo off
REM ---------------------------------------------------------------------------
REM SyncVault - command-line entry point for an installed SyncVault
REM ---------------------------------------------------------------------------
REM DEFECT 3: the installer put no `syncvault` command anywhere, while the docs
REM (and the release notes since v0.2.3) told people to run
REM `syncvault service install` from an Administrator PowerShell. There is also
REM no `node.exe` in an electron-builder output to run the CLI with - the CLI
REM lives inside `resources\app.asar`, and the only binary that can read it is
REM SyncVault.exe itself, in Node mode.
REM
REM This shim is that command. It sits next to SyncVault.exe in the install
REM directory, so:
REM
REM     & "C:\Program Files\SyncVault\syncvault.cmd" service install
REM
REM works as-is from an elevated prompt, and adding the install directory to
REM PATH (the user's choice, not the installer's: the setup's checkbox
REM "SyncVault-Befehl zur PATH-Variable hinzufuegen" is off by default, or
REM `/PATH=1` when silent) makes the documented bare
REM `syncvault service install` work too.
REM
REM `%~dp0` is this file's own directory WITH a trailing backslash - do not add
REM another one. Deliberately no `pushd`: the CLI resolves everything from
REM absolute paths and the caller's working directory is worth preserving.
REM ---------------------------------------------------------------------------
setlocal
set "SYNCVAULT_HOME=%~dp0"
set "SYNCVAULT_CLI=%SYNCVAULT_HOME%resources\app.asar\node_modules\@syncvault\service\dist\cli\cli.js"

if not exist "%SYNCVAULT_HOME%SyncVault.exe" (
  echo SyncVault.exe was not found next to this script ^(%SYNCVAULT_HOME%^).
  echo Run syncvault.cmd from the SyncVault installation directory.
  exit /b 1
)

REM ELECTRON_RUN_AS_NODE makes SyncVault.exe behave as a Node runtime instead of
REM launching the GUI - and it is what lets it read the CLI out of app.asar.
set "ELECTRON_RUN_AS_NODE=1"
REM Review 2026-11-12 #149: this shim runs ELEVATED, with an environment that
REM can come from the user. Node must not load a script named there.
set "NODE_OPTIONS="
set "NODE_PATH="
"%SYNCVAULT_HOME%SyncVault.exe" "%SYNCVAULT_CLI%" %*
exit /b %ERRORLEVEL%
