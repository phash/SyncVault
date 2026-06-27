@echo off
setlocal EnableDelayedExpansion
REM dockur /oem: runs ONCE as Administrator after Windows OOBE.
REM Installs the build toolchain, registers build.bat for auto-run on every
REM (auto-login) boot, then reboots so the build runs with a clean PATH.
set "SHARE=\\host.lan\Data"
set "LOG=%SHARE%\setup-log.txt"
set "STARTUP=C:\ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp"

> "%LOG%" echo ===== SyncVault build-VM toolchain setup =====
>> "%LOG%" echo Start: %date% %time%

>> "%LOG%" echo [1/5] Install Chocolatey ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "[System.Net.ServicePointManager]::SecurityProtocol=[System.Net.ServicePointManager]::SecurityProtocol -bor 3072; iex ((New-Object System.Net.WebClient).DownloadString('https://community.chocolatey.org/install.ps1'))" >> "%LOG%" 2>&1
set "CHOCO=C:\ProgramData\chocolatey\bin\choco.exe"
if not exist "%CHOCO%" ( >> "%LOG%" echo ERROR: chocolatey install failed & goto :fail )

>> "%LOG%" echo [2/5] Install Node.js + Python + Git ...
"%CHOCO%" install -y --no-progress nodejs python git >> "%LOG%" 2>&1
if errorlevel 1 ( >> "%LOG%" echo ERROR: node/python/git install failed & goto :fail )

>> "%LOG%" echo [3/5] Install Visual Studio 2022 Build Tools + C++ workload (large, slow) ...
"%CHOCO%" install -y --no-progress visualstudio2022buildtools visualstudio2022-workload-vctools >> "%LOG%" 2>&1
if errorlevel 1 ( >> "%LOG%" echo WARN: VS Build Tools install returned non-zero — @electron/rebuild may still use prebuilds >> "%LOG%" )

>> "%LOG%" echo [4/5] Register Startup launcher (pulls build.bat fresh from share each boot) ...
if not exist "%STARTUP%" mkdir "%STARTUP%"
> "%STARTUP%\sv-build-launcher.cmd" echo @echo off
>> "%STARTUP%\sv-build-launcher.cmd" echo copy /Y "\\host.lan\Data\build.bat" "C:\build.bat" ^>nul
>> "%STARTUP%\sv-build-launcher.cmd" echo call "C:\build.bat"
if not exist "%STARTUP%\sv-build-launcher.cmd" ( >> "%LOG%" echo ERROR: could not write launcher & goto :fail )

>> "%LOG%" echo [5/5] Toolchain ready. Rebooting so build runs with refreshed PATH ...
>> "%LOG%" echo End: %date% %time%
>> "%LOG%" echo SETUP_RESULT=OK
shutdown /r /t 15 /c "SyncVault build toolchain ready - rebooting to build"
goto :eof

:fail
>> "%LOG%" echo SETUP_RESULT=FAILED
>> "%LOG%" echo End: %date% %time%
endlocal
