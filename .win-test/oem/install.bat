@echo off
setlocal EnableDelayedExpansion
REM dockur /oem: runs as Administrator after Windows OOBE.
REM Silent-installs the REAL SyncVault Windows build, launches it, and proves
REM the native modules load (embedded server answers /health). Writes the
REM verdict to the shared folder (\\host.lan\Data\install-result.txt -> host).
set "RES=\\host.lan\Data\install-result.txt"
> "%RES%" echo ===== SyncVault 0.8.0 Windows install/run test =====
>> "%RES%" echo Start: %date% %time%
>> "%RES%" echo.

>> "%RES%" echo [1/5] Copy installer from share ...
copy /Y "\\host.lan\Data\SyncVault Setup 0.8.0.exe" "%TEMP%\SyncVaultSetup.exe" >nul
if not exist "%TEMP%\SyncVaultSetup.exe" ( >> "%RES%" echo ERROR: copy failed & goto :done )

>> "%RES%" echo [2/5] Silent install (NSIS /S, perMachine) ...
"%TEMP%\SyncVaultSetup.exe" /S
timeout /t 40 /nobreak >nul
set "APP=C:\Program Files\SyncVault\SyncVault.exe"
if not exist "!APP!" set "APP=%LOCALAPPDATA%\Programs\SyncVault\SyncVault.exe"
if not exist "!APP!" ( >> "%RES%" echo ERROR: SyncVault.exe not found after install & goto :done )
>> "%RES%" echo INSTALLED_EXE=!APP!
for %%F in ("!APP!") do >> "%RES%" echo EXE_SIZE=%%~zF

>> "%RES%" echo [3/5] Native-module header check (MZ=Windows PE OK, 7fELF=broken cross-build) ...
powershell -NoProfile -Command "$root='C:\Program Files\SyncVault\resources\app.asar.unpacked'; $fs=Get-ChildItem -Recurse -ErrorAction SilentlyContinue $root -Filter *.node; if(-not $fs){'  (no .node files found under '+$root+')'} else { foreach($f in $fs){ $b=[System.IO.File]::ReadAllBytes($f.FullName)[0..3]; $sig=[System.Text.Encoding]::ASCII.GetString($b); '  '+$f.Name+' magic=['+($b -join ',')+'] '+ $(if($b[0]-eq77 -and $b[1]-eq90){'PE/MZ OK'}elseif($b[1]-eq69 -and $b[2]-eq76 -and $b[3]-eq70){'ELF -> BROKEN'}else{'unknown'}) } }" >> "%RES%" 2>&1

>> "%RES%" echo [4/5] Launch app (embeds Fastify server on 127.0.0.1:7432) ...
start "" "!APP!"

>> "%RES%" echo [5/5] Poll http://127.0.0.1:7432/health (up to 3 min) ...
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
if "!HC!"=="200" ( >> "%RES%" echo VERDICT=PASS native modules loaded + embedded server up ) else ( >> "%RES%" echo VERDICT=FAIL server did not answer — check noVNC :8006 )

:done
>> "%RES%" echo.
>> "%RES%" echo End: %date% %time%
>> "%RES%" echo ===== DONE =====
endlocal
