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
REM Start from a clean slate: a data dir left behind by a previous run (with the
REM ownership step 9 deliberately breaks) would make step 8 measure the PREVIOUS
REM run's state and mask the happy path entirely.
>> "%RES%" echo   removing any leftover C:\ProgramData\SyncVault from an earlier run ...
sc stop SyncVault >nul 2>&1
timeout /t 3 /nobreak >nul
takeown /F "C:\ProgramData\SyncVault" /R /D Y >nul 2>&1
icacls "C:\ProgramData\SyncVault" /grant "%USERNAME%":F /T /C /Q >nul 2>&1
rmdir /S /Q "C:\ProgramData\SyncVault" >nul 2>&1
if exist "C:\ProgramData\SyncVault" ( >> "%RES%" echo   WARN: could not remove it ) else ( >> "%RES%" echo   clean )
>> "%RES%" echo [7/9] Service mode: install the Windows Service ...
REM Defect 3: the installer now ships `syncvault.cmd` in the install ROOT — the
REM invocation the docs describe. Test THAT, not an internal path no user could
REM ever type. The shim sets ELECTRON_RUN_AS_NODE itself and points at the CLI
REM inside app.asar (@syncvault/service is deliberately NOT unpacked; Electron
REM reads the archive fine in Node mode).
set "SHIM=!APPDIR!syncvault.cmd"
set "CLI=!APPDIR!resources\app.asar\node_modules\@syncvault\service\dist\cli\cli.js"
set "ASARDIR=!APPDIR!resources"
if exist "!SHIM!" (
  >> "%RES%" echo   SHIM=!SHIM!
  set "SVCMD="!SHIM!""
) else (
  >> "%RES%" echo   SHIM=MISSING at !SHIM! ^(defect 3 regressed^) — falling back to the in-asar CLI
  set "ELECTRON_RUN_AS_NODE=1"
  set "SVCMD="!APP!" "!CLI!""
)
REM `if not exist` cannot see inside an asar archive — probe by asking the CLI
REM for its own help instead, and list what IS unpacked if that fails.
REM `call` is load-bearing: invoking a .cmd from a .bat WITHOUT it transfers
REM control and never returns, so steps 8 and 9 would silently never run.
call !SVCMD! --help >nul 2>&1
if errorlevel 1 (
  >> "%RES%" echo   CLI not runnable ^(exit !errorlevel!^) — listing candidates ...
  powershell -NoProfile -Command "Get-ChildItem -Recurse -Filter cli.js '!ASARDIR!' -ErrorAction SilentlyContinue | Select-Object -First 5 -ExpandProperty FullName" >> "%RES%" 2>&1
  "!APP!" -e "console.log(require('module').globalPaths.join(';'))" >> "%RES%" 2>&1
  goto :done
)
call !SVCMD! service install >> "%RES%" 2>&1
>> "%RES%" echo   cli exit=!errorlevel!
timeout /t 30 /nobreak >nul
sc query SyncVault | findstr /C:"STATE" >> "%RES%" 2>&1
REM Defect 2: node-windows may no longer write beside the script (inside
REM app.asar). Its winsw wrapper, XML and logs belong in <install>\resources\daemon.
powershell -NoProfile -Command "$d=Join-Path '!APPDIR!' 'resources\daemon'; if(Test-Path $d){ '  DAEMONDIR=' + $d; Get-ChildItem $d | ForEach-Object { '    ' + $_.Name + ' ' + $_.Length } } else { '  DAEMONDIR=NOT_CREATED' }" >> "%RES%" 2>&1

>> "%RES%" echo [8/9] Data-dir hardening: owner + DACL after the service created it ...
powershell -NoProfile -Command "$p='C:\ProgramData\SyncVault'; if(-not (Test-Path $p)){'  DATADIR=NOT_CREATED'; exit}; '  DATADIR=CREATED'; $a=Get-Acl $p; '  owner=' + $a.Owner; '  ownerSid=' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; '  inheritanceProtected=' + $a.AreAccessRulesProtected; foreach($r in $a.Access){ '  ace: ' + $r.IdentityReference + ' = ' + $r.FileSystemRights }; if(Test-Path (Join-Path $p 'syncvault.db')){'  DB_PRESENT=yes'}else{'  DB_PRESENT=no'}" >> "%RES%" 2>&1

>> "%RES%" echo [9/9] Refusal path: hand the SYSTEM service a foreign-owned data dir ...
REM This is the L2 attack: a user pre-creates the directory and plants a database
REM whose `workflows` rows carry `delete` steps. The service must refuse to adopt it.
net stop SyncVault >> "%RES%" 2>&1
timeout /t 8 /nobreak >nul
>> "%RES%" echo   giving ownership to %USERNAME% (neither SYSTEM nor Administrators) ...
REM Guarded on existence. Unguarded, a failed step 7 left the directory absent
REM and `icacls "C:\ProgramData\SyncVault" /setowner ... /T /C` walked
REM C:\ProgramData ITSELF, emitting a wall of "Access is denied". It changed
REM nothing — the denials prove that — but a harness must not reach that wide.
if exist "C:\ProgramData\SyncVault" (
  icacls "C:\ProgramData\SyncVault" /setowner "%USERNAME%" /T /C >> "%RES%" 2>&1
  powershell -NoProfile -Command "$a=Get-Acl 'C:\ProgramData\SyncVault'; '  ownerSid now=' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value" >> "%RES%" 2>&1
) else (
  >> "%RES%" echo   SKIPPED: C:\ProgramData\SyncVault does not exist ^(the service never created it^)
)
net start SyncVault >> "%RES%" 2>&1
>> "%RES%" echo   net start exit=!errorlevel!
timeout /t 20 /nobreak >nul
sc query SyncVault | findstr /C:"STATE" >> "%RES%" 2>&1
>> "%RES%" echo   --- data dir state AFTER the service ran ---
powershell -NoProfile -Command "$p='C:\ProgramData\SyncVault'; if(Test-Path $p){ '  EXISTS'; $a=Get-Acl $p; '  ownerSid=' + $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; '  inheritanceProtected=' + $a.AreAccessRulesProtected; foreach($r in $a.Access){ '  ace: ' + $r.IdentityReference + ' = ' + $r.FileSystemRights }; Get-ChildItem $p | ForEach-Object { '  child: ' + $_.Name } } else { '  STILL_MISSING' }" >> "%RES%" 2>&1
>> "%RES%" echo   --- daemon out.log (secureDataDir warnings land here) ---
powershell -NoProfile -Command "$l=Get-ChildItem -Recurse -ErrorAction SilentlyContinue -Filter '*.out.log' 'C:\Program Files\SyncVault'; if($l){ foreach($f in $l){ '  == ' + $f.FullName; Get-Content $f.FullName -Tail 25 } } else { '  (no out.log)' }" >> "%RES%" 2>&1
>> "%RES%" echo   --- service identity ---
powershell -NoProfile -Command "$s=Get-CimInstance Win32_Service -Filter \"Name='SyncVault'\" -ErrorAction SilentlyContinue; if($s){ '  StartName=' + $s.StartName; '  State=' + $s.State; '  PathName=' + $s.PathName } else { '  (service not registered)' }" >> "%RES%" 2>&1
>> "%RES%" echo   --- daemon stderr (the refusal should be here) ---
powershell -NoProfile -Command "$logs=Get-ChildItem -Recurse -ErrorAction SilentlyContinue -Filter '*.err.log' 'C:\Program Files\SyncVault'; if($logs){ foreach($l in $logs){ '  == ' + $l.FullName; Get-Content $l.FullName -Tail 12 } } else { '  (no *.err.log found)' }" >> "%RES%" 2>&1

:done
>> "%RES%" echo.
>> "%RES%" echo End: %date% %time%
>> "%RES%" echo TEST_COMPLETE
endlocal
