# Update over an install whose OLD uninstaller refuses to run - the field
# case of 0.10.5 -> 0.10.8 and 0.10.8 -> 0.11.0 on a Windows Server 2019
# domain controller: electron-builder's uninstaller asked UAC_IsAdmin, got
# "no" in an elevated process and exited 1223 five times; the update died.
# The VM cannot make UAC_IsAdmin lie, so the installed uninstaller is replaced
# by a stub that exits 1223 and touches nothing (stub/uninstaller-1223.nsi).
#   base setup: \\host.lan\Data\upd-base\SyncVault Setup *.exe  (0.10.8)
#   new setup:  \\host.lan\Data\upd-new\SyncVault Setup *.exe
#   stub:       \\host.lan\Data\uninstaller-1223.exe
#   U4: stub + a folder in the install dir held as another process's current
#       directory -> the move aside fails -> setup exit 2, old install intact
#   U1: stub -> setup moves the old version aside, installs, deletes it
#   U2: new over new, real uninstaller -> the normal path, nothing moved
#   U3: stub + a leftover SyncVault.old-version -> cleared, then as U1
#   U5: stub, setup run INTERACTIVELY (dialogs driven by Win32 messages) ->
#       the pre-run (0.11.2) gets 1223 once, moves the old version aside, and
#       electron-builder's "cannot be closed" Retry/Cancel box never appears
# Since 0.11.2 the setup runs the old uninstaller itself (pre-run, end of
# customCheckAppRunning) before electron-builder's own five-attempt loop.
# Results: \\host.lan\Data\old-uninstaller-result.txt (OLDUNINST_VERDICT=).
# Run: share/run-test.bat (CRLF) =
#   @echo off
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\\host.lan\Data\probe-old-uninstaller.ps1" <nul
# Keep this file ASCII (Windows PowerShell 5.1 reads BOM-less files as ANSI).
$ErrorActionPreference = 'Continue'
$share = '\\host.lan\Data'
$res = Join-Path $share 'old-uninstaller-result.txt'
$appDir = 'C:\Program Files\SyncVault'
$oldDir = 'C:\Program Files\SyncVault.old-version'
$app = Join-Path $appDir 'SyncVault.exe'
$uninst = Join-Path $appDir 'Uninstall SyncVault.exe'
$setupLog = 'C:\Program Files\SyncVault.setup-log\setup.log'
$userData = Join-Path $env:APPDATA '@syncvault\app'

function Log([string]$m) { Add-Content -LiteralPath $res -Value $m -Encoding UTF8 }
Set-Content -LiteralPath $res -Value '===== old uninstaller refuses to run (exit 1223) =====' -Encoding UTF8
Log ("Start: " + (Get-Date -Format o))
$fails = 0
function Check([bool]$ok, [string]$name, [string]$detail) {
  if ($ok) { Log "  PASS ${name}: $detail" } else { Log "  FAIL ${name}: $detail"; $script:fails++ }
}
function Get-Setup([string]$sub) {
  $f = Get-ChildItem -LiteralPath (Join-Path $share $sub) -Filter 'SyncVault Setup *.exe' | Select-Object -First 1
  if (-not $f) { return $null }
  $dst = Join-Path $env:TEMP "sv-$sub.exe"
  Copy-Item -LiteralPath $f.FullName -Destination $dst -Force
  Log "$sub=$($f.Name)"
  return $dst
}
$baseSetup = Get-Setup 'upd-base'
$newSetup = Get-Setup 'upd-new'
$stubSrc = Join-Path $share 'uninstaller-1223.exe'
if (-not $baseSetup -or -not $newSetup -or -not (Test-Path -LiteralPath $stubSrc)) {
  Log 'ERROR: setups or stub missing'; Log 'OLDUNINST_VERDICT=FAIL'; Log 'TEST_COMPLETE'; exit 1
}
$stubHash = (Get-FileHash -LiteralPath $stubSrc).Hash
$baseVer = (Get-Item $baseSetup).VersionInfo.ProductVersion
$newVer = (Get-Item $newSetup).VersionInfo.ProductVersion
Log "user=$env:USERNAME baseVersion=$baseVer newVersion=$newVer"

function Get-AppVersion { if (Test-Path -LiteralPath $app) { return (Get-Item -LiteralPath $app).VersionInfo.ProductVersion } return '' }
function Read-SetupLog { if (Test-Path -LiteralPath $setupLog) { return (Get-Content -LiteralPath $setupLog -Raw) } return '' }
function Log-Length { if (Test-Path -LiteralPath $setupLog) { return (Get-Item -LiteralPath $setupLog).Length } return 0 }
function Get-UninstallVersion {
  $k = [Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine', 'Registry64').OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall')
  foreach ($n in $k.GetSubKeyNames()) {
    $s = $k.OpenSubKey($n)
    if ($s -and ([string]$s.GetValue('DisplayName')) -like 'SyncVault*') { return [string]$s.GetValue('DisplayVersion') }
  }
  return ''
}
function Plant-Stub {
  Copy-Item -LiteralPath $stubSrc -Destination $uninst -Force
  return ((Get-FileHash -LiteralPath $uninst).Hash -eq $stubHash)
}
function Run-Silent([string]$tag, [string]$setup) {
  $p = Start-Process -FilePath $setup -ArgumentList '/S' -PassThru
  $null = $p.Handle
  if (-not $p.WaitForExit(600000)) { Log "  [$tag] setup did not end within 10 min"; try { $p.Kill() } catch { }; return -1 }
  Start-Sleep 5
  Log "  [$tag] setup exit=$($p.ExitCode)"
  return $p.ExitCode
}
function Wait-Health([int]$sec) {
  $until = (Get-Date).AddSeconds($sec)
  while ((Get-Date) -lt $until) {
    try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 'http://127.0.0.1:7432/health'; if ($r.StatusCode -eq 200) { return $r.Content } } catch { }
    Start-Sleep 2
  }
  return ''
}
function Stop-App { Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep 3 }

# --- Win32 dialog driving (copied from probe-update-running.ps1 Invoke-Setup)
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
  public static string Text(IntPtr h) {
    int n = GetWindowTextLength(h);
    var sb = new StringBuilder(n + 2);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }
  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static List<IntPtr> Visible(string cls) {
    var r = new List<IntPtr>();
    EnumWindows((h, l) => { if (IsWindowVisible(h) && Cls(h) == cls) r.Add(h); return true; }, IntPtr.Zero);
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
function Get-Buttons([IntPtr]$w) { return @([SvWin]::Children($w) | Where-Object { [SvWin]::Cls($_) -eq 'Button' }) }
function Get-Button([IntPtr]$w, [int]$id) { return Get-Buttons $w | Where-Object { [SvWin]::GetDlgCtrlID($_) -eq $id } | Select-Object -First 1 }
function Get-Texts([IntPtr]$w) { return @([SvWin]::Children($w) | Where-Object { [SvWin]::Cls($_) -eq 'Static' } | ForEach-Object { [SvWin]::Text($_) } | Where-Object { $_ }) }
function Press([IntPtr]$w, [int]$id) {
  $b = Get-Button $w $id
  if (-not $b) { return $false }
  if (-not ([SvWin]::IsWindowVisible($b) -and [SvWin]::IsWindowEnabled($b))) { return $false }
  return [SvWin]::PostMessage($w, $WM_COMMAND, [IntPtr]$id, $b)
}
function Shot([string]$name) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
    $bmp.Save((Join-Path $share $name), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
  } catch { Log "  (screenshot failed: $($_.Exception.Message))" }
}
# Walks the wizard with "Next"/"Install"/"Finish" (button 1, run-app box
# unticked on the finish page) and records every other message box. A
# Retry/Cancel box (button 4) is cancelled at once: U5 asserts it never shows.
function Invoke-Setup([string]$tag, [string]$setup) {
  $sp = Start-Process -FilePath $setup -PassThru
  $null = $sp.Handle
  $deadline = (Get-Date).AddMinutes(8)
  $seen = @{ retryBox = $false; texts = @(); finished = $false; boxes = @{} }
  $lastLabel = ''
  $shots = 0
  while ((Get-Date) -lt $deadline -and -not $sp.HasExited) {
    foreach ($w in [SvWin]::Visible('#32770')) {
      if ([SvWin]::Text($w) -notmatch 'SyncVault') { continue }
      $ids = @(Get-Buttons $w | ForEach-Object { [SvWin]::GetDlgCtrlID($_) })
      if ($ids -contains 3) {
        $btn1 = Get-Button $w 1
        if ($btn1 -and [SvWin]::IsWindowVisible($btn1) -and [SvWin]::IsWindowEnabled($btn1)) {
          $label = [SvWin]::Text($btn1)
          if ($label -match 'Fertig|Finish') {
            foreach ($cb in Get-Buttons $w) {
              if ([SvWin]::GetDlgCtrlID($cb) -in 1, 2, 3) { continue }
              if ([SvWin]::SendMessage($cb, $BM_GETCHECK, [IntPtr]::Zero, [IntPtr]::Zero) -eq [IntPtr]1) {
                $null = [SvWin]::SendMessage($cb, $BM_SETCHECK, [IntPtr]::Zero, [IntPtr]::Zero)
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
      $text = (Get-Texts $w) -join ' | '
      $key = "$($ids -join ',')|$text"
      if (-not $seen.boxes.ContainsKey($key)) {
        $seen.boxes[$key] = 1
        $seen.texts += $text
        Log "  [$tag] $(Get-Date -Format HH:mm:ss.fff) message box (buttons $($ids -join ',')): $text"
        $shots++
        Shot "old-uninstaller-$tag-$shots.png"
      }
      if ($ids -contains 4) {
        $seen.retryBox = $true
        $null = Press $w 2
      } elseif ($ids -contains 1) {
        $null = Press $w 1
      } else {
        $null = Press $w 2
      }
      Start-Sleep 2
    }
    Start-Sleep -Milliseconds 500
  }
  if (-not $sp.HasExited) {
    Log "  [$tag] TIMEOUT - setup still running; killing it"
    Shot "old-uninstaller-$tag-timeout.png"
    & taskkill.exe /F /T /PID $sp.Id | Out-Null
  }
  $null = $sp.WaitForExit(10000)
  $seen.exit = $sp.ExitCode
  Log "  [$tag] setup exit=$($sp.ExitCode)"
  Start-Sleep 3
  return $seen
}

# --- 1. clean slate + silent base install ----------------------------------
Stop-App
& sc.exe stop syncvault.exe *> $null
Start-Sleep 3
& sc.exe delete syncvault.exe *> $null
if (Test-Path -LiteralPath $uninst) {
  $u = Start-Process -FilePath $uninst -ArgumentList '/S' -PassThru
  $null = $u.WaitForExit(180000)
  Start-Sleep 20
}
# A leftover SyncVault.old-version may carry deny ACEs (probe-update-running
# R3 runs first and leaves its copy for deletion at the next restart).
if (Test-Path -LiteralPath $oldDir) {
  & takeown.exe /f $oldDir /r /d y *> $null
  & icacls.exe $oldDir /reset /t /c /q *> $null
}
Remove-Item -LiteralPath $appDir, $oldDir, 'C:\Program Files\SyncVault.setup-log' -Recurse -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $oldDir) { Log "ERROR: leftover $oldDir cannot be removed"; Log 'OLDUNINST_VERDICT=FAIL'; Log 'TEST_COMPLETE'; exit 1 }
$null = Run-Silent 'base' $baseSetup
Stop-App
Log "[1] base install version=$(Get-AppVersion)"
# The user's data must survive every run (the setup never touches it).
New-Item -ItemType Directory -Force -Path $userData | Out-Null
$dataMarker = Join-Path $userData 'probe-old-uninstaller.marker'
Set-Content -LiteralPath $dataMarker -Value 'keep me' -Encoding ASCII

# --- U4: the move aside cannot happen -> loud failure, old install intact ---
Log '[U4] stub uninstaller + a folder of the install held as a current directory'
Check (Plant-Stub) 'U4-StubPlanted' 'installed uninstaller replaced by the 1223 stub'
$holdDir = Join-Path $appDir 'resources'
# cmd.exe lives outside the install folder (no process match) and holds no
# file (no locked-file match); only its current directory pins the tree.
$holder = Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -ArgumentList '/c', 'ping -n 900 127.0.0.1 >nul' -WorkingDirectory $holdDir -WindowStyle Hidden -PassThru
Start-Sleep 2
$before = Log-Length
$e4 = Run-Silent 'U4' $newSetup
try { $holder.Kill() } catch { }
Get-CimInstance Win32_Process -Filter "Name='PING.EXE'" -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep 2
$l4 = (Read-SetupLog).Substring($before)
Add-Content -LiteralPath $res -Value "  --- setup.log (U4 part) ---`r`n$l4" -Encoding UTF8
Check ($e4 -eq 2) 'U4-SetupStopped' "setup exit $e4, expected 2"
Check ($l4 -match 'old uninstaller \(HKLM\) FAILED with exit 1223') 'U4-ExitLogged' 'exit 1223 logged'
Check ($l4 -match 'moving the old version aside failed \(attempt 3\)') 'U4-ThreeAttempts' 'three rename attempts logged'
Check ($l4 -notmatch 'old version moved aside') 'U4-NotMoved' 'nothing claims a move'
Check ((Get-AppVersion) -like "$baseVer*") 'U4-OldVersionInPlace' "installed version $(Get-AppVersion), expected $baseVer"
Check ((Test-Path -LiteralPath (Join-Path $appDir 'resources\app.asar')) -and -not (Test-Path -LiteralPath $oldDir)) 'U4-InstallIntact' 'old install complete in place, no SyncVault.old-version'
Check ($l4 -match '(?m)^token: .* admin=True') 'U4-DiagToken' 'diagnosis records the token as administrator'

# --- U1: the field case -----------------------------------------------------
Log '[U1] stub uninstaller -> setup moves the old version aside and installs'
Check (Plant-Stub) 'U1-StubPlanted' 'installed uninstaller replaced by the 1223 stub'
$staleMarker = Join-Path $appDir 'resources\probe-stale.marker'
Set-Content -LiteralPath $staleMarker -Value 'old version only' -Encoding ASCII
$before = Log-Length
$e1 = Run-Silent 'U1' $newSetup
$l1 = (Read-SetupLog).Substring($before)
Add-Content -LiteralPath $res -Value "  --- setup.log (U1 part) ---`r`n$l1" -Encoding UTF8
Check ($e1 -eq 0) 'U1-SetupOk' "setup exit $e1"
Check ((Get-AppVersion) -like "$newVer*") 'U1-Updated' "installed version $(Get-AppVersion), expected $newVer"
Check ((Get-UninstallVersion) -like "$newVer*") 'U1-UninstallEntry' "Apps & Features shows $(Get-UninstallVersion)"
Check ((Test-Path -LiteralPath $uninst) -and ((Get-FileHash -LiteralPath $uninst).Hash -ne $stubHash)) 'U1-RealUninstaller' 'the new uninstaller replaced the stub'
Check (-not (Test-Path -LiteralPath $staleMarker)) 'U1-OldFilesGone' 'a file only the old version had is gone (no overlay)'
Check (-not (Test-Path -LiteralPath $oldDir)) 'U1-OldCopyRemoved' 'SyncVault.old-version deleted after the install'
Check ($l1 -match 'pre-run of the old uninstaller \(attempt 1\) exit 1223') 'U1-ExitLogged' 'exit 1223 of the pre-run logged'
Check ($l1 -match 'pre-run failed, moving the old version aside') 'U1-PreRunFailed' 'pre-run failure logged'
Check ($l1 -match 'old uninstaller \(HKLM\) not launched - expected, moved aside by the pre-run') 'U1-BuilderLoopSkipped' "electron-builder's loop found nothing to launch"
Check ($l1 -match 'old version moved aside to C:\\Program Files\\SyncVault\.old-version') 'U1-MovedLogged' 'move aside logged'
Check ($l1 -match 'installing over the old version without its uninstaller') 'U1-GoesOn' 'setup went on'
Check ($l1 -match 'old version removed') 'U1-RemovedLogged' 'removal logged'
Check (Test-Path -LiteralPath $dataMarker) 'U1-UserDataKept' 'user data untouched'
Start-Process -FilePath $app | Out-Null
$h1 = Wait-Health 120
Check ($h1 -ne '') 'U1-AppRuns' "new app answers /health: $h1"
Stop-App

# --- U2: normal update, real uninstaller ------------------------------------
Log '[U2] new over new, real uninstaller, desktop link deleted by the user'
# A per-machine install puts the link on the Public desktop; the user's own
# desktop is checked too. A link the user deleted must not come back.
$desktopLinks = @((Join-Path $env:PUBLIC 'Desktop\SyncVault.lnk'), (Join-Path ([Environment]::GetFolderPath('Desktop')) 'SyncVault.lnk'))
Remove-Item -LiteralPath $desktopLinks -Force -ErrorAction SilentlyContinue
$before = Log-Length
$e2 = Run-Silent 'U2' $newSetup
$l2 = (Read-SetupLog).Substring($before)
Check ($e2 -eq 0) 'U2-SetupOk' "setup exit $e2"
Check ($l2 -match 'old uninstaller \(HKLM\) exit 0') 'U2-UninstallerRan' 'real uninstaller exit 0'
Check ($l2 -match 'pre-run: old version uninstalled') 'U2-PreRunOk' 'the pre-run uninstalled the old version'
Check ((@($desktopLinks | Where-Object { Test-Path -LiteralPath $_ })).Count -eq 0) 'U2-DesktopLinkStaysGone' "deleted desktop link not recreated ($($desktopLinks -join ', '))"
Check ($l2 -notmatch 'moved aside') 'U2-NothingMoved' 'no move aside on the normal path'
Check ((Get-AppVersion) -like "$newVer*") 'U2-Version' "installed version $(Get-AppVersion)"

# --- U3: leftover from an interrupted run -----------------------------------
Log '[U3] stub uninstaller + leftover SyncVault.old-version'
New-Item -ItemType Directory -Force -Path (Join-Path $oldDir 'resources') | Out-Null
Set-Content -LiteralPath (Join-Path $oldDir 'resources\leftover.marker') -Value 'x' -Encoding ASCII
Check (Plant-Stub) 'U3-StubPlanted' 'installed uninstaller replaced by the 1223 stub'
$before = Log-Length
$e3 = Run-Silent 'U3' $newSetup
$l3 = (Read-SetupLog).Substring($before)
Add-Content -LiteralPath $res -Value "  --- setup.log (U3 part) ---`r`n$l3" -Encoding UTF8
Check ($e3 -eq 0) 'U3-SetupOk' "setup exit $e3"
Check ((Get-AppVersion) -like "$newVer*") 'U3-Version' "installed version $(Get-AppVersion)"
Check (-not (Test-Path -LiteralPath $oldDir)) 'U3-LeftoverGone' 'leftover and the moved copy deleted'
Check ((Test-Path -LiteralPath $uninst) -and ((Get-FileHash -LiteralPath $uninst).Hash -ne $stubHash)) 'U3-RealUninstaller' 'the new uninstaller replaced the stub'

# --- U5: the field case, interactive: no "cannot be closed" box -------------
Log '[U5] stub uninstaller, interactive setup -> no Retry/Cancel box'
Stop-App
Check (Plant-Stub) 'U5-StubPlanted' 'installed uninstaller replaced by the 1223 stub'
$before = Log-Length
$r5 = Invoke-Setup 'U5' $newSetup
$l5 = (Read-SetupLog).Substring($before)
Add-Content -LiteralPath $res -Value "  --- setup.log (U5 part) ---`r`n$l5" -Encoding UTF8
Check ((-not $r5.retryBox) -and -not (($r5.texts -join ' ') -match 'cannot be closed|nicht geschlossen')) 'U5-NoCannotClose' "no 'cannot be closed' box (boxes: $($r5.texts -join ' || '))"
Check $r5.finished 'U5-Finished' "setup reached its finish page (exit $($r5.exit))"
Check (((Get-AppVersion) -like "$newVer*") -and (Test-Path -LiteralPath $uninst) -and ((Get-FileHash -LiteralPath $uninst).Hash -ne $stubHash)) 'U5-Updated' "installed version $(Get-AppVersion), real uninstaller in place"
Check ($l5 -match 'pre-run of the old uninstaller \(attempt 1\) exit 1223') 'U5-PreRunLogged' 'pre-run exit 1223 logged'
Check ($l5 -notmatch 'pre-run of the old uninstaller \(attempt 2\)') 'U5-NoRetryOn1223' 'a UAC refusal is not retried'
Check (-not (Test-Path -LiteralPath $oldDir)) 'U5-OldCopyRemoved' 'SyncVault.old-version deleted after the install'
Stop-App

Copy-Item -LiteralPath $setupLog -Destination (Join-Path $share 'old-uninstaller-setup.log') -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $dataMarker -Force -ErrorAction SilentlyContinue
Stop-App
if ($fails -eq 0) { Log 'OLDUNINST_VERDICT=PASS' } else { Log "OLDUNINST_VERDICT=FAIL ($fails)" }
Log ("End: " + (Get-Date -Format o))
Log 'TEST_COMPLETE'
