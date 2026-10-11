# Installer "cannot be closed" dialog probe - release gate next to
# upgrade-test.bat. Runs in the .win-test VM from the Startup launcher
# (interactive session); results go to \\host.lan\Data\blockers-result.txt.
#   1. clean slate, silent install of the build under test (embedded mode)
#   2. blockers: copies of PING.EXE under $INSTDIR, respawned every 200 ms
#   3. the setup again, NOT silent, driven with Win32 messages:
#      run A: ONE blocker - before 0.10.3 electron-builder's FIND_PROCESS
#             missed a single process (PS 5.1: one CimInstance has no Count).
#             The dialog must name it; blocker stopped; Retry -> installs.
#      run B: TWO blockers; dialog; Cancel -> installer quits, install intact
#      run C: a process OUTSIDE $INSTDIR holds resources\app.asar open
#             without delete sharing (0.10.2 in the field: electron-builder's
#             own "cannot be closed", no list, then "Failed to uninstall old
#             application files: 2"). Our dialog must name the file and point
#             to resmon; holder stopped; Retry -> installs.
# Run: copy the setup into .win-test/share/, copy this file there, and use
#   @echo off
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\\host.lan\Data\probe-blockers.ps1" <nul
# (CRLF) as share/run-test.bat. Keep this file ASCII: Windows PowerShell 5.1
# reads a BOM-less script as ANSI.
$ErrorActionPreference = 'Continue'
$share = '\\host.lan\Data'
$res = Join-Path $share 'blockers-result.txt'
$appDir = 'C:\Program Files\SyncVault'
$app = Join-Path $appDir 'SyncVault.exe'
$blk = Join-Path $appDir 'sv-blocker.exe'
$svcKey = 'syncvault.exe'

function Log([string]$m) { Add-Content -LiteralPath $res -Value $m -Encoding UTF8 }
Set-Content -LiteralPath $res -Value '===== installer blocker dialog probe =====' -Encoding UTF8
Log ("Start: " + (Get-Date -Format o))
$fails = 0
function Check([bool]$ok, [string]$name, [string]$detail) {
  if ($ok) { Log "  PASS ${name}: $detail" } else { Log "  FAIL ${name}: $detail"; $script:fails++ }
}

$setupSrc = Get-ChildItem -LiteralPath $share -Filter 'SyncVault Setup *.exe' | Select-Object -First 1
if (-not $setupSrc) { Log 'ERROR: no installer in the share'; Log 'BLOCKERS_VERDICT=FAIL'; Log 'TEST_COMPLETE'; exit 1 }
$setup = Join-Path $env:TEMP 'sv-probe-setup.exe'
Copy-Item -LiteralPath $setupSrc.FullName -Destination $setup -Force
Log "SETUP=$($setupSrc.Name)"
$lua = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue).EnableLUA
Log "EnableLUA=$lua user=$env:USERNAME"

# --- 1. clean slate + silent install ---------------------------------------
Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
& sc.exe stop $svcKey *> $null
Start-Sleep 5
& sc.exe delete $svcKey *> $null
$uninst = Join-Path $appDir 'Uninstall SyncVault.exe'
if (Test-Path -LiteralPath $uninst) {
  $u = Start-Process -FilePath $uninst -ArgumentList '/S' -PassThru
  $null = $u.WaitForExit(180000)
  Start-Sleep 30
}
Remove-Item -LiteralPath $appDir -Recurse -Force -ErrorAction SilentlyContinue
$p = Start-Process -FilePath $setup -ArgumentList '/S' -PassThru
$null = $p.Handle
$done = $p.WaitForExit(300000)
Log "[1] silent install done=$done exit=$($p.ExitCode)"
Start-Sleep 5
Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
Check (Test-Path -LiteralPath $app) 'SilentInstall' "SyncVault.exe present=$((Test-Path -LiteralPath $app))"
# A file the setup knows nothing about: an update that really ran moves it
# away with the old install; a cancelled one leaves it.
function Set-Marker([string]$name) {
  $m = Join-Path $appDir "resources\$name"
  Set-Content -LiteralPath $m -Value 'probe' -Encoding ASCII
  return $m
}

# --- 2. the respawning blocker ---------------------------------------------
Copy-Item -LiteralPath "$env:SystemRoot\System32\PING.EXE" -Destination $blk -Force
$loopPs = Join-Path $env:TEMP 'sv-probe-respawn.ps1'
function Start-Blocker([int]$count) {
  @"
while (`$true) {
  `$n = @(Get-Process -Name 'sv-blocker' -ErrorAction SilentlyContinue).Count
  for (`$i = `$n; `$i -lt $count; `$i++) {
    Start-Process -FilePath '$blk' -ArgumentList '-n','900','127.0.0.1' -WindowStyle Hidden
  }
  Start-Sleep -Milliseconds 200
}
"@ | Set-Content -LiteralPath $loopPs -Encoding ASCII
  $l = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $loopPs -PassThru
  # PowerShell needs seconds to start in the VM: wait for the blockers.
  $until = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $until -and @(Get-Process -Name 'sv-blocker' -ErrorAction SilentlyContinue).Count -lt $count) { Start-Sleep -Milliseconds 500 }
  return $l
}
function Stop-Blocker($l) {
  if ($l) { Stop-Process -Id $l.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep 1
  Get-Process -Name 'sv-blocker' -ErrorAction SilentlyContinue | Stop-Process -Force
}

# --- 3. Win32 dialog driving ----------------------------------------------
# UI Automation saw no buttons in the NSIS windows (first run: every window
# came back empty, the wizard sat on its licence page). NSIS pages and
# message boxes are plain Win32 dialogs: enumerate them, read control texts,
# and press a button by posting WM_COMMAND with its control id.
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class SvWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static string Text(IntPtr h) {
    int n = GetWindowTextLength(h);
    var sb = new StringBuilder(n + 2);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }
  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static List<IntPtr> Dialogs() {
    var r = new List<IntPtr>();
    EnumWindows((h, l) => { if (IsWindowVisible(h) && Cls(h) == "#32770") r.Add(h); return true; }, IntPtr.Zero);
    return r;
  }
  public static List<IntPtr> Children(IntPtr p) {
    var r = new List<IntPtr>();
    EnumChildWindows(p, (h, l) => { r.Add(h); return true; }, IntPtr.Zero);
    return r;
  }
}
"@

$WM_COMMAND = 0x0111
$BM_GETCHECK = 0x00F0
$BM_SETCHECK = 0x00F1
function Get-Buttons([IntPtr]$w) {
  return @([SvWin]::Children($w) | Where-Object { [SvWin]::Cls($_) -eq 'Button' })
}
function Get-Button([IntPtr]$w, [int]$id) {
  return Get-Buttons $w | Where-Object { [SvWin]::GetDlgCtrlID($_) -eq $id } | Select-Object -First 1
}
function Get-Texts([IntPtr]$w) {
  return @([SvWin]::Children($w) | Where-Object { [SvWin]::Cls($_) -eq 'Static' } | ForEach-Object { [SvWin]::Text($_) } | Where-Object { $_ })
}
function Press([IntPtr]$w, [int]$id) {
  $b = Get-Button $w $id
  if (-not $b) { return $false }
  if (-not ([SvWin]::IsWindowVisible($b) -and [SvWin]::IsWindowEnabled($b))) { return $false }
  # Posted, not sent: a button that opens a modal box must not block us.
  return [SvWin]::PostMessage($w, $WM_COMMAND, [IntPtr]$id, $b)
}
function Shot([IntPtr]$w, [string]$name) {
  try {
    $r = New-Object SvWin+RECT
    $null = [SvWin]::GetWindowRect($w, [ref]$r)
    $bmp = New-Object System.Drawing.Bitmap(($r.R - $r.L), ($r.B - $r.T))
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size)
    $bmp.Save((Join-Path $share $name), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
  } catch { Log "  (screenshot failed: $($_.Exception.Message))" }
}

# Drives one interactive setup run. $onBlockerDialog decides what to do with
# the "cannot be closed" dialog: 'retry' (stop the blocker first) or 'cancel'.
function Invoke-Setup([string]$tag, [string]$onBlockerDialog, $loop) {
  $sp = Start-Process -FilePath $setup -PassThru
  $null = $sp.Handle
  $deadline = (Get-Date).AddMinutes(8)
  $seen = @{ blocker = $false; text = ''; finished = $false; boxes = @{} }
  $lastLabel = ''
  $lastBc = -1
  while ((Get-Date) -lt $deadline -and -not $sp.HasExited) {
    $bc = @(Get-Process -Name 'sv-blocker' -ErrorAction SilentlyContinue).Count
    if ($bc -ne $lastBc) { Log "  [$tag] $(Get-Date -Format HH:mm:ss.fff) sv-blocker running: $bc"; $lastBc = $bc }
    foreach ($w in [SvWin]::Dialogs()) {
      if ([SvWin]::Text($w) -notmatch 'SyncVault') { continue }
      $ids = @(Get-Buttons $w | ForEach-Object { [SvWin]::GetDlgCtrlID($_) })
      if ($ids -contains 3) {
        # The wizard: I Agree / Next / Install / Finish (control id 1).
        $btn1 = Get-Button $w 1
        if ($btn1 -and [SvWin]::IsWindowVisible($btn1) -and [SvWin]::IsWindowEnabled($btn1)) {
          $label = [SvWin]::Text($btn1)
          if ($label -match 'Fertig|Finish') {
            # Do not launch the app afterwards: untick every ticked checkbox.
            foreach ($cb in Get-Buttons $w) {
              if ([SvWin]::GetDlgCtrlID($cb) -in 1, 2, 3) { continue }
              # The checkbox sits on the inner page dialog; MUI reads its
              # state with BM_GETCHECK when the page is left.
              if ([SvWin]::SendMessage($cb, $BM_GETCHECK, [IntPtr]::Zero, [IntPtr]::Zero) -eq [IntPtr]1) {
                $null = [SvWin]::SendMessage($cb, $BM_SETCHECK, [IntPtr]::Zero, [IntPtr]::Zero)
                Log "  [$tag] unticked '$([SvWin]::Text($cb))'"
              }
            }
            Start-Sleep 1
            $seen.finished = $true
          }
          if ($label -ne $lastLabel) { Log "  [$tag] $(Get-Date -Format HH:mm:ss.fff) wizard: press '$label'"; $lastLabel = $label }
          $null = Press $w 1
          Start-Sleep 2
        }
        continue
      }
      if ($ids.Count -eq 0) { continue }
      # A message box.
      $text = (Get-Texts $w) -join ' | '
      $key = "$($ids -join ',')|$text"
      if (-not $seen.boxes.ContainsKey($key)) { Log "  [$tag] message box (buttons $($ids -join ',')): $text"; $seen.boxes[$key] = 1 }
      if ($ids -contains 4) {
        $seen.blocker = $true
        $seen.text = $text
        Shot $w "blockers-$tag.png"
        if ($onBlockerDialog -eq 'retry') {
          Stop-Blocker $loop
          Start-Sleep 2
          $null = Press $w 4
        } else {
          $null = Press $w 2
        }
      } elseif ($ids -contains 1) {
        $null = Press $w 1
      } else {
        $null = Press $w 2
      }
      Start-Sleep 2
    }
    Start-Sleep -Milliseconds 700
  }
  if (-not $sp.HasExited) {
    Log "  [$tag] TIMEOUT - setup still running; killing it"
    & taskkill.exe /F /T /PID $sp.Id | Out-Null
  }
  $null = $sp.WaitForExit(10000)
  $seen.exit = $sp.ExitCode
  Log "  [$tag] setup exit=$($sp.ExitCode)"
  return $seen
}

Log '[A] interactive setup with ONE respawning blocker; Retry after stopping it'
$markA = Set-Marker 'sv-probe-marker-A.txt'
$loop = Start-Blocker 1
$running = @(Get-Process -Name 'sv-blocker' -ErrorAction SilentlyContinue).Count
Log "  blocker processes running: $running"
$a = Invoke-Setup 'A' 'retry' $loop
Stop-Blocker $loop
Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
Check $a.blocker 'A-DialogShown' 'the cannot-be-closed dialog appeared'
Check ($a.text -match 'Still running') 'A-DialogHeading' "text: $($a.text)"
Check ($a.text -match 'sv-blocker\.exe \(PID \d+, [^)]+\) - C:\\Program Files\\SyncVault\\sv-blocker\.exe') 'A-NamesBlocker' 'names the blocker with PID, owner and path'
Check $a.finished 'A-RetryCompletes' 'after Retry the setup reached its finish page'
Check ((Test-Path -LiteralPath $app) -and -not (Test-Path -LiteralPath $markA)) 'A-Installed' "reinstalled after retry (marker gone=$(-not (Test-Path -LiteralPath $markA)))"

Log '[B] interactive setup with TWO blockers; Cancel'
if (-not (Test-Path -LiteralPath $blk)) { Copy-Item -LiteralPath "$env:SystemRoot\System32\PING.EXE" -Destination $blk -Force }
$markB = Set-Marker 'sv-probe-marker-B.txt'
$loop = Start-Blocker 2
$b = Invoke-Setup 'B' 'cancel' $loop
Stop-Blocker $loop
Check $b.blocker 'B-DialogShown' 'the cannot-be-closed dialog appeared again'
Check ($b.text -match 'sv-blocker\.exe') 'B-NamesBlocker' 'names the blocker on a second run'
Check (-not $b.finished) 'B-CancelQuits' "setup quit without finishing (exit $($b.exit))"
Check ((Test-Path -LiteralPath $app) -and (Test-Path -LiteralPath $markB)) 'B-InstallIntact' 'SyncVault.exe and the marker still there after Cancel'
Remove-Item -LiteralPath $markB -Force -ErrorAction SilentlyContinue

Log '[C] a process outside the install folder holds resources\app.asar; Retry after releasing it'
$markC = Set-Marker 'sv-probe-marker-C.txt'
$asar = Join-Path $appDir 'resources\app.asar'
$holdPs = Join-Path $env:TEMP 'sv-probe-hold.ps1'
@"
`$f = [System.IO.File]::Open('$asar', 'Open', 'Read', 'Read')
Start-Sleep -Seconds 900
"@ | Set-Content -LiteralPath $holdPs -Encoding ASCII
$hold = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $holdPs -PassThru
Start-Sleep 5
$c = Invoke-Setup 'C' 'retry' $hold
Stop-Process -Id $hold.Id -Force -ErrorAction SilentlyContinue
Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
Check $c.blocker 'C-DialogShown' 'a Retry/Cancel dialog appeared for the held file'
Check ($c.text -match 'resources\\app\.asar') 'C-NamesFile' "text: $($c.text)"
Check ($c.text -match 'resmon') 'C-PointsToResmon' 'tells how to find the holder'
Check (-not ($c.text -match 'cannot be closed')) 'C-NotTheStockBox' 'our dialog, not electron-builder''s uninstall loop'
Check $c.finished 'C-RetryCompletes' 'after Retry the setup reached its finish page'
Check ((Test-Path -LiteralPath $app) -and -not (Test-Path -LiteralPath $markC)) 'C-Installed' "reinstalled after retry (marker gone=$(-not (Test-Path -LiteralPath $markC)))"

# --- cleanup ----------------------------------------------------------------
Remove-Item -LiteralPath $blk -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $uninst) {
  $u = Start-Process -FilePath $uninst -ArgumentList '/S' -PassThru
  $null = $u.WaitForExit(180000)
}
if ($fails -eq 0) { Log 'BLOCKERS_VERDICT=PASS' } else { Log "BLOCKERS_VERDICT=FAIL ($fails)" }
Log ("End: " + (Get-Date -Format o))
Log 'TEST_COMPLETE'
