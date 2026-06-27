@echo off
setlocal EnableDelayedExpansion
REM Runs on every (auto-login) boot from the all-users Startup folder.
REM Builds a SIGNED SyncVault Windows installer and copies it to the share.
REM Iterate: refresh .\share\src on the host, then `docker compose restart`.
set "SHARE=\\host.lan\Data"
set "LOG=%SHARE%\build-log.txt"
set "SRC=C:\b"
set "VER=0.8.1"

> "%LOG%" echo ===== SyncVault %VER% Windows build =====
>> "%LOG%" echo Start: %date% %time%

REM Deep node_modules paths exceed MAX_PATH without this.
reg add HKLM\SYSTEM\CurrentControlSet\Control\FileSystem /v LongPathsEnabled /t REG_DWORD /d 1 /f >nul 2>&1

>> "%LOG%" echo --- tool versions ---
for %%T in (node npm git python) do ( for /f "delims=" %%V in ('where %%T 2^>nul') do >> "%LOG%" echo   %%T: %%V )
REM `npm`/`npx` are .cmd batch files — they MUST be invoked with `call`, else
REM control transfers and never returns to this script.
call node -v >> "%LOG%" 2>&1
call npm -v >> "%LOG%" 2>&1

>> "%LOG%" echo [1/6] copy source from share ...
rmdir /S /Q "%SRC%" 2>nul
mkdir "%SRC%"
robocopy "%SHARE%\src" "%SRC%" /E /NFL /NDL /NJH /NJS /NP >> "%LOG%" 2>&1
if errorlevel 8 ( >> "%LOG%" echo ERROR: robocopy source failed & goto :fail )

copy /Y "%SHARE%\cert.pfx" C:\cert.pfx >nul
set "CSC_LINK=C:\cert.pfx"
set /p CSC_KEY_PASSWORD=<"%SHARE%\cert-pass.txt"
set "CSC_IDENTITY_AUTO_DISCOVERY=false"
REM Source is a git-archive extract (no .git) — keep husky from choking on install.
set "HUSKY=0"

cd /d "%SRC%"

>> "%LOG%" echo [2/6] npm install --legacy-peer-deps ...
call npm install --legacy-peer-deps >> "%LOG%" 2>&1
if errorlevel 1 ( >> "%LOG%" echo ERROR: npm install failed & goto :fail )

>> "%LOG%" echo [3/6] prep-wincodesign (pre-stage signtool cache) ...
call node packages\app\scripts\prep-wincodesign.mjs >> "%LOG%" 2>&1

>> "%LOG%" echo [4/6] build workspaces (tsc) ...
call npm run build --workspaces --if-present >> "%LOG%" 2>&1
if errorlevel 1 ( >> "%LOG%" echo ERROR: tsc build failed & goto :fail )

>> "%LOG%" echo [5/6] electron-builder dist (rebuilds native for Electron + signs) ...
cd /d "%SRC%\packages\app"
call npm run dist >> "%LOG%" 2>&1
if errorlevel 1 ( >> "%LOG%" echo ERROR: electron-builder dist failed & goto :fail )

>> "%LOG%" echo [6/6] collect artifacts + verify ...
if not exist "%SHARE%\out" mkdir "%SHARE%\out"
copy /Y "dist\installer\SyncVault Setup %VER%.exe" "%SHARE%\out\" >> "%LOG%" 2>&1
copy /Y "dist\installer\latest.yml" "%SHARE%\out\" >> "%LOG%" 2>&1
copy /Y "dist\installer\SyncVault-Portable-%VER%.exe" "%SHARE%\out\" >> "%LOG%" 2>&1

>> "%LOG%" echo --- native .node header check (PE-OK expected, NOT-PE = broken cross-build) ---
powershell -NoProfile -Command "$r=(Resolve-Path 'dist\installer\win-unpacked\resources\app.asar.unpacked' -ErrorAction SilentlyContinue); if($r){ Get-ChildItem -Recurse $r -Filter *.node | ForEach-Object { $b=[IO.File]::ReadAllBytes($_.FullName)[0..1]; ('  {0} {1}' -f $_.Name, $(if($b[0]-eq77 -and $b[1]-eq90){'PE-OK'}else{'NOT-PE!'})) } } else { '  (win-unpacked not found)' }" >> "%LOG%" 2>&1

>> "%LOG%" echo --- Authenticode subject (Status=UnknownError is EXPECTED: self-signed not trusted on this VM) ---
powershell -NoProfile -Command "$s=Get-AuthenticodeSignature 'dist\installer\SyncVault Setup %VER%.exe'; ('  Status={0} Subject={1}' -f $s.Status, $s.SignerCertificate.Subject)" >> "%LOG%" 2>&1

>> "%LOG%" echo BUILD_RESULT=SUCCESS
>> "%LOG%" echo End: %date% %time%
goto :end
:fail
>> "%LOG%" echo BUILD_RESULT=FAILED
>> "%LOG%" echo End: %date% %time%
:end
endlocal
