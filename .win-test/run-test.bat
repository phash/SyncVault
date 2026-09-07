@echo off
setlocal EnableDelayedExpansion
REM dockur /oem: runs as Administrator after Windows OOBE.
REM Silent-installs the REAL SyncVault Windows build, launches it, proves the
REM native modules load (embedded server answers /health), proves the bundled
REM 7-Zip shipped, and exercises the Windows Service data-dir hardening.
REM Verdict goes to \\host.lan\Data\install-result.txt on the host.
REM
REM The installer filename is DISCOVERED, never hardcoded: a literal version
REM here silently tested the previous release. The build harness had the same
REM defect and reported SUCCESS while producing nothing (.win-build/build.bat).
REM
REM THIS FILE IS THE SOURCE OF TRUTH. The VM runs \\host.lan\Data\run-test.bat,
REM which is ./share/run-test.bat (docker-compose maps ./share to /data). Copy
REM this file over it before restarting the container, or you re-run the old
REM harness against the new installer and never notice:
REM   cp .win-test/run-test.bat .win-test/share/run-test.bat
REM   docker compose -f .win-test/docker-compose.yml restart
set "SHARE=\\host.lan\Data"
set "RES=%SHARE%\install-result.txt"

set "SETUP="
for %%F in ("%SHARE%\SyncVault Setup *.exe") do set "SETUP=%%~fF"

> "%RES%" echo ===== SyncVault Windows install/run test =====
>> "%RES%" echo Start: %date% %time%
if not defined SETUP ( >> "%RES%" echo ERROR: no "SyncVault Setup *.exe" in the share & goto :done )
>> "%RES%" echo SETUP=!SETUP!
>> "%RES%" echo.

>> "%RES%" echo [1/9] Copy installer from share ...
copy /Y "!SETUP!" "%TEMP%\SyncVaultSetup.exe" >nul
if not exist "%TEMP%\SyncVaultSetup.exe" ( >> "%RES%" echo ERROR: copy failed & goto :done )

>> "%RES%" echo [2/9] Silent install (NSIS /S, perMachine) ...
"%TEMP%\SyncVaultSetup.exe" /S
timeout /t 40 /nobreak >nul
set "APP=C:\Program Files\SyncVault\SyncVault.exe"
if not exist "!APP!" set "APP=%LOCALAPPDATA%\Programs\SyncVault\SyncVault.exe"
if not exist "!APP!" ( >> "%RES%" echo ERROR: SyncVault.exe not found after install & goto :done )
>> "%RES%" echo INSTALLED_EXE=!APP!
for %%F in ("!APP!") do >> "%RES%" echo EXE_SIZE=%%~zF
for %%F in ("!APP!") do set "APPDIR=%%~dpF"

>> "%RES%" echo [3/9] Native-module header check (MZ=Windows PE OK, ELF=broken cross-build) ...
powershell -NoProfile -Command "$root=Join-Path '!APPDIR!' 'resources\app.asar.unpacked'; $fs=Get-ChildItem -Recurse -ErrorAction SilentlyContinue $root -Filter *.node; if(-not $fs){'  (no .node files found)'} else { foreach($f in $fs){ $b=[System.IO.File]::ReadAllBytes($f.FullName)[0..3]; '  '+$f.Name+' '+ $(if($b[0]-eq77 -and $b[1]-eq90){'PE/MZ OK'}elseif($b[1]-eq69 -and $b[2]-eq76 -and $b[3]-eq70){'ELF -> BROKEN'}else{'unknown'}) } }" >> "%RES%" 2>&1

>> "%RES%" echo [4/9] Bundled 7za.exe present in resources? ...
set "SEVENZIP=!APPDIR!resources\7za.exe"
if exist "!SEVENZIP!" (
  >> "%RES%" echo   FOUND: !SEVENZIP!
  for %%F in ("!SEVENZIP!") do >> "%RES%" echo   SIZE=%%~zF
  "!SEVENZIP!" i >nul 2>&1
  if errorlevel 1 ( >> "%RES%" echo   BUNDLED_7ZIP=PRESENT_BUT_NOT_RUNNABLE ) else ( >> "%RES%" echo   BUNDLED_7ZIP=OK )
) else (
  >> "%RES%" echo   BUNDLED_7ZIP=MISSING
)
>> "%RES%" echo   host has its own 7-Zip? (expected: no)
where 7z >> "%RES%" 2>&1
where 7za >> "%RES%" 2>&1

>> "%RES%" echo [5/9] Launch app (embeds Fastify server on 127.0.0.1:7432) ...
start "" "!APP!"

>> "%RES%" echo [6/9] Poll http://127.0.0.1:7432/health (up to 3 min) ...
set "HC=000"
for /l %%i in (1,1,18) do (
    timeout /t 10 /nobreak >nul
    for /f %%c in ('curl -s -o nul -w "%%{http_code}" http://127.0.0.1:7432/health') do set "HC=%%c"
    if "!HC!"=="200" goto :verified
)
:verified
>> "%RES%" echo HEALTH_HTTP=!HC!
curl -s http://127.0.0.1:7432/health >> "%RES%" 2>&1
>> "%RES%" echo.

REM ---------------------------------------------------------------------------
REM Service mode. secureDataDir takes ownership of %ProgramData%\SyncVault and
REM rewrites its DACL via icacls; assertTrustedDataDir refuses to start when an
REM existing directory is owned by neither SYSTEM nor Administrators. Neither
REM had ever run on real Windows — they were pinned by argument assertions only.
REM ---------------------------------------------------------------------------
REM ---------------------------------------------------------------------------
REM THE SERVICE NAME IS `syncvault.exe`, NOT `SyncVault`.
REM winsw uses its <id> element as the SCM service name and <name> only as the
REM DISPLAY name; node-windows fills <id> from `id + '.exe'`. `sc` and
REM Win32_Service take the SERVICE name, `net start` accepts either. An earlier
REM version of this harness asked `sc query SyncVault` and `Win32_Service
REM Name='SyncVault'` — both silently returned nothing for a service that was
REM registered and running, so every STATE and identity line came back empty and
REM the run looked like a failed install. Ask about SVCKEY below, never SVCNAME.
set "SVCNAME=SyncVault"
set "SVCKEY=syncvault.exe"
set "DATADIR=C:\ProgramData\SyncVault"
set "DAEMONDIR=!APPDIR!resources\daemon"

>> "%RES%" echo [7/9] Service install (from a genuinely clean slate) ...
REM The GUI from step 5 is still listening on 7432 and the service binds the
REM SAME port. Leave it running and the service can never come up — and the
REM failure would look like a service defect. Close it first.
taskkill /F /IM SyncVault.exe >nul 2>&1
timeout /t 5 /nobreak >nul
REM A service left registered by an earlier boot made `service install` report
REM "Service with id 'syncvault.exe' already exists" and exit 1, so the install
REM path was never actually tested. Delete it by its REAL name.
sc stop "%SVCKEY%" >nul 2>&1
timeout /t 5 /nobreak >nul
sc delete "%SVCKEY%" >nul 2>&1
timeout /t 3 /nobreak >nul
sc query "%SVCKEY%" >nul 2>&1
if errorlevel 1 ( >> "%RES%" echo   pre-existing service: removed ) else ( >> "%RES%" echo   WARN: service still registered before install )
REM Also wipe the data dir: step 9 deliberately corrupts its ownership, so a
REM leftover would make step 8 measure the PREVIOUS run.
takeown /F "%DATADIR%" /R /D Y >nul 2>&1
icacls "%DATADIR%" /grant "%USERNAME%":F /T /C /Q >nul 2>&1
rmdir /S /Q "%DATADIR%" >nul 2>&1
if exist "%DATADIR%" ( >> "%RES%" echo   WARN: could not remove %DATADIR% ) else ( >> "%RES%" echo   data dir: clean )

set "SHIM=!APPDIR!syncvault.cmd"
set "CLI=!APPDIR!resources\app.asar\node_modules\@syncvault\service\dist\cli\cli.js"
if exist "!SHIM!" (
  >> "%RES%" echo   SHIM=!SHIM!
  set "SVCMD="!SHIM!""
) else (
  >> "%RES%" echo   SHIM=MISSING at !SHIM! ^(defect 3 regressed^) — falling back to the in-asar CLI
  set "ELECTRON_RUN_AS_NODE=1"
  set "SVCMD="!APP!" "!CLI!""
)
REM `call` is load-bearing: invoking a .cmd from a .bat WITHOUT it transfers
REM control and never returns, so the later steps would silently never run.
call !SVCMD! --help >nul 2>&1
if errorlevel 1 (
  >> "%RES%" echo   CLI not runnable ^(exit !errorlevel!^) — listing candidates ...
  powershell -NoProfile -Command "Get-ChildItem -Recurse -Filter cli.js '!APPDIR!resources' -ErrorAction SilentlyContinue | Select-Object -First 5 -ExpandProperty FullName" >> "%RES%" 2>&1
  goto :done
)
call !SVCMD! service install >> "%RES%" 2>&1
>> "%RES%" echo   cli exit=!errorlevel!
timeout /t 25 /nobreak >nul
>> "%RES%" echo   --- what the SCM really has ---
>> "%RES%" echo   sc getkeyname "%SVCNAME%" ^(display name -^> service name^):
sc getkeyname "%SVCNAME%" >> "%RES%" 2>&1
sc query "%SVCKEY%" | findstr /C:"STATE" >> "%RES%" 2>&1
sc qc "%SVCKEY%" | findstr /C:"SERVICE_START_NAME" /C:"BINARY_PATH_NAME" /C:"START_TYPE" >> "%RES%" 2>&1
powershell -NoProfile -Command "$d='!DAEMONDIR!'; if(Test-Path $d){ '  DAEMONDIR=' + $d; Get-ChildItem $d | ForEach-Object { '    ' + $_.Name + ' ' + $_.Length } } else { '  DAEMONDIR=NOT_CREATED' }" >> "%RES%" 2>&1

>> "%RES%" echo [8/9] Happy path: start the service against a data dir it creates itself ...
REM Clear the winsw logs FIRST. They rotate and are never truncated, so an
REM error from an earlier boot reads exactly like an error from this start —
REM which is how a stale SQLITE_CANTOPEN was nearly attributed to a run that
REM had in fact succeeded. Anything below this line belongs to THIS start.
del /Q "!DAEMONDIR!\*.out.log" >nul 2>&1
del /Q "!DAEMONDIR!\*.err.log" >nul 2>&1
del /Q "!DAEMONDIR!\*.wrapper.log" >nul 2>&1
sc start "%SVCKEY%" >> "%RES%" 2>&1
>> "%RES%" echo   sc start exit=!errorlevel!
timeout /t 25 /nobreak >nul
call :dumpstate "after first start"

>> "%RES%" echo [9/9] Refusal path: hand the running service a foreign-owned data dir ...
REM The L2 attack: a standard user pre-creates the directory (C:\ProgramData
REM grants CREATOR OWNER full control) and plants a database whose `workflows`
REM rows carry `delete` steps. assertTrustedDataDir must refuse to adopt it —
REM the expected evidence is DATA_DIR_UNTRUSTED in the daemon stderr, NOT a
REM successful start.
sc stop "%SVCKEY%" >> "%RES%" 2>&1
timeout /t 12 /nobreak >nul
if not exist "%DATADIR%" (
  >> "%RES%" echo   SKIPPED: %DATADIR% does not exist — step 8 never created it
  goto :done
)
>> "%RES%" echo   giving ownership to %USERNAME% ^(neither SYSTEM nor Administrators^) ...
icacls "%DATADIR%" /setowner "%USERNAME%" /T /C /Q >> "%RES%" 2>&1
powershell -NoProfile -Command "$a=Get-Acl '%DATADIR%'; '  ownerSid now=' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value" >> "%RES%" 2>&1
del /Q "!DAEMONDIR!\*.out.log" >nul 2>&1
del /Q "!DAEMONDIR!\*.err.log" >nul 2>&1
sc start "%SVCKEY%" >> "%RES%" 2>&1
>> "%RES%" echo   sc start exit=!errorlevel! ^(a REFUSAL is the pass here^)
timeout /t 25 /nobreak >nul
call :dumpstate "after foreign-owned start"
goto :done

REM ---------------------------------------------------------------------------
REM :dumpstate — everything needed to attribute a failure to a specific start.
REM ---------------------------------------------------------------------------
:dumpstate
>> "%RES%" echo   --- state: %~1 ---
sc query "%SVCKEY%" | findstr /C:"STATE" >> "%RES%" 2>&1
powershell -NoProfile -Command "$s=Get-CimInstance Win32_Service -Filter \"Name='%SVCKEY%'\" -ErrorAction SilentlyContinue; if($s){ '  StartName=' + $s.StartName; '  State=' + $s.State; '  ProcessId=' + $s.ProcessId; if($s.ProcessId -gt 0){ $p=Get-CimInstance Win32_Process -Filter (\"ProcessId=\" + $s.ProcessId) -ErrorAction SilentlyContinue; if($p){ $o=Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue; '  RunningAs=' + $o.Domain + '\' + $o.User } } } else { '  (service not registered under %SVCKEY%)' }" >> "%RES%" 2>&1
>> "%RES%" echo   --- data dir ---
powershell -NoProfile -Command "$p='%DATADIR%'; if(-not (Test-Path $p)){ '  MISSING'; exit }; '  EXISTS'; $a=Get-Acl $p; '  ownerSid=' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; '  inheritanceProtected=' + $a.AreAccessRulesProtected; foreach($r in $a.Access){ '  ace: ' + $r.IdentityReference + ' = ' + $r.FileSystemRights }; Get-ChildItem $p | ForEach-Object { '  child: ' + $_.Name + ' ' + $_.Length }" >> "%RES%" 2>&1
>> "%RES%" echo   --- service Winston log ^(%DATADIR%\logs^) ---
powershell -NoProfile -Command "$d=Join-Path '%DATADIR%' 'logs'; if(Test-Path $d){ Get-ChildItem $d -Filter '*.log' | ForEach-Object { '  == ' + $_.Name; Get-Content $_.FullName -Encoding UTF8 -Tail 20 } } else { '  (no logs directory — the service never got past mkdir)' }" >> "%RES%" 2>&1
>> "%RES%" echo   --- daemon stdout ^(cleared before this start^) ---
powershell -NoProfile -Command "$l=Get-ChildItem '!DAEMONDIR!' -Filter '*.out.log' -ErrorAction SilentlyContinue; if($l){ foreach($f in $l){ '  == ' + $f.Name; Get-Content $f.FullName -Encoding UTF8 -Tail 25 } } else { '  (empty)' }" >> "%RES%" 2>&1
>> "%RES%" echo   --- daemon stderr ^(cleared before this start^) ---
powershell -NoProfile -Command "$l=Get-ChildItem '!DAEMONDIR!' -Filter '*.err.log' -ErrorAction SilentlyContinue; if($l){ foreach($f in $l){ '  == ' + $f.Name; Get-Content $f.FullName -Encoding UTF8 -Tail 30 } } else { '  (empty)' }" >> "%RES%" 2>&1
>> "%RES%" echo   --- does the service answer on 7432? ---
for /f %%c in ('curl -s -o nul -w "%%{http_code}" http://127.0.0.1:7432/health') do >> "%RES%" echo   HEALTH_HTTP=%%c
goto :eof

:done
>> "%RES%" echo.
>> "%RES%" echo End: %date% %time%
>> "%RES%" echo TEST_COMPLETE
endlocal
