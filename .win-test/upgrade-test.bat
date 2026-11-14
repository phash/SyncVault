@echo off
setlocal EnableDelayedExpansion
REM ---------------------------------------------------------------------------
REM Update over a RUNNING Windows Service (the 0.10.0 "SyncVault kann nicht
REM geschlossen werden" bug).
REM
REM electron-builder's stock check kills every process under $INSTDIR. In
REM service mode winsw/the SCM restart what it kills, so the installer gave up.
REM The fix (packages/app/build/installer.nsh) stops the service first, carries
REM resources\daemon across the old uninstaller and restarts the service.
REM
REM Needs TWO installers in the share:
REM   base\SyncVault Setup <old>.exe   the release users have installed
REM   SyncVault Setup <new>.exe        the build under test
REM
REM Run it instead of run-test.bat (the VM's Startup launcher calls
REM \\host.lan\Data\run-test.bat):
REM   cp .win-test/upgrade-test.bat .win-test/share/run-test.bat
REM   cp .win-test/run-step.ps1 .win-test/upgrade-checks.ps1 .win-test/share/
REM   docker compose -f .win-test/docker-compose.yml restart
REM Put the real run-test.bat back afterwards.
REM
REM LocalSystem right after the update proves pairing is refused (review
REM 2026-11-12 #1); the virtual account after 'service reconfigure' pairs,
REM grants the job folder and ends with RunJob (a job's real sync) and
REM RunSicherung (0.10.4: a packed 7z Sicherung created and started through
REM the REST API - runs row of kind workflow, private per-run work folder,
REM SHA-256-verified copy in the ledger, an umlaut file name in the archive).
REM
REM Verdict: every assertion writes one "  PASS <check>: ..." or
REM "  FAIL <check>: ..." line; UPGRADE_VERDICT=PASS|FAIL before the control
REM section summarises them. The control section (7/7) shows the BASE
REM installer's known-broken behaviour and is deliberately not judged.
REM ---------------------------------------------------------------------------
set "SHARE=\\host.lan\Data"
set "RES=%SHARE%\upgrade-result.txt"
set "SVCKEY=syncvault.exe"
set "APPDIR=C:\Program Files\SyncVault\"
set "APP=%APPDIR%SyncVault.exe"
set "DAEMONDIR=%APPDIR%resources\daemon"
set "UNINST=%APPDIR%Uninstall SyncVault.exe"
set "DATADIR=C:\ProgramData\SyncVault"
set "WINSWLOGS=%DATADIR%\logs\winsw"
REM Every installer / CLI call goes through run-step.ps1: a hard timeout plus a
REM process listing, so a hang names its culprit instead of eating an hour.
set "STEP=powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File %SHARE%\run-step.ps1"
REM ACL / account / backup assertions live in a .ps1: they need quotes and
REM braces that cmd would re-parse inside a one-line -Command.
set "CHECK=powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File %SHARE%\upgrade-checks.ps1 -Check"
set "CLI=%APPDIR%syncvault.cmd"
REM A job created on the BASE install; it must still be listed after the
REM update. Fixed path without spaces: it goes through Start-Process -ArgumentList.
set "JOBDIR=C:\SvUpgrade"
set "JOBNAME=SvUpgradeJob"
set "VERDICT="

set "BASE="
for %%F in ("%SHARE%\base\SyncVault Setup *.exe") do set "BASE=%%~fF"
set "NEW="
for %%F in ("%SHARE%\SyncVault Setup *.exe") do set "NEW=%%~fF"

> "%RES%" echo ===== SyncVault update-over-running-service test =====
>> "%RES%" echo Start: %date% %time%
if not defined BASE ( >> "%RES%" echo ERROR: no base installer in share\base & goto :done )
if not defined NEW ( >> "%RES%" echo ERROR: no installer under test in the share & goto :done )
>> "%RES%" echo BASE=!BASE!
>> "%RES%" echo NEW=!NEW!
copy /Y "!BASE!" "%TEMP%\sv-base.exe" >nul
copy /Y "!NEW!" "%TEMP%\sv-new.exe" >nul

REM --- clean slate: no service, no install from an earlier boot -------------
taskkill /F /IM SyncVault.exe >nul 2>&1
sc stop "%SVCKEY%" >nul 2>&1
timeout /t 5 /nobreak >nul
sc delete "%SVCKEY%" >nul 2>&1
REM An NSIS uninstaller copies itself to %TEMP% and re-launches, so the step
REM returns at once — the sleep is what waits for the real removal.
if exist "!UNINST!" (
  %STEP% -Label "leftover uninstall" -TimeoutSec 180 -File "!UNINST!" -Arguments "/S" >> "%RES%" 2>&1 <nul
  timeout /t 30 /nobreak >nul
)
rmdir /S /Q "%APPDIR%" >nul 2>&1
REM run-test.bat step 9 leaves the data dir owned by a standard user on
REM purpose; the service then refuses to start (DATA_DIR_UNTRUSTED) and this
REM test would measure an update over a STOPPED service — not the bug.
takeown /F "%DATADIR%" /R /D Y >nul 2>&1
icacls "%DATADIR%" /grant "%USERNAME%":F /T /C /Q >nul 2>&1
rmdir /S /Q "%DATADIR%" >nul 2>&1
rmdir /S /Q "%JOBDIR%" >nul 2>&1
%CHECK% CleanSlate >> "%RES%" 2>&1 <nul

>> "%RES%" echo [1/6] Install base + register and start the service ...
%STEP% -Label "base install" -TimeoutSec 300 -File "%TEMP%\sv-base.exe" -Arguments "/S" >> "%RES%" 2>&1 <nul
if not exist "!APP!" ( >> "%RES%" echo ERROR: base install produced no SyncVault.exe & goto :done )
REM The installer may auto-launch the GUI; it binds 7432 like the service.
taskkill /F /IM SyncVault.exe >nul 2>&1
timeout /t 5 /nobreak >nul
%STEP% -Label "service install" -TimeoutSec 180 -File "%APPDIR%syncvault.cmd" -Arguments "service install" >> "%RES%" 2>&1 <nul
sc start "%SVCKEY%" >nul 2>&1
timeout /t 20 /nobreak >nul
call :state "base installed, service started"
if not "!SVSTATE!"=="Running" ( >> "%RES%" echo ERROR: service not running before the update — nothing to test & goto :done )
>> "%RES%" echo   . create a job on the base install
REM Admin-only, not inherited from C:\ (where every user may modify new
REM sub-folders): only then may the elevated reconfigure grant the folders
REM itself. A folder any user could swap for a junction is refused (vetFolderForGrant).
mkdir "%JOBDIR%" >nul 2>&1
icacls "%JOBDIR%" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F >nul
mkdir "%JOBDIR%\src" >nul 2>&1
mkdir "%JOBDIR%\dst" >nul 2>&1
> "%JOBDIR%\job.json" echo [{"name":"%JOBNAME%","description":"","type":"backup","source":{"type":"local","path":"C:\\SvUpgrade\\src"},"destination":{"type":"local","path":"C:\\SvUpgrade\\dst"},"triggers":[{"type":"manual"}],"filters":{},"options":{"conflictStrategy":"newer-wins","deleteOrphans":false,"retryCount":3,"retryDelayMs":5000,"versionBackup":false},"enabled":true}]
%STEP% -Label "import job (base CLI)" -TimeoutSec 120 -File "%CLI%" -Arguments "import %JOBDIR%\job.json" >> "%RES%" 2>&1 <nul
%STEP% -Label "job list (base CLI)" -TimeoutSec 120 -File "%CLI%" -Arguments "list" > "%TEMP%\sv-list.txt" 2>&1 <nul
type "%TEMP%\sv-list.txt" >> "%RES%"
findstr /C:"%JOBNAME%" "%TEMP%\sv-list.txt" >nul
if errorlevel 1 ( >> "%RES%" echo   FAIL JobBeforeUpdate: %JOBNAME% not listed on the base install ) else ( >> "%RES%" echo   PASS JobBeforeUpdate: %JOBNAME% listed on the base install )

>> "%RES%" echo [2/6] Install the build under test over it, silently ...
REM Silent mode answers appCannotBeClosed with IDCANCEL -> Quit, so the bug
REM shows up here as an install that never replaces the files.
%STEP% -Label "update under test" -TimeoutSec 300 -File "%TEMP%\sv-new.exe" -Arguments "/S" >> "%RES%" 2>&1 <nul
taskkill /F /IM SyncVault.exe /FI "USERNAME eq %USERNAME%" >nul 2>&1

>> "%RES%" echo [3/6] Which version is installed now? ...
powershell -NoProfile -Command "'  FileVersion=' + (Get-Item '!APP!').VersionInfo.ProductVersion; $k=Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall' | Get-ItemProperty | ? { $_.DisplayName -like 'SyncVault*' }; '  DisplayVersion=' + $k.DisplayVersion" >> "%RES%" 2>&1

>> "%RES%" echo [4/6] Service state after the update ...
call :state "after update"
if "!SVSTATE!"=="Running" ( >> "%RES%" echo   PASS ServiceRunning: running after the update ) else ( >> "%RES%" echo   FAIL ServiceRunning: state !SVSTATE! after the update )
REM Owner decision 2026-10-03: an UPDATE keeps LocalSystem; the switch to the
REM virtual account is opt-in (step 5b).
%CHECK% ServiceAccount -Expect LocalSystem >> "%RES%" 2>&1 <nul
REM The service account must not be able to rewrite its own wrapper/XML.
%CHECK% DaemonDirAcl >> "%RES%" 2>&1 <nul

>> "%RES%" echo [5/6] Service survives TWO restarts through the SCM ...
REM 0.10.0 died on every start after the first (SQLITE_CANTOPEN: icacls /T
REM left syncvault.db with an empty DACL). Two restarts, because the first
REM one after the update is also the one that heals the tree.
for %%n in (1 2) do (
  sc stop "%SVCKEY%" >nul 2>&1
  timeout /t 12 /nobreak >nul
  sc start "%SVCKEY%" >nul 2>&1
  timeout /t 20 /nobreak >nul
  call :state "after SCM restart %%n"
)
if "!SVSTATE!"=="Running" ( >> "%RES%" echo   PASS ServiceRestarts: running after two SCM restarts ) else ( >> "%RES%" echo   FAIL ServiceRestarts: state !SVSTATE! after two SCM restarts )
>> "%RES%" echo   --- icacls of the database after the restarts ---
icacls "%DATADIR%\syncvault.db" >> "%RES%" 2>&1
REM Judged by SID: data dir protected, owned by SYSTEM/Administrators, ACEs
REM only SYSTEM + Administrators (+ the service SID, optional under LocalSystem).
%CHECK% DataDirAcl -Expect LocalSystem >> "%RES%" 2>&1 <nul
>> "%RES%" echo   . syncvault service status ^(new CLI^)
%STEP% -Label "service status" -TimeoutSec 120 -File "%CLI%" -Arguments "service status" > "%TEMP%\sv-status.txt" 2>&1 <nul
type "%TEMP%\sv-status.txt" >> "%RES%"
findstr /C:"STEP 'service status' exit=0 " "%TEMP%\sv-status.txt" >nul
if errorlevel 1 ( >> "%RES%" echo   FAIL ServiceStatusCli: 'syncvault service status' did not exit 0 ) else ( >> "%RES%" echo   PASS ServiceStatusCli: 'syncvault service status' exit 0 )
>> "%RES%" echo   . job list after the update ^(new CLI^)
%STEP% -Label "job list (new CLI)" -TimeoutSec 120 -File "%CLI%" -Arguments "list" > "%TEMP%\sv-list.txt" 2>&1 <nul
type "%TEMP%\sv-list.txt" >> "%RES%"
findstr /C:"%JOBNAME%" "%TEMP%\sv-list.txt" >nul
if errorlevel 1 ( >> "%RES%" echo   FAIL JobSurvivesUpdate: %JOBNAME% missing after the update ) else ( >> "%RES%" echo   PASS JobSurvivesUpdate: %JOBNAME% still listed after the update )
REM Review 2026-11-12 #1: no pairing while the service runs as LocalSystem
REM (a paired user would hold SYSTEM rights). No client can grant the job
REM folder in this phase, so the real-sync checks run after the hardening.
%CHECK% AllowFolder -Cli "%CLI%" -Folder "%JOBDIR%" -Expect LocalSystem >> "%RES%" 2>&1 <nul

>> "%RES%" echo [5b/6] Opt-in hardening: service reconfigure ^(virtual account^) ...
REM The job's folders are admin-owned and admin-only, so reconfigure may grant
REM them itself and must switch (exit 0), restart the service and keep it up.
%STEP% -Label "service reconfigure" -TimeoutSec 600 -File "%CLI%" -Arguments "service reconfigure" > "%TEMP%\sv-reconf.txt" 2>&1 <nul
type "%TEMP%\sv-reconf.txt" >> "%RES%"
findstr /C:"STEP 'service reconfigure' exit=0 " "%TEMP%\sv-reconf.txt" >nul
if errorlevel 1 ( >> "%RES%" echo   FAIL Reconfigure: 'syncvault service reconfigure' did not exit 0 ) else ( >> "%RES%" echo   PASS Reconfigure: switched )
timeout /t 15 /nobreak >nul
call :state "after reconfigure"
if "!SVSTATE!"=="Running" ( >> "%RES%" echo   PASS ServiceRunningVirtual: running as the virtual account ) else ( >> "%RES%" echo   FAIL ServiceRunningVirtual: state !SVSTATE! after reconfigure )
if not "!SVSTATE!"=="Running" %CHECK% ServiceDiag >> "%RES%" 2>&1 <nul
%CHECK% ServiceAccount -Expect Virtual >> "%RES%" 2>&1 <nul
%CHECK% DataDirAcl -Expect Virtual >> "%RES%" 2>&1 <nul
%CHECK% DaemonDirAcl >> "%RES%" 2>&1 <nul
REM One more SCM restart under the virtual account: it must VERIFY (not
REM harden) its data dir and come back up.
sc stop "%SVCKEY%" >nul 2>&1
timeout /t 12 /nobreak >nul
sc start "%SVCKEY%" >nul 2>&1
timeout /t 25 /nobreak >nul
call :state "virtual account after SCM restart"
if "!SVSTATE!"=="Running" ( >> "%RES%" echo   PASS VirtualRestart: running after an SCM restart ) else ( >> "%RES%" echo   FAIL VirtualRestart: state !SVSTATE! )
if "!HC!"=="200" ( >> "%RES%" echo   PASS VirtualHealth: /health 200 ) else ( >> "%RES%" echo   FAIL VirtualHealth: /health !HC! )
%STEP% -Label "job list (virtual account)" -TimeoutSec 120 -File "%CLI%" -Arguments "list" > "%TEMP%\sv-list.txt" 2>&1 <nul
findstr /C:"%JOBNAME%" "%TEMP%\sv-list.txt" >nul
if errorlevel 1 ( >> "%RES%" echo   FAIL JobAfterHardening: %JOBNAME% missing ) else ( >> "%RES%" echo   PASS JobAfterHardening: %JOBNAME% listed )
REM Hardened, the app pairs and grants the job folder. Nothing is stored yet,
REM so this PUT also proves the service's default list is grantable (0.11.0:
REM it held C:\Windows\ServiceProfiles\... and every grant got a 400).
%CHECK% AllowFolder -Cli "%CLI%" -Folder "%JOBDIR%" >> "%RES%" 2>&1 <nul
REM The allowlist is the policy; NTFS is the other half. %JOBDIR% is
REM admin-owned and was not on the allowlist when reconfigure granted folders,
REM so an administrator grants it - the Sicherung folders below it inherit.
%STEP% -Label "service grant" -TimeoutSec 120 -File "%CLI%" -Arguments "service grant %JOBDIR%" > "%TEMP%\sv-grant.txt" 2>&1 <nul
type "%TEMP%\sv-grant.txt" >> "%RES%"
findstr /C:"STEP 'service grant' exit=0 " "%TEMP%\sv-grant.txt" >nul
if errorlevel 1 ( >> "%RES%" echo   FAIL ServiceGrant: 'syncvault service grant %JOBDIR%' did not exit 0 ) else ( >> "%RES%" echo   PASS ServiceGrant: %JOBDIR% granted to the service account )
%CHECK% RunJob -Cli "%CLI%" -JobName "%JOBNAME%" -JobSrc "%JOBDIR%\src" -JobDst "%JOBDIR%\dst" >> "%RES%" 2>&1 <nul
call :sicherung Virtual

>> "%RES%" echo [6/6] Real uninstall removes the registration ...
REM A GUI left running would keep a per-user DB alive; BeforeUninstall then
REM checks the service DB holds an auth_token row for the scrub check (#115).
taskkill /F /IM SyncVault.exe /FI "USERNAME eq %USERNAME%" >nul 2>&1
%CHECK% BeforeUninstall >> "%RES%" 2>&1 <nul
%STEP% -Label "real uninstall" -TimeoutSec 180 -File "!UNINST!" -Arguments "/S" >> "%RES%" 2>&1 <nul
timeout /t 40 /nobreak >nul
sc query "%SVCKEY%" >nul 2>&1
if errorlevel 1 ( >> "%RES%" echo   SERVICE_AFTER_UNINSTALL=GONE ) else ( >> "%RES%" echo   SERVICE_AFTER_UNINSTALL=STILL_REGISTERED )
sc query "%SVCKEY%" >nul 2>&1
if errorlevel 1 ( >> "%RES%" echo   PASS UninstallService: registration removed ) else ( >> "%RES%" echo   FAIL UninstallService: service still registered )
if exist "%APPDIR%" ( >> "%RES%" echo   APPDIR_AFTER_UNINSTALL=PRESENT ) else ( >> "%RES%" echo   APPDIR_AFTER_UNINSTALL=GONE )
REM Every DB copy goes, scrubbed, to the admin-only ProgramData\SyncVault-backup (#115).
%CHECK% UninstallBackup >> "%RES%" 2>&1 <nul

findstr /C:"  FAIL " "%RES%" >nul
if errorlevel 1 ( set "VERDICT=PASS" ) else ( set "VERDICT=FAIL" )
>> "%RES%" echo UPGRADE_VERDICT=!VERDICT!

>> "%RES%" echo [7/7] Control: the BASE installer over its own running service ...
REM Shows what the unfixed installer does, so the steps above are measured
REM against a real difference. Seen on a user machine: "SyncVault kann nicht
REM geschlossen werden" (winsw restarts what the check kills). Seen in this
REM VM: the check wins the race, the old uninstaller deletes resources\daemon
REM and the update reports success over a dead service. Both are the bug.
takeown /F "%DATADIR%" /R /D Y >nul 2>&1
rmdir /S /Q "%DATADIR%" >nul 2>&1
%STEP% -Label "control: base install" -TimeoutSec 300 -File "%TEMP%\sv-base.exe" -Arguments "/S" >> "%RES%" 2>&1 <nul
taskkill /F /IM SyncVault.exe >nul 2>&1
timeout /t 5 /nobreak >nul
%STEP% -Label "control: service install" -TimeoutSec 180 -File "%APPDIR%syncvault.cmd" -Arguments "service install" >> "%RES%" 2>&1 <nul
sc start "%SVCKEY%" >nul 2>&1
timeout /t 20 /nobreak >nul
call :state "control: base + running service"
>> "%RES%" echo   control: one plain SCM restart of the BASE ^(expected: SQLITE_CANTOPEN^)
sc stop "%SVCKEY%" >nul 2>&1
timeout /t 12 /nobreak >nul
sc start "%SVCKEY%" >nul 2>&1
timeout /t 20 /nobreak >nul
call :state "control: base after one restart"
icacls "%DATADIR%\syncvault.db" >> "%RES%" 2>&1
sc start "%SVCKEY%" >nul 2>&1
%STEP% -Label "control: base over base" -TimeoutSec 300 -File "%TEMP%\sv-base.exe" -Arguments "/S" >> "%RES%" 2>&1 <nul
taskkill /F /IM SyncVault.exe /FI "USERNAME eq %USERNAME%" >nul 2>&1
timeout /t 20 /nobreak >nul
call :state "control: after base over base"
goto :done

:state
>> "%RES%" echo   --- %~1 ---
>> "%RES%" echo   . query state
set "SVSTATE=NOT_REGISTERED"
REM NOT in a for /f: cmd re-parses the quotes there, PowerShell gets an
REM unterminated string and sits at its ">>" continuation prompt forever.
powershell -NoProfile -NonInteractive -Command "$s=Get-Service -Name '%SVCKEY%' -ErrorAction SilentlyContinue; if($s){ [string]$s.Status } else { 'NOT_REGISTERED' }" > "%TEMP%\sv-state.txt" 2>nul <nul
set /p SVSTATE=<"%TEMP%\sv-state.txt"
>> "%RES%" echo   SERVICE_STATE=!SVSTATE!
REM CreationTime, not version: a same-version reinstall (the bug repro) only
REM shows up as a freshly created SyncVault.exe.
powershell -NoProfile -Command "'  EXE_CREATED=' + (Get-Item '!APP!' -ErrorAction SilentlyContinue).CreationTime.ToString('o')" >> "%RES%" 2>&1
if exist "%DAEMONDIR%\syncvault.exe" ( >> "%RES%" echo   DAEMON_WRAPPER=PRESENT ) else ( >> "%RES%" echo   DAEMON_WRAPPER=MISSING )
if exist "%DAEMONDIR%\syncvault.xml" ( >> "%RES%" echo   DAEMON_XML=PRESENT ) else ( >> "%RES%" echo   DAEMON_XML=MISSING )
>> "%RES%" echo   . health probe
set "HC=000"
REM --max-time is load-bearing: a service that accepts the connection while
REM starting or stopping and never answers hung curl, and the whole run, for
REM an hour.
for /f %%c in ('curl -s --max-time 10 -o nul -w "%%{http_code}" http://127.0.0.1:7432/health') do set "HC=%%c"
>> "%RES%" echo   HEALTH_HTTP=!HC!
if not "!HC!"=="200" (
  REM winsw logs live in the data dir since the virtual-account change
  REM (reconfigure rewrites <logpath>); readable by SYSTEM/Administrators only.
  powershell -NoProfile -Command "Get-ChildItem '%WINSWLOGS%' -Include '*.err.log','*.out.log' -Recurse -ErrorAction SilentlyContinue | ForEach-Object { '  == ' + $_.Name; Get-Content $_.FullName -Tail 4 }" >> "%RES%" 2>&1
  powershell -NoProfile -Command "$p='%DATADIR%'; if(-not (Test-Path $p)){ '  DATADIR MISSING'; exit }; $a=Get-Acl $p; '  DATADIR ownerSid=' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value + ' protected=' + $a.AreAccessRulesProtected; foreach($r in $a.Access){ '    ace: ' + $r.IdentityReference + ' = ' + $r.FileSystemRights + ' inh=' + $r.IsInherited }; Get-ChildItem $p -Force | ForEach-Object { $fa=Get-Acl $_.FullName; '    child: ' + $_.Name + ' ' + $_.Length + ' owner=' + $fa.Owner + ' attr=' + $_.Attributes }" >> "%RES%" 2>&1
  powershell -NoProfile -Command "$d=Join-Path '%DATADIR%' 'logs'; Get-ChildItem $d -Filter '*.log' -ErrorAction SilentlyContinue | ForEach-Object { '  == ' + $_.Name; Get-Content $_.FullName -Encoding UTF8 -Tail 6 }" >> "%RES%" 2>&1
)
goto :eof

:sicherung
REM %1 = LocalSystem or Virtual: the account the service runs as right now.
REM The check ends with RUNSICHERUNG_DONE=<account>; without it (the script
REM did not parse, PowerShell died) the check never judged anything, and that
REM must not leave the verdict at PASS.
>> "%RES%" echo   . Sicherung through the REST API ^(%~1^)
%CHECK% RunSicherung -Cli "%CLI%" -Folder "%JOBDIR%" -Expect %~1 > "%TEMP%\sv-sicherung.txt" 2>&1 <nul
type "%TEMP%\sv-sicherung.txt" >> "%RES%"
findstr /C:"RUNSICHERUNG_DONE=%~1 " "%TEMP%\sv-sicherung.txt" >nul
if errorlevel 1 ( >> "%RES%" echo   FAIL RunSicherung: no RUNSICHERUNG_DONE line, the check did not finish - %~1 )
goto :eof

:done
if not defined VERDICT >> "%RES%" echo UPGRADE_VERDICT=FAIL ^(aborted before the checks finished^)
>> "%RES%" echo.
>> "%RES%" echo End: %date% %time%
>> "%RES%" echo TEST_COMPLETE
endlocal
