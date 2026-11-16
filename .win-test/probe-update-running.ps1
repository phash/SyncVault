# Update over a RUNNING SyncVault app (embedded mode, no service) - the field
# case: the app sits in the tray, the user downloads the new setup and runs it
# interactively. Runs in the .win-test VM from the Startup launcher
# (interactive session); results go to \\host.lan\Data\update-running-result.txt.
#   base setup: \\host.lan\Data\upd-base\SyncVault Setup *.exe
#   new setup:  \\host.lan\Data\upd-new\SyncVault Setup *.exe
#   R1: base installed, app running with its window open -> new setup
#   R2: new installed, app hidden to the tray            -> new setup again
# A background job logs every process under the install folder (PID, name,
# parent, owner) twice a second while the setup runs, so a "cannot be closed"
# dialog can be matched to what was really alive at that moment.
# Run: share/run-test.bat (CRLF) =
#   @echo off
#   powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "\\host.lan\Data\probe-update-running.ps1" <nul
# Keep this file ASCII (Windows PowerShell 5.1 reads BOM-less files as ANSI).
$ErrorActionPreference = 'Continue'
$share = '\\host.lan\Data'
$res = Join-Path $share 'update-running-result.txt'
$procLog = Join-Path $share 'update-running-procs.txt'
$appDir = 'C:\Program Files\SyncVault'
$app = Join-Path $appDir 'SyncVault.exe'
$uninst = Join-Path $appDir 'Uninstall SyncVault.exe'

function Log([string]$m) { Add-Content -LiteralPath $res -Value $m -Encoding UTF8 }
Set-Content -LiteralPath $res -Value '===== update over a running app =====' -Encoding UTF8
Set-Content -LiteralPath $procLog -Value '===== processes under the install folder =====' -Encoding UTF8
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
if (-not $baseSetup -or -not $newSetup) { Log 'ERROR: setups missing'; Log 'UPDATE_VERDICT=FAIL'; Log 'TEST_COMPLETE'; exit 1 }
$newVer = (Get-Item $newSetup).VersionInfo.ProductVersion
$lua = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue).EnableLUA
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Log "EnableLUA=$lua user=$env:USERNAME elevated=$isAdmin newSetupVersion=$newVer"

function Get-AppVersion { if (Test-Path -LiteralPath $app) { return (Get-Item -LiteralPath $app).VersionInfo.ProductVersion } return '' }
function Get-InstProcs {
  $prefix = $appDir + '\'
  return @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, 'OrdinalIgnoreCase') })
}
function Log-InstProcs([string]$tag) {
  $ps = Get-InstProcs
  Log "  [$tag] processes under install folder: $($ps.Count)"
  foreach ($p in $ps) {
    $who = '?'
    try { $o = Invoke-CimMethod -InputObject $p -MethodName GetOwner; if ($o.User) { $who = "$($o.Domain)\$($o.User)" } } catch { }
    Log "    $($p.Name) PID $($p.ProcessId) parent $($p.ParentProcessId) owner $who session $($p.SessionId) cmd: $(([string]$p.CommandLine).Substring(0, [Math]::Min(160, ([string]$p.CommandLine).Length)))"
  }
}
function Wait-Health([int]$sec) {
  $until = (Get-Date).AddSeconds($sec)
  while ((Get-Date) -lt $until) {
    try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 'http://127.0.0.1:7432/health'; if ($r.StatusCode -eq 200) { return $r.Content } } catch { }
    Start-Sleep 2
  }
  return ''
}

# --- Win32 dialog driving (same approach as probe-blockers.ps1) -------------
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
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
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
$WM_CLOSE = 0x0010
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
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  } catch { Add-Type -AssemblyName System.Windows.Forms; $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds }
  try {
    $bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
    $bmp.Save((Join-Path $share $name), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
  } catch { Log "  (screenshot failed: $($_.Exception.Message))" }
}
function Hide-AppToTray {
  $pids = @(Get-Process SyncVault -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
  $n = 0
  foreach ($w in [SvWin]::Visible('Chrome_WidgetWin_1')) {
    $wp = [uint32]0
    $null = [SvWin]::GetWindowThreadProcessId($w, [ref]$wp)
    if ($pids -contains [int]$wp -and [SvWin]::Text($w) -match 'SyncVault') { $null = [SvWin]::PostMessage($w, $WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero); $n++ }
  }
  return $n
}

# Background process log for the duration of one setup run.
function Start-ProcWatch([string]$tag) {
  return Start-Job -ArgumentList $appDir, $procLog, $tag -ScriptBlock {
    param($dir, $out, $tag)
    $prefix = $dir + '\'
    $last = ''
    while ($true) {
      $ps = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, 'OrdinalIgnoreCase')) -or $_.Name -match '^(sv-(base|new)|Un_A|Au_)' -or $_.Name -match 'SyncVault' })
      $now = (($ps | Sort-Object ProcessId | ForEach-Object { "$($_.Name)#$($_.ProcessId)<$($_.ParentProcessId)" }) -join ' ')
      if ($now -ne $last) {
        Add-Content -LiteralPath $out -Value ("[$tag] " + (Get-Date -Format HH:mm:ss.fff) + " " + $now) -Encoding UTF8
        $last = $now
      }
      Start-Sleep -Milliseconds 500
    }
  }
}

function Invoke-Setup([string]$tag, [string]$setup) {
  $watch = Start-ProcWatch $tag
  Start-Sleep 2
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
        Log-InstProcs "$tag at box"
        $shots++
        Shot "update-running-$tag-$shots.png"
      }
      if ($ids -contains 4) {
        # Retry/Cancel = "cannot be closed" or "files held open". Retry up to
        # three times (the real user would), then cancel.
        $seen.retryBox = $true
        $seen.retries = 1 + [int]$seen.retries
        if ($seen.retries -le 3) { Start-Sleep 3; $null = Press $w 4 } else { $null = Press $w 2 }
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
    Shot "update-running-$tag-timeout.png"
    & taskkill.exe /F /T /PID $sp.Id | Out-Null
  }
  $null = $sp.WaitForExit(10000)
  $seen.exit = $sp.ExitCode
  Log "  [$tag] setup exit=$($sp.ExitCode)"
  Start-Sleep 3
  Stop-Job $watch -ErrorAction SilentlyContinue
  Remove-Job $watch -Force -ErrorAction SilentlyContinue
  return $seen
}

function Start-App([string]$tag) {
  # As the field user does: a normal start, the embedded server comes up.
  Start-Process -FilePath $app | Out-Null
  $h = Wait-Health 120
  Log "  [$tag] app started, /health: $h"
  Start-Sleep 5
  Log-InstProcs "$tag before setup"
  return $h
}

# --- 1. clean slate + silent base install ----------------------------------
& icacls.exe (Join-Path $appDir 'locales\de.pak') /remove:d '*S-1-5-32-544' *> $null
& icacls.exe (Join-Path $appDir 'locales') /remove:d '*S-1-5-32-544' *> $null
Remove-Item -LiteralPath 'C:\Program Files\SyncVault.setup-log' -Recurse -Force -ErrorAction SilentlyContinue
# A SyncVault.old-version left by an earlier run (R3 moves a copy with deny
# ACEs aside) makes the setup refuse the move aside: lift the ACEs, delete it.
$leftover = 'C:\Program Files\SyncVault.old-version'
if (Test-Path -LiteralPath $leftover) {
  & takeown.exe /f $leftover /r /d y *> $null
  & icacls.exe $leftover /reset /t /c /q *> $null
  Remove-Item -LiteralPath $leftover -Recurse -Force -ErrorAction SilentlyContinue
}
Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
& sc.exe stop syncvault.exe *> $null
Start-Sleep 3
& sc.exe delete syncvault.exe *> $null
if (Test-Path -LiteralPath $uninst) {
  $u = Start-Process -FilePath $uninst -ArgumentList '/S' -PassThru
  $null = $u.WaitForExit(180000)
  Start-Sleep 20
}
Remove-Item -LiteralPath $appDir -Recurse -Force -ErrorAction SilentlyContinue
$p = Start-Process -FilePath $baseSetup -ArgumentList '/S' -PassThru
$null = $p.Handle
$null = $p.WaitForExit(300000)
Start-Sleep 5
Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
Log "[1] silent base install exit=$($p.ExitCode) version=$(Get-AppVersion)"

# --- R1: window open --------------------------------------------------------
Log '[R1] base app running (window open) -> new setup, interactive'
$h1 = Start-App 'R1'
Shot 'update-running-R1-0.png'
$r1 = Invoke-Setup 'R1' $newSetup
Log-InstProcs 'R1 after setup'
$v1 = Get-AppVersion
Check ($h1 -ne '') 'R1-AppWasRunning' 'embedded server answered before the setup'
Check (-not $r1.retryBox) 'R1-NoCannotClose' "no Retry/Cancel box (boxes: $($r1.texts -join ' || '))"
Check $r1.finished 'R1-Finished' "setup reached its finish page (exit $($r1.exit))"
Check ($v1 -like "$newVer*") 'R1-Updated' "installed version $v1, expected $newVer"

# --- R2: hidden to tray -----------------------------------------------------
Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 3
Log '[R2] new app running, hidden to tray -> new setup again, interactive'
$h2 = Start-App 'R2'
$closed = Hide-AppToTray
Start-Sleep 3
Log "  [R2] WM_CLOSE sent to $closed window(s); app still alive: $(@(Get-Process SyncVault -ErrorAction SilentlyContinue).Count) processes"
$r2 = Invoke-Setup 'R2' $newSetup
Log-InstProcs 'R2 after setup'
$v2 = Get-AppVersion
Check ($h2 -ne '') 'R2-AppWasRunning' 'embedded server answered before the setup'
Check (-not $r2.retryBox) 'R2-NoCannotClose' "no Retry/Cancel box (boxes: $($r2.texts -join ' || '))"
Check $r2.finished 'R2-Finished' "setup reached its finish page (exit $($r2.exit))"
Check ($v2 -like "$newVer*") 'R2-Updated' "installed version $v2, expected $newVer"

$setupLog = 'C:\Program Files\SyncVault.setup-log\setup.log'
function Read-SetupLog { if (Test-Path -LiteralPath $setupLog) { return (Get-Content -LiteralPath $setupLog -Raw) } return '' }
$l2 = Read-SetupLog
Check ($l2 -match '(?m)===== SyncVault \S+ setup ') 'Log-SetupHeader' 'setup.log has a setup header'
Check ($l2 -match '(?m)===== SyncVault \S+ uninstaller ') 'Log-UninstallerHeader' 'the old (logging) uninstaller wrote its header (R2)'
Check ($l2 -match 'old uninstaller \(HKLM\) exit 0') 'Log-OldUninstallerOk' 'old uninstaller result logged'
Check ($l2 -match 'kill sent') 'Log-Kill' 'kill of the running app logged'

# --- R3: old uninstaller cannot move a file (deny DELETE for Administrators)
# Since 0.11.1 a failed HKLM uninstaller makes the setup move the old version
# aside (one Rename of $INSTDIR) and install anyway (0.11.2: right after its
# own pre-run of the old uninstaller, before electron-builder's loop); the copy with the file it
# may not delete is removed at the next restart. A rename that fails is
# probe-old-uninstaller.ps1 U4.
Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 3
Log '[R3] a file the old uninstaller may not move -> setup moves the old version aside and installs'
$oldDir = 'C:\Program Files\SyncVault.old-version'
$lockDir = Join-Path $appDir 'locales'
$lockFile = Join-Path $lockDir 'de.pak'
& icacls.exe $lockFile /deny '*S-1-5-32-544:(DE)' | Out-Null
& icacls.exe $lockDir /deny '*S-1-5-32-544:(DC)' | Out-Null
$before = (Get-Item -LiteralPath $setupLog).Length
$r3 = Invoke-Setup 'R3' $newSetup
$l3 = (Read-SetupLog).Substring($before)
Add-Content -LiteralPath $res -Value "  --- setup.log (R3 part) ---`r`n$l3" -Encoding UTF8
Check $r3.finished 'R3-Finished' "setup reached its finish page (exit $($r3.exit))"
# Since 0.11.2 the setup runs the old uninstaller itself first (three
# attempts: a deny ACE is no UAC refusal), moves the old version aside when it
# fails, and electron-builder's own loop - with its "cannot be closed"
# Retry/Cancel box - finds nothing left to launch.
Check (-not $r3.retryBox) 'R3-NoCannotClose' "no Retry/Cancel box (boxes: $($r3.texts -join ' || '))"
Check ($l3 -match 'uninstaller FAILED \(aborted\)') 'R3-UninstallerLogged' 'old uninstaller logged its own abort'
Check ($l3 -match 'pre-run of the old uninstaller \(attempt 3\) exit 2') 'R3-PreRunLogged' 'pre-run tried three times, exit 2 logged'
Check ($l3 -match 'old uninstaller \(HKLM\) not launched - expected, moved aside by the pre-run') 'R3-BuilderLoopSkipped' "electron-builder's loop found nothing to launch"
Check ($l3 -match 'cannot delete: locales\\de\.pak - UnauthorizedAccessException') 'R3-DiagNamesFile' 'diagnosis names the file and the reason'
Check ($l3 -match 'uninstall entry LocalMachine Registry64') 'R3-DiagRegistry' 'diagnosis lists the uninstall entry'
Check ($l3 -match 'old version moved aside to C:\\Program Files\\SyncVault\.old-version') 'R3-MovedAside' 'move aside logged'
Check ($l3 -match 'removed at the next restart') 'R3-RebootDelete' 'undeletable old copy scheduled for the next restart'
$v3 = if (Test-Path -LiteralPath $app) { (Get-Item -LiteralPath $app).VersionInfo.ProductVersion } else { '' }
Check ($v3 -like "$newVer*") 'R3-Updated' "installed version $v3, expected $newVer"
Check (Test-Path -LiteralPath (Join-Path $appDir 'locales\de.pak')) 'R3-NewInstallComplete' 'new install has locales\de.pak'
# The deny ACEs travelled with the moved copy: lift them and delete it, so
# the next probe starts clean.
if (Test-Path -LiteralPath $oldDir) {
  & takeown.exe /f $oldDir /r /d y *> $null
  & icacls.exe $oldDir /reset /t /c /q *> $null
  Remove-Item -LiteralPath $oldDir -Recurse -Force -ErrorAction SilentlyContinue
}
Check (-not (Test-Path -LiteralPath $oldDir)) 'R3-Cleanup' 'moved copy removed after lifting the ACEs'

# --- R4: same setup again, nothing blocks
Log '[R4] ACE removed -> setup again'
$r4 = Invoke-Setup 'R4' $newSetup
Check $r4.finished 'R4-Finished' "setup reached its finish page (exit $($r4.exit))"
Check (-not $r4.retryBox) 'R4-NoCannotClose' "no Retry/Cancel box (boxes: $($r4.texts -join ' || '))"
Copy-Item -LiteralPath $setupLog -Destination (Join-Path $share 'update-running-setup.log') -Force -ErrorAction SilentlyContinue

Get-Process SyncVault -ErrorAction SilentlyContinue | Stop-Process -Force
if ($fails -eq 0) { Log 'UPDATE_VERDICT=PASS' } else { Log "UPDATE_VERDICT=FAIL ($fails)" }
Log ("End: " + (Get-Date -Format o))
Log 'TEST_COMPLETE'
