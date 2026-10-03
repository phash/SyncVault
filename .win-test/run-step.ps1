# Run one harness step with a hard timeout, so a hung installer or CLI shows
# up as a TIMEOUT line naming the stuck processes instead of an hour of
# silence. Used by upgrade-test.bat; copy it into ./share next to it.
param(
  [Parameter(Mandatory)] [string] $Label,
  [Parameter(Mandatory)] [int] $TimeoutSec,
  [Parameter(Mandatory)] [string] $File,
  [string] $Arguments = ''
)
$start = Get-Date
$out = Join-Path $env:TEMP 'sv-step.out'
$err = Join-Path $env:TEMP 'sv-step.err'
$p = if ($Arguments) {
  Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -NoNewWindow `
    -RedirectStandardOutput $out -RedirectStandardError $err
} else {
  Start-Process -FilePath $File -PassThru -NoNewWindow `
    -RedirectStandardOutput $out -RedirectStandardError $err
}
# Touch Handle now: without it .NET drops the exit code of a Start-Process
# child and ExitCode reads back empty.
$null = $p.Handle
$done = $p.WaitForExit($TimeoutSec * 1000)
$secs = [int]((Get-Date) - $start).TotalSeconds
if (Test-Path $out) { Get-Content $out -Tail 15 | ForEach-Object { "    | $_" } }
if (Test-Path $err) { Get-Content $err -Tail 15 | ForEach-Object { "    ! $_" } }
if ($done) {
  "  STEP '$Label' exit=$($p.ExitCode) after ${secs}s"
} else {
  "  STEP '$Label' TIMEOUT after ${secs}s - processes still alive:"
  Get-CimInstance Win32_Process |
    Where-Object { $_.Name -match 'SyncVault|sv-|Un_|Au_|syncvault|node|powershell|net|sc' -or ($_.ExecutablePath -like '*SyncVault*') } |
    ForEach-Object { "    pid=$($_.ProcessId) ppid=$($_.ParentProcessId) $($_.Name) :: $($_.CommandLine)" }
  & taskkill.exe /F /T /PID $p.Id | Out-Null
}
