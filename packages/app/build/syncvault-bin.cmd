@echo off
REM ---------------------------------------------------------------------------
REM SyncVault - the `syncvault` command on PATH (bin\syncvault.cmd)
REM ---------------------------------------------------------------------------
REM The setup's PATH option (/PATH=1) adds THIS folder, never the install
REM folder: there SyncVault.exe sits beside syncvault.cmd, PATHEXT tries .EXE
REM before .CMD and names are case-insensitive, so a bare `syncvault` started
REM the GUI (0.12.0 VM smoke). This folder holds only this file.
REM
REM It hands over to ..\syncvault.cmd, which does all the work. No `call`: it
REM would double carets and expand %% a second time in the arguments. Without
REM it the root shim takes over this batch, and its `exit /b %ERRORLEVEL%` is
REM the exit code the caller sees.
REM ---------------------------------------------------------------------------
if not exist "%~dp0..\syncvault.cmd" (
  echo syncvault.cmd was not found in the SyncVault installation folder ^(%~dp0..^).
  echo Run "C:\Program Files\SyncVault\syncvault.cmd" with its full path.
  exit /b 1
)
"%~dp0..\syncvault.cmd" %*
