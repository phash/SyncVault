@echo off
REM dockur /oem: runs ONCE, as Administrator, after Windows OOBE.
REM
REM It does NOT re-run when the VM boots into an existing install — confirmed the
REM hard way: a restart with an updated script produced no result for an hour.
REM So this only drops a launcher into the all-users Startup folder; the launcher
REM re-pulls the REAL test from the share on EVERY boot. Same pattern as
REM .win-build, which needed it for the same reason. Iterate with:
REM   edit .win-test/run-test.bat  ->  docker compose -f .win-test/docker-compose.yml restart
set "STARTUP=C:\ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp"
> "%STARTUP%\syncvault-test.bat" echo @echo off
>> "%STARTUP%\syncvault-test.bat" echo call "\\host.lan\Data\run-test.bat"
REM Run it now too, so the first boot does not need an extra restart.
call "\\host.lan\Data\run-test.bat"
